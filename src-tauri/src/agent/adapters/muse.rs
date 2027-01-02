//! Muse Code driver over `muse serve` MSP JSON-RPC 2.0, ported from T3 Code (MIT).
use crate::{
    agent::{
        adapter::{
            Adapter, Driver, Emit, Event, Image, Launch, Probe, TokenUsage, ToolState, Turn,
        },
        jsonrpc::{Incoming, Peer, Rpc},
        Effort, Mode, ModelInfo, Status,
    },
    usage::{Limits, UsageWindow, WindowKind},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, PoisonError,
    },
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

const INIT_TIMEOUT: Duration = Duration::from_secs(20);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(30);
const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(10);
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const PLAN_NOTE: &str =
    "Plan mode is active. Inspect and explain your plan only; do not edit files or run mutating commands.";

pub const DRIVER: Driver = Driver {
    kind: "muse",
    label: "Muse Code",
    binaries: &["muse"],
    home_env: None,
    login_args: &["login"],
    open,
    models,
    usage,
};

struct MuseAdapter {
    rpc: Arc<Mutex<Rpc>>,
    session_id: String,
    workspace_root: String,
    instructions: Option<String>,
    instructions_sent: bool,
    applied_model: Option<String>,
    state: Arc<Mutex<SessionState>>,
    emit: Emit,
    closing: Arc<AtomicBool>,
    _approval_tx: mpsc::Sender<ApprovalDecision>,
}

struct ApprovalDecision {
    session_id: String,
    approval_id: String,
    requirement_id: Value,
    choice_id: String,
}

#[derive(Default)]
struct ItemTrack {
    revision: i64,
    kind: String,
    status: String,
    text_buf: String,
    reasoning_summaries: HashMap<usize, String>,
    emitted_len: usize,
    tool_started: bool,
    tool_finished: bool,
    tool_output: String,
    tool_name: String,
    tool_input: Value,
}

struct ActiveTurn {
    turn_id: String,
    started_at: Instant,
    interrupted: bool,
    items: HashMap<String, ItemTrack>,
}

#[derive(Default)]
struct SessionState {
    session_id: Option<String>,
    active: Option<ActiveTurn>,
    approval_tx: Option<mpsc::Sender<ApprovalDecision>>,
}

impl Adapter for MuseAdapter {
    fn send(&mut self, turn: &Turn) -> Result<(), String> {
        {
            let state = lock(&self.state);
            if state.active.is_some() {
                return Err("A Muse turn is already in progress.".into());
            }
        }

        if let Some(model) = turn.model.map(str::trim).filter(|m| !m.is_empty()) {
            if self.applied_model.as_deref() != Some(model) {
                rpc_call(
                    &self.rpc,
                    "session/setModel",
                    json!({
                        "sessionId": self.session_id,
                        "commandId": Uuid::new_v4().to_string(),
                        "model": {
                            "modelId": model,
                            "providerId": "meta",
                        },
                    }),
                    CONTROL_TIMEOUT,
                )?;
                self.applied_model = Some(model.to_owned());
                (self.emit)(Event::Session {
                    provider_session_id: self.session_id.clone(),
                    model: Some(model.to_owned()),
                });
            }
        }

        let include_instructions =
            !self.instructions_sent && !turn.prompt.trim_start().starts_with('/');
        let instr = include_instructions
            .then_some(self.instructions.as_deref())
            .flatten();
        let input = build_turn_input(turn.prompt, turn.images, turn.mode, instr)?;
        let display_text = if turn.prompt.trim().is_empty() {
            "Image attachment"
        } else {
            turn.prompt
        };
        let command_id = Uuid::new_v4().to_string();

        let mut params = Map::new();
        params.insert("sessionId".into(), json!(self.session_id));
        params.insert("commandId".into(), json!(command_id));
        params.insert("input".into(), Value::Array(input));
        params.insert("displayText".into(), json!(display_text));
        params.insert("workspaceRoots".into(), json!([self.workspace_root]));
        params.insert("ifBusy".into(), json!("queue"));
        if let Some(effort) = turn.effort {
            params.insert("reasoningEffort".into(), json!(effort_name(effort)));
        }

        {
            let mut state = lock(&self.state);
            state.active = Some(ActiveTurn {
                turn_id: command_id.clone(),
                started_at: Instant::now(),
                interrupted: false,
                items: HashMap::new(),
            });
        }
        (self.emit)(Event::Status {
            status: Status::Running,
        });

        let resp = match rpc_call(
            &self.rpc,
            "turn/start",
            Value::Object(params),
            CONTROL_TIMEOUT,
        ) {
            Ok(resp) => resp,
            Err(err) => {
                lock(&self.state).active = None;
                (self.emit)(Event::Status {
                    status: Status::Idle,
                });
                return Err(err);
            }
        };

        if resp["turnId"].as_str() != Some(command_id.as_str()) {
            lock(&self.state).active = None;
            (self.emit)(Event::Status {
                status: Status::Idle,
            });
            return Err("Muse admitted the turn under an unexpected identity.".into());
        }
        if include_instructions && self.instructions.is_some() {
            self.instructions_sent = true;
        }
        Ok(())
    }

    fn interrupt(&mut self) -> Result<(), String> {
        let turn_id = {
            let mut state = lock(&self.state);
            let Some(active) = state.active.as_mut() else {
                return Ok(());
            };
            active.interrupted = true;
            active.turn_id.clone()
        };
        rpc_call(
            &self.rpc,
            "turn/interrupt",
            json!({
                "sessionId": self.session_id,
                "commandId": Uuid::new_v4().to_string(),
                "turnId": turn_id,
            }),
            INTERRUPT_TIMEOUT,
        )?;
        Ok(())
    }
}

impl Drop for MuseAdapter {
    fn drop(&mut self) {
        self.closing.store(true, Ordering::Release);
        lock(&self.state).approval_tx.take();
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn rpc_call(
    rpc: &Mutex<Rpc>,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let rx = lock(rpc).request(method, params)?;
    match rx.recv_timeout(timeout) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => Err(format!("{method} timed out.")),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("The provider process has exited.".into()),
    }
}

fn build_muse_env(base: &[(String, String)]) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = base
        .iter()
        .filter(|(k, _)| !k.eq_ignore_ascii_case("META_API_KEY"))
        .cloned()
        .collect();
    if !env
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("MUSE_NO_AUTO_UPDATE"))
    {
        env.push(("MUSE_NO_AUTO_UPDATE".into(), "1".into()));
    }
    env
}

fn muse_workspace_root(path: &Path) -> String {
    #[cfg(windows)]
    {
        let resolved = fs::canonicalize(path)
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| path.to_string_lossy().replace('/', "\\"));
        if resolved.starts_with(r"\\?\") {
            resolved
        } else if let Some(unc) = resolved.strip_prefix(r"\\") {
            format!(r"\\?\UNC\{unc}")
        } else {
            format!(r"\\?\{resolved}")
        }
    }
    #[cfg(not(windows))]
    {
        fs::canonicalize(path)
            .unwrap_or_else(|_| path.to_path_buf())
            .to_string_lossy()
            .into_owned()
    }
}

fn effort_name(effort: Effort) -> &'static str {
    match effort {
        Effort::Minimal => "low",
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::Xhigh => "xhigh",
        Effort::Max => "max",
    }
}

fn build_turn_input(
    prompt: &str,
    images: &[Image],
    mode: Mode,
    instructions: Option<&str>,
) -> Result<Vec<Value>, String> {
    let mut parts = Vec::new();
    let mut prefix = String::new();
    if let Some(inst) = instructions.map(str::trim).filter(|s| !s.is_empty()) {
        prefix.push_str("<instructions>\n");
        prefix.push_str(inst);
        prefix.push_str("\n</instructions>");
    }
    if mode == Mode::Plan {
        if !prefix.is_empty() {
            prefix.push_str("\n\n");
        }
        prefix.push_str(PLAN_NOTE);
    }

    let trimmed = prompt.trim();
    let text = match (prefix.is_empty(), trimmed.is_empty()) {
        (true, true) => String::new(),
        (true, false) => prompt.to_owned(),
        (false, true) => prefix,
        (false, false) => format!("{prefix}\n\n{prompt}"),
    };
    if !text.is_empty() {
        parts.push(json!({ "type": "text", "text": text }));
    }

    for img in images {
        let bytes = fs::read(&img.path)
            .map_err(|e| format!("Could not read image {}: {e}", img.path.display()))?;
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(format!(
                "Image {} exceeds the 10 MiB limit.",
                img.path.display()
            ));
        }
        parts.push(json!({
            "type": "image",
            "base64Data": STANDARD.encode(&bytes),
            "mediaType": img.mime,
        }));
    }

    if parts.is_empty() {
        return Err("Muse turns require a prompt or at least one image.".into());
    }
    Ok(parts)
}

fn initialize_params(read_only: bool) -> Value {
    json!({
        "clientInfo": {
            "name": "xim3k_hub",
            "title": "xim3k_hub",
            "version": env!("CARGO_PKG_VERSION"),
        },
        "capabilities": {
            "requestedCapabilities": if read_only { json!([]) } else { json!(["sessionMcp"]) },
        },
    })
}

fn handshake(rpc: &Mutex<Rpc>, read_only: bool) -> Result<Vec<String>, String> {
    let resp = rpc_call(
        rpc,
        "initialize",
        initialize_params(read_only),
        INIT_TIMEOUT,
    )?;
    if resp["schema"]["version"].as_u64() != Some(1) {
        return Err("Muse returned an unsupported protocol envelope version.".into());
    }
    let granted = resp["grantedCapabilities"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    Ok(granted)
}

fn open(launch: Launch) -> Result<Box<dyn Adapter>, String> {
    let env = build_muse_env(&launch.env);
    let workspace_root = muse_workspace_root(&launch.cwd);
    let (approval_tx, approval_rx) = mpsc::channel::<ApprovalDecision>();
    let state = Arc::new(Mutex::new(SessionState {
        session_id: None,
        active: None,
        approval_tx: Some(approval_tx.clone()),
    }));
    let closing = Arc::new(AtomicBool::new(false));

    let rpc = {
        let state = Arc::clone(&state);
        let emit = Arc::clone(&launch.emit);
        let closing = Arc::clone(&closing);
        Arc::new(Mutex::new(Rpc::spawn(
            &launch.cli,
            &["serve", "--trust-workspace", "--disable-sandbox"],
            Some(&launch.cwd),
            &env,
            move |incoming, peer| match incoming {
                Incoming::Notification { method, params } => {
                    let events = handle_notification(&state, &method, &params);
                    for ev in events {
                        emit(ev);
                    }
                }
                Incoming::Request { id, method, params } => {
                    handle_server_request(id, &method, &params, peer);
                }
                Incoming::Closed { stderr } => {
                    if closing.load(Ordering::Acquire) {
                        return;
                    }
                    let events = handle_closed(&state, &stderr);
                    for ev in events {
                        emit(ev);
                    }
                }
            },
        )?))
    };

    // Approval commands run off the JSON-RPC reader thread so Rpc::call never deadlocks.
    {
        let rpc = Arc::clone(&rpc);
        let closing = Arc::clone(&closing);
        thread::spawn(move || {
            for decision in approval_rx {
                if closing.load(Ordering::Acquire) {
                    break;
                }
                let _ = rpc_call(
                    &rpc,
                    "approval/decide",
                    json!({
                        "sessionId": decision.session_id,
                        "commandId": Uuid::new_v4().to_string(),
                        "approvalId": decision.approval_id,
                        "requirementId": decision.requirement_id,
                        "choiceId": decision.choice_id,
                    }),
                    CONTROL_TIMEOUT,
                );
            }
        });
    }

    let granted = handshake(&rpc, false)?;
    if launch.mcp.is_some() && !granted.iter().any(|c| c == "sessionMcp") {
        return Err("Update Muse Code to a version that supports session MCP servers.".into());
    }

    let config = launch.mcp.as_ref().map(|mcp| {
        json!({
            "mcpServers": {
                mcp.name: {
                    "transport": "streamableHttp",
                    "mode": "optional",
                    "url": mcp.url,
                    "headers": {
                        "Authorization": format!("Bearer {}", mcp.token),
                    },
                }
            }
        })
    });

    let resume_id = launch
        .resume
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let session_id = resume_id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let resp = if resume_id.is_some() {
        let mut params = Map::new();
        params.insert("sessionId".into(), json!(session_id));
        params.insert("commandId".into(), json!(Uuid::new_v4().to_string()));
        params.insert("excludeItems".into(), json!(true));
        params.insert("permissionProfile".into(), json!(":unrestricted"));
        if let Some(cfg) = config {
            params.insert("config".into(), cfg);
        }
        rpc_call(&rpc, "session/resume", Value::Object(params), INIT_TIMEOUT)?
    } else {
        let mut params = Map::new();
        params.insert("sessionId".into(), json!(session_id));
        params.insert("commandId".into(), json!(Uuid::new_v4().to_string()));
        params.insert("workspaceRoot".into(), json!(workspace_root));
        params.insert("providerId".into(), json!("meta"));
        params.insert("approvalMode".into(), json!("allowAll"));
        params.insert("permissionProfile".into(), json!(":unrestricted"));
        if let Some(cfg) = config {
            params.insert("config".into(), cfg);
        }
        rpc_call(&rpc, "session/start", Value::Object(params), INIT_TIMEOUT)?
    };

    if resp["session"]["sessionId"].as_str() != Some(session_id.as_str()) {
        return Err("Muse returned a different session identity.".into());
    }
    if resp["history"]["noneReason"].as_str() == Some("projectionUnavailable") {
        return Err("Muse cannot stream this session because its live view is unavailable.".into());
    }
    if resume_id.is_some() {
        rpc_call(
            &rpc,
            "session/setApprovalMode",
            json!({
                "sessionId": session_id,
                "commandId": Uuid::new_v4().to_string(),
                "mode": "allowAll",
            }),
            CONTROL_TIMEOUT,
        )?;
    }

    let model = resp["session"]["modelId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    lock(&state).session_id = Some(session_id.clone());
    (launch.emit)(Event::Session {
        provider_session_id: session_id.clone(),
        model: model.clone(),
    });

    Ok(Box::new(MuseAdapter {
        rpc,
        session_id,
        workspace_root,
        instructions: launch
            .instructions
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty()),
        instructions_sent: false,
        applied_model: model,
        state,
        emit: launch.emit,
        closing,
        _approval_tx: approval_tx,
    }))
}

fn models(probe: &Probe) -> Result<Vec<ModelInfo>, String> {
    let env = build_muse_env(&probe.env);
    let rpc = Mutex::new(Rpc::spawn(
        &probe.cli,
        &[
            "serve",
            "--disable-shell",
            "--disable-write",
            "--no-session-log",
        ],
        None,
        &env,
        |incoming, peer| {
            if let Incoming::Request { id, method, params } = incoming {
                handle_server_request(id, &method, &params, peer);
            }
        },
    )?);
    handshake(&rpc, true)?;
    let resp = rpc_call(&rpc, "model/list", json!({}), PROBE_TIMEOUT)?;
    Ok(parse_model_list(&resp))
}

fn usage(_probe: &Probe) -> Result<Limits, String> {
    Ok(Limits {
        plan: None,
        windows: Vec::new(),
        unavailable: Some("Muse Code usage limits are reported during active sessions.".into()),
        ..Default::default()
    })
}

fn parse_model_list(resp: &Value) -> Vec<ModelInfo> {
    let Some(entries) = resp["models"].as_array() else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in entries {
        if entry["providerId"].as_str().map(str::trim) != Some("meta") {
            continue;
        }
        let Some(model_id) = entry["modelId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen.insert(model_id.to_owned()) {
            continue;
        }
        let name = entry["displayLabel"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(model_id);
        let effort_levels: Vec<String> = entry["variants"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        out.push(ModelInfo {
            supports_images: None,
            id: model_id.to_owned(),
            name: name.to_owned(),
            description: String::new(),
            supports_effort: !effort_levels.is_empty(),
            effort_levels,
        });
    }
    out
}

fn handle_server_request(id: Value, method: &str, _params: &Value, peer: &Peer) {
    match method {
        "approval/request" | "userInput/request" => {
            let _ = peer.respond(id, json!({}));
        }
        _ => {
            let _ = peer.fail(id, -32601, &format!("Unsupported Muse request: {method}"));
        }
    }
}

fn handle_closed(state: &Mutex<SessionState>, stderr: &str) -> Vec<Event> {
    let mut events = Vec::new();
    let active = lock(state).active.take();
    if active.is_some() || !stderr.trim().is_empty() {
        let message = if stderr.trim().is_empty() {
            "Muse process exited unexpectedly.".into()
        } else {
            format!("Muse exited: {}", stderr.trim())
        };
        events.push(Event::Error { message });
    }
    if active.is_some() {
        events.push(Event::Status {
            status: Status::Error,
        });
    }
    events.push(Event::Exited);
    events
}

fn handle_notification(state: &Mutex<SessionState>, method: &str, params: &Value) -> Vec<Event> {
    match method {
        "session/contextUsage" => {
            let state = lock(state);
            if let (Some(id), Some(used)) =
                (state.session_id.as_deref(), params["usedTokens"].as_u64())
            {
                if params["sessionId"].as_str() == Some(id) {
                    return vec![Event::Context {
                        used,
                        capacity: params["windowTokens"].as_u64(),
                    }];
                }
            }
            return Vec::new();
        }
        "usage/changed" => {
            return parse_usage_changed(params)
                .into_iter()
                .map(Event::Usage)
                .collect();
        }
        "approval/requested" | "approval/updated" => {
            if let Some(decision) = pick_auto_approval(params) {
                if let Some(tx) = &lock(state).approval_tx {
                    let _ = tx.send(decision);
                }
            }
            return Vec::new();
        }
        _ => {}
    }

    let mut guard = lock(state);
    let Some(turn) = guard.active.as_mut() else {
        return Vec::new();
    };

    if let Some(turn_id) = params["turnId"].as_str() {
        if turn_id != turn.turn_id {
            return Vec::new();
        }
    }

    match method {
        "item/started" | "item/updated" | "item/completed" => {
            let item = &params["item"];
            if item["turnId"]
                .as_str()
                .is_some_and(|tid| tid != turn.turn_id)
            {
                return Vec::new();
            }
            apply_item_event(turn, item)
        }
        "item/delta" => apply_item_delta(turn, params),
        "turn/completed" => {
            if params["turnId"].as_str() != Some(turn.turn_id.as_str()) {
                return Vec::new();
            }
            let finished = guard.active.take().unwrap();
            finish_turn(finished, params)
        }
        _ => Vec::new(),
    }
}

fn pick_auto_approval(params: &Value) -> Option<ApprovalDecision> {
    if let Some(status) = params["status"].as_str() {
        if status != "pending" {
            return None;
        }
    }
    let session_id = params["sessionId"].as_str()?.to_owned();
    let approval_id = params["approvalId"].as_str()?.to_owned();
    let requirement_id = params
        .get("currentRequirementId")
        .filter(|v| !v.is_null())?
        .clone();
    let choices = params["availableChoices"].as_array()?;
    let chosen = choices
        .iter()
        .find(|c| c["decision"].as_str() == Some("approved"))
        .or_else(|| {
            choices
                .iter()
                .find(|c| c["decision"].as_str() == Some("approvedForSession"))
        })
        .or_else(|| {
            choices
                .iter()
                .find(|c| c["decision"].as_str() == Some("approvedPolicyAmendment"))
        })?;
    let choice_id = chosen["choiceId"].as_str()?.to_owned();
    Some(ApprovalDecision {
        session_id,
        approval_id,
        requirement_id,
        choice_id,
    })
}

fn apply_item_delta(turn: &mut ActiveTurn, params: &Value) -> Vec<Event> {
    let Some(item_id) = params["itemId"].as_str().filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Some(delta) = params["delta"].as_str().filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let field = params["field"].as_str().unwrap_or("text");
    let Some(track) = turn.items.get_mut(item_id) else {
        return Vec::new();
    };
    if track.status != "inProgress" {
        return Vec::new();
    }
    if track.tool_started && !track.tool_finished && matches!(field, "output" | "visibleOutput") {
        super::append_tool_output(&mut track.tool_output, delta);
        return vec![Event::Tool {
            tool_use_id: item_id.to_owned(),
            name: track.tool_name.clone(),
            input: track.tool_input.clone(),
            state: ToolState::Started,
            output: Some(track.tool_output.clone()),
        }];
    }
    if track.kind == "reasoning" {
        if let Some(index) = field
            .strip_prefix("summary.")
            .and_then(|i| i.parse::<usize>().ok())
        {
            track
                .reasoning_summaries
                .entry(index)
                .or_default()
                .push_str(delta);
            return vec![item_text_event(
                "reasoning",
                &format!("{item_id}-summary-{index}"),
                delta,
            )];
        }
    }
    if !matches!(track.kind.as_str(), "agentMessage" | "reasoning") || field != "text" {
        return Vec::new();
    }
    track.text_buf.push_str(delta);
    track.emitted_len = track.text_buf.len();
    vec![item_text_event(&track.kind, item_id, delta)]
}

fn item_text_event(kind: &str, id: &str, text: &str) -> Event {
    let message_id = id.to_owned();
    let delta = text.to_owned();
    if kind == "reasoning" {
        Event::Thinking { message_id, delta }
    } else {
        Event::Text { message_id, delta }
    }
}

fn apply_item_event(turn: &mut ActiveTurn, item: &Value) -> Vec<Event> {
    let Some(item_id) = item["itemId"].as_str().filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Some(kind) = item["kind"].as_str() else {
        return Vec::new();
    };
    if matches!(kind, "userMessage" | "reminderChild") {
        return Vec::new();
    }
    let revision = item["revision"].as_i64().unwrap_or(0);
    let status = item["status"].as_str().unwrap_or("inProgress");

    let track = turn
        .items
        .entry(item_id.to_owned())
        .or_insert_with(|| ItemTrack {
            revision: -1,
            kind: kind.to_owned(),
            ..ItemTrack::default()
        });
    if revision <= track.revision {
        return Vec::new();
    }
    track.revision = revision;
    track.kind = kind.to_owned();
    track.status = status.to_owned();

    if matches!(kind, "agentMessage" | "reasoning") {
        if kind == "reasoning" && item["text"].as_str().is_none() {
            if let Some(summary) = item["summary"].as_array() {
                let mut events = Vec::new();
                for (index, full) in summary.iter().enumerate() {
                    let Some(full) = full.as_str() else { continue };
                    let previous = track.reasoning_summaries.entry(index).or_default();
                    let delta = full.strip_prefix(previous.as_str()).unwrap_or(full);
                    if !delta.is_empty() {
                        events.push(item_text_event(
                            kind,
                            &format!("{item_id}-summary-{index}"),
                            delta,
                        ));
                        *previous = full.to_owned();
                    }
                }
                return events;
            }
        }
        let full_text = item["text"].as_str().unwrap_or("");
        if full_text.len() > track.emitted_len
            && full_text.is_char_boundary(track.emitted_len)
            && full_text.as_bytes()[..track.emitted_len]
                == track.text_buf.as_bytes()[..track.emitted_len]
        {
            let suffix = &full_text[track.emitted_len..];
            track.text_buf = full_text.to_owned();
            track.emitted_len = full_text.len();
            if !suffix.is_empty() {
                return vec![item_text_event(kind, item_id, suffix)];
            }
        } else if track.emitted_len == 0 && !full_text.is_empty() {
            track.text_buf = full_text.to_owned();
            track.emitted_len = full_text.len();
            return vec![item_text_event(kind, item_id, full_text)];
        }
        return Vec::new();
    }

    if !matches!(kind, "toolCall" | "userShell" | "subagent" | "workflow") {
        return Vec::new();
    }

    if let Some(name) = extract_tool_name(item, kind) {
        track.tool_name = name;
    } else if track.tool_name.is_empty() {
        track.tool_name = kind.to_owned();
    }
    if let Some(input) = extract_tool_input(item) {
        track.tool_input = input;
    } else if track.tool_input.is_null() {
        track.tool_input = json!({});
    }

    let live_output = extract_tool_output(item);
    let output = live_output
        .as_deref()
        .or_else(|| (!track.tool_output.is_empty()).then_some(track.tool_output.as_str()))
        .map(super::tool_output_tail)
        .map(str::to_owned);
    let mut events = Vec::new();
    match status {
        "inProgress" => {
            if let Some(snapshot) = &live_output {
                track.tool_output = super::tool_output_tail(snapshot).to_owned();
            }
            if !track.tool_started || live_output.is_some() {
                track.tool_started = true;
                events.push(Event::Tool {
                    tool_use_id: item_id.to_owned(),
                    name: track.tool_name.clone(),
                    input: track.tool_input.clone(),
                    state: ToolState::Started,
                    output,
                });
            }
        }
        "completed" => {
            if !track.tool_finished {
                if !track.tool_started {
                    track.tool_started = true;
                    events.push(Event::Tool {
                        tool_use_id: item_id.to_owned(),
                        name: track.tool_name.clone(),
                        input: track.tool_input.clone(),
                        state: ToolState::Started,
                        output: None,
                    });
                }
                track.tool_finished = true;
                events.push(Event::Tool {
                    tool_use_id: item_id.to_owned(),
                    name: track.tool_name.clone(),
                    input: track.tool_input.clone(),
                    state: ToolState::Done,
                    output,
                });
            }
        }
        _ => {
            if !track.tool_finished {
                if !track.tool_started {
                    track.tool_started = true;
                    events.push(Event::Tool {
                        tool_use_id: item_id.to_owned(),
                        name: track.tool_name.clone(),
                        input: track.tool_input.clone(),
                        state: ToolState::Started,
                        output: None,
                    });
                }
                track.tool_finished = true;
                let failure = item["failureReason"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .or(output);
                events.push(Event::Tool {
                    tool_use_id: item_id.to_owned(),
                    name: track.tool_name.clone(),
                    input: track.tool_input.clone(),
                    state: ToolState::Error,
                    output: failure,
                });
            }
        }
    }
    events
}

fn extract_tool_name(item: &Value, kind: &str) -> Option<String> {
    let raw = match kind {
        "subagent" => item["objective"]
            .as_str()
            .or_else(|| item["role"].as_str())
            .or(Some("Muse agent")),
        "workflow" => item["entryId"].as_str().or(Some("Workflow")),
        "userShell" => item["tool"].as_str().or(Some("shell")),
        _ => item["tool"].as_str(),
    };
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn extract_tool_input(item: &Value) -> Option<Value> {
    if let Some(args) = item["args"].as_str().filter(|s| !s.trim().is_empty()) {
        if let Ok(parsed) = serde_json::from_str::<Value>(args) {
            return Some(parsed);
        }
        return Some(json!({ "raw": args }));
    }
    if let Some(cmd) = item["commandText"].as_str().filter(|s| !s.is_empty()) {
        return Some(json!({ "command": cmd }));
    }
    if let Some(prompt) = item["objective"].as_str().filter(|s| !s.is_empty()) {
        return Some(json!({ "objective": prompt }));
    }
    None
}

fn extract_tool_output(item: &Value) -> Option<String> {
    let summary_joined = item["summary"].as_array().map(|arr| {
        arr.iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join("\n")
    });
    for candidate in [
        item["visibleOutput"].as_str(),
        item["result"]["text"].as_str(),
        item["result"]["summary"].as_str(),
        item["text"].as_str(),
        summary_joined.as_deref(),
        item["finalSummary"].as_str(),
        item["fallbackText"].as_str(),
    ] {
        if let Some(s) = candidate.map(str::trim).filter(|s| !s.is_empty()) {
            return Some(s.to_owned());
        }
    }
    None
}

fn finish_turn(turn: ActiveTurn, params: &Value) -> Vec<Event> {
    let duration_ms = turn.started_at.elapsed().as_millis() as u64;
    let usage = parse_token_usage(params.get("usage"));
    let terminal = params["terminal"].as_str().unwrap_or("failed");
    match terminal {
        "completed" | "cancelled" => vec![
            Event::Done {
                duration_ms,
                cost_usd: None,
                usage,
            },
            Event::Status {
                status: Status::Idle,
            },
        ],
        _ => {
            let message = params["error"]["message"]
                .as_str()
                .or_else(|| params["reason"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Muse turn failed.")
                .to_owned();
            vec![
                Event::Error { message },
                Event::Status {
                    status: Status::Error,
                },
            ]
        }
    }
}

fn parse_token_usage(u: Option<&Value>) -> Option<TokenUsage> {
    let u = u.filter(|v| v.is_object())?;
    let input_tokens = u["inputTokens"].as_u64().unwrap_or(0);
    let output_tokens = u["outputTokens"].as_u64().unwrap_or(0);
    let cache_read_tokens = u["cacheReadTokens"]
        .as_u64()
        .or_else(|| u["cachedTokens"].as_u64())
        .unwrap_or(0);
    let cache_write_tokens = u["cacheWriteTokens"].as_u64().unwrap_or(0);
    if input_tokens == 0 && output_tokens == 0 && cache_read_tokens == 0 && cache_write_tokens == 0
    {
        return None;
    }
    Some(TokenUsage {
        reasoning_tokens: None,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        cost_usd: None,
    })
}

fn parse_usage_changed(params: &Value) -> Option<Limits> {
    let window = params.get("window")?;
    let weekly = params.get("weekly")?;
    let tier = params["tier"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let make = |id: &str, kind: WindowKind, label: &str, entry: &Value| -> Option<UsageWindow> {
        let pct = entry["usedPercent"]
            .as_f64()
            .filter(|v| v.is_finite())?
            .clamp(0.0, 100.0);
        let resets_at = entry["resetsAtMs"]
            .as_f64()
            .filter(|ms| ms.is_finite() && *ms > 0.0 && *ms <= 8.64e15)
            .map(|ms| iso_utc(ms.round() as u64));
        Some(UsageWindow {
            scope: Default::default(),
            duration_minutes: None,
            id: id.into(),
            kind,
            label: label.into(),
            used_percent: pct,
            resets_at,
        })
    };
    let windows = vec![
        make("session", WindowKind::Session, "Session", window)?,
        make("weekly", WindowKind::Weekly, "Weekly", weekly)?,
    ];
    Some(Limits {
        plan: tier,
        windows,
        unavailable: None,
        ..Default::default()
    })
}

fn iso_utc(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    let millis = ms % 1000;
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = sod / 3600;
    let min = (sod % 3600) / 60;
    let sec = sod % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_strips_meta_api_key_and_disables_auto_update() {
        let env = build_muse_env(&[
            ("META_API_KEY".into(), "secret".into()),
            ("meta_api_key".into(), "secret2".into()),
            ("PATH".into(), "/usr/bin".into()),
        ]);
        assert!(!env
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("META_API_KEY")));
        assert!(env
            .iter()
            .any(|(k, v)| k == "MUSE_NO_AUTO_UPDATE" && v == "1"));
    }

    #[test]
    fn parses_meta_models_and_deduplicates() {
        let resp = json!({
            "models": [
                {
                    "providerId": "meta",
                    "modelId": "muse-large",
                    "displayLabel": "Muse Large",
                    "variants": ["low", "medium", "high", "xhigh"]
                },
                {
                    "providerId": "meta",
                    "modelId": "muse-large",
                    "displayLabel": "Duplicate",
                    "variants": ["low"]
                },
                {
                    "providerId": "other",
                    "modelId": "ignored",
                    "displayLabel": "Ignored",
                    "variants": []
                }
            ]
        });
        let list = parse_model_list(&resp);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "muse-large");
        assert_eq!(list[0].name, "Muse Large");
        assert!(list[0].supports_effort);
        assert_eq!(
            list[0].effort_levels,
            vec!["low", "medium", "high", "xhigh"]
        );
    }

    #[test]
    fn streams_deltas_without_duplicating_completed_text_and_maps_tools() {
        let state = Mutex::new(SessionState {
            session_id: Some("test".into()),
            active: Some(ActiveTurn {
                turn_id: "t1".into(),
                started_at: Instant::now(),
                interrupted: false,
                items: HashMap::new(),
            }),
            approval_tx: None,
        });

        let _ = handle_notification(
            &state,
            "item/started",
            &json!({
                "turnId": "t1",
                "item": { "itemId": "m1", "turnId": "t1", "kind": "agentMessage", "status": "inProgress", "revision": 1 }
            }),
        );
        handle_notification(
            &state,
            "item/started",
            &json!({
                "turnId": "t1",
                "item": { "itemId": "r1", "turnId": "t1", "kind": "reasoning", "status": "inProgress", "revision": 1 }
            }),
        );
        let thinking = handle_notification(
            &state,
            "item/delta",
            &json!({
                "turnId": "t1", "itemId": "r1", "field": "text", "delta": "checking"
            }),
        );
        assert!(
            matches!(thinking.as_slice(), [Event::Thinking { message_id, delta }]
            if message_id == "r1" && delta == "checking")
        );
        let summary = handle_notification(
            &state,
            "item/delta",
            &json!({
                "turnId": "t1", "itemId": "r1", "field": "summary.0", "delta": "summary"
            }),
        );
        assert!(
            matches!(summary.as_slice(), [Event::Thinking { message_id, delta }]
            if message_id == "r1-summary-0" && delta == "summary")
        );
        let d1 = handle_notification(
            &state,
            "item/delta",
            &json!({ "turnId": "t1", "itemId": "m1", "field": "text", "delta": "Hello " }),
        );
        assert!(
            matches!(&d1[0], Event::Text { message_id, delta } if message_id == "m1" && delta == "Hello ")
        );

        let done_item = handle_notification(
            &state,
            "item/completed",
            &json!({
                "turnId": "t1",
                "item": {
                    "itemId": "m1",
                    "turnId": "t1",
                    "kind": "agentMessage",
                    "status": "completed",
                    "revision": 2,
                    "text": "Hello world!"
                }
            }),
        );
        assert_eq!(done_item.len(), 1);
        assert!(
            matches!(&done_item[0], Event::Text { message_id, delta } if message_id == "m1" && delta == "world!")
        );

        let tool_start = handle_notification(
            &state,
            "item/started",
            &json!({
                "turnId": "t1",
                "item": {
                    "itemId": "tc1",
                    "turnId": "t1",
                    "kind": "toolCall",
                    "tool": "read_file",
                    "args": "{\"path\":\"src/main.rs\"}",
                    "status": "inProgress",
                    "revision": 1
                }
            }),
        );
        assert!(matches!(
            &tool_start[0],
            Event::Tool { tool_use_id, name, state: ToolState::Started, .. }
            if tool_use_id == "tc1" && name == "read_file"
        ));

        let update = handle_notification(
            &state,
            "item/delta",
            &json!({
                "turnId": "t1", "itemId": "tc1", "field": "visibleOutput", "delta": "reading"
            }),
        );
        assert!(
            matches!(update.as_slice(), [Event::Tool { state: ToolState::Started, output: Some(out), .. }]
            if out == "reading")
        );

        let tool_end = handle_notification(
            &state,
            "item/completed",
            &json!({
                "turnId": "t1",
                "item": {
                    "itemId": "tc1",
                    "turnId": "t1",
                    "kind": "toolCall",
                    "tool": "read_file",
                    "status": "completed",
                    "revision": 2,
                    "visibleOutput": "fn main() {}"
                }
            }),
        );
        assert!(matches!(
            &tool_end[0],
            Event::Tool { state: ToolState::Done, output: Some(out), .. } if out == "fn main() {}"
        ));

        let finished = handle_notification(
            &state,
            "turn/completed",
            &json!({
                "turnId": "t1",
                "terminal": "completed",
                "usage": { "inputTokens": 120, "outputTokens": 45, "cacheReadTokens": 80 }
            }),
        );
        assert!(matches!(
            &finished[0],
            Event::Done { usage: Some(u), .. } if u.input_tokens == 120 && u.output_tokens == 45 && u.cache_read_tokens == 80
        ));
        assert!(matches!(
            &finished[1],
            Event::Status {
                status: Status::Idle
            }
        ));
    }

    #[test]
    fn context_is_scoped_to_native_session() {
        let state = Mutex::new(SessionState {
            session_id: Some("main".into()),
            ..Default::default()
        });
        let read = |id: &str| {
            handle_notification(
                &state,
                "session/contextUsage",
                &json!({"sessionId":id,"usedTokens":32,"windowTokens":128}),
            )
        };
        assert!(read("other").is_empty());
        assert!(matches!(
            read("main").as_slice(),
            [Event::Context {
                used: 32,
                capacity: Some(128)
            }]
        ));
    }

    #[test]
    fn maps_usage_changed_and_auto_approval() {
        let state = Mutex::new(SessionState::default());
        let events = handle_notification(
            &state,
            "usage/changed",
            &json!({
                "observedAtMs": 1796857505000.0,
                "tier": "Pro",
                "window": { "usedPercent": 42.5, "windowDurationMins": 300, "resetsAtMs": 1796857505000.0 },
                "weekly": { "usedPercent": 15.0, "resetsAtMs": 1796943905000.0 }
            }),
        );
        assert_eq!(events.len(), 1);
        match &events[0] {
            Event::Usage(limits) => {
                assert_eq!(limits.plan.as_deref(), Some("Pro"));
                assert_eq!(limits.windows.len(), 2);
                assert_eq!(limits.windows[0].used_percent, 42.5);
                assert_eq!(
                    limits.windows[0].resets_at.as_deref(),
                    Some("2026-12-09T23:05:05.000Z")
                );
            }
            _ => panic!("expected Usage event"),
        }

        let decision = pick_auto_approval(&json!({
            "sessionId": "s1",
            "approvalId": "a1",
            "status": "pending",
            "currentRequirementId": { "approvalId": "a1", "sourceIndex": 0 },
            "availableChoices": [
                { "choiceId": "deny", "label": "Deny", "decision": "denied", "scope": "once" },
                { "choiceId": "allow", "label": "Allow", "decision": "approved", "scope": "once" }
            ]
        }))
        .unwrap();
        assert_eq!(decision.choice_id, "allow");
    }
}
