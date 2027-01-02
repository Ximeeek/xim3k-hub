//! Shared Agent Client Protocol (ACP v1 & v2) adapter and model probe, ported from T3 Code
//! (`packages/provider-acp` & `packages/effect-acp`, MIT).
type MapMode = fn(Mode, &SessionState) -> Vec<(&'static str, &'static str)>;

use crate::agent::{
    adapter::{
        Adapter, Emit, Event, Image, Launch, McpEndpoint, Probe, TokenUsage, ToolState, Turn,
    },
    jsonrpc::{Incoming, Peer, Rpc},
    Effort, Mode, ModelInfo, Status,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, PoisonError,
    },
    time::{Duration, Instant},
};

const INIT_TIMEOUT: Duration = Duration::from_secs(45);
const SESSION_TIMEOUT: Duration = Duration::from_secs(90);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(20);
const PROMPT_TIMEOUT: Duration = Duration::from_secs(3600);
const MAX_FS_READ_BYTES: u64 = 4 * 1024 * 1024;
const MAX_FS_WRITE_BYTES: usize = 8 * 1024 * 1024;

/// Driver-specific behavior knobs for [`open`] and [`probe_models`].
#[derive(Clone, Copy)]
pub(crate) struct AcpConfig {
    pub args: &'static [&'static str],
    pub client_name: &'static str,
    pub allow_fs_read: bool,
    pub allow_fs_write: bool,
    supervised: bool,
    pub accepts_unadvertised_http_mcp: bool,
    pub allow_always_on_permission: bool,
    pub ignore_subtask_updates: bool,
    pub resolve_model: Option<fn(&str, &SessionState) -> String>,
    pub map_mode: Option<MapMode>,
}

impl AcpConfig {
    pub const fn new(args: &'static [&'static str]) -> Self {
        Self {
            args,
            client_name: "xim3k-hub",
            allow_fs_read: true,
            allow_fs_write: true,
            supervised: true,
            accepts_unadvertised_http_mcp: false,
            allow_always_on_permission: false,
            ignore_subtask_updates: false,
            resolve_model: None,
            map_mode: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SelectChoice {
    pub value: String,
    pub name: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ConfigOption {
    pub id: String,
    pub category: Option<String>,
    pub kind: String,
    pub current_value: Option<String>,
    pub choices: Vec<SelectChoice>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ModeOption {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ModelCandidate {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub meta: Option<Value>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct SessionState {
    pub session_id: String,
    pub is_v2: bool,
    pub config_options: Vec<ConfigOption>,
    pub modes: Vec<ModeOption>,
    pub current_mode_id: Option<String>,
    pub models: Vec<ModelCandidate>,
    pub current_model_id: Option<String>,
    pub supports_images: bool,
}

#[derive(Clone, Debug)]
struct InitInfo {
    is_v2: bool,
    load_session: bool,
    resume_session: bool,
    http_mcp: bool,
    supports_images: bool,
}

#[derive(Clone, Debug)]
struct ToolSnapshot {
    name: String,
    input: Value,
    state: ToolState,
    output: Option<String>,
}

struct SharedState {
    session: SessionState,
    tools: HashMap<String, ToolSnapshot>,
    turn_seq: u64,
    msg_seq: u64,
    tool_since_text: bool,
    active_msg_id: Option<String>,
    turn_usage: Option<TokenUsage>,
}

impl SharedState {
    fn new() -> Self {
        Self {
            session: SessionState::default(),
            tools: HashMap::new(),
            turn_seq: 0,
            msg_seq: 0,
            tool_since_text: false,
            active_msg_id: None,
            turn_usage: None,
        }
    }

    fn next_message_id(&mut self, explicit: Option<&str>) -> String {
        if let Some(id) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
            let owned = id.to_owned();
            self.active_msg_id = Some(owned.clone());
            self.tool_since_text = false;
            return owned;
        }
        if self.tool_since_text || self.active_msg_id.is_none() {
            self.msg_seq += 1;
            self.tool_since_text = false;
            self.active_msg_id = Some(format!("acp-{}-{}", self.turn_seq, self.msg_seq));
        }
        self.active_msg_id.clone().unwrap_or_default()
    }
}

struct TurnJob {
    prompt: String,
    images: Vec<Image>,
    model: Option<String>,
    effort: Option<Effort>,
    mode: Mode,
}

pub(crate) struct AcpAdapter {
    rpc: Arc<Mutex<Option<Rpc>>>,
    peer: Peer,
    session_id: String,
    emit: Emit,
    busy: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
    worker_tx: mpsc::Sender<TurnJob>,
}

impl Drop for AcpAdapter {
    fn drop(&mut self) {
        self.rpc
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
    }
}

impl Adapter for AcpAdapter {
    fn send(&mut self, turn: &Turn) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("The provider process has exited.".into());
        }
        if self
            .busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err("A turn is already in progress.".into());
        }
        let job = TurnJob {
            prompt: turn.prompt.to_owned(),
            images: turn
                .images
                .iter()
                .map(|img| Image {
                    mime: img.mime.clone(),
                    path: img.path.clone(),
                })
                .collect(),
            model: turn.model.map(str::to_owned),
            effort: turn.effort,
            mode: turn.mode,
        };
        (self.emit)(Event::Status {
            status: Status::Running,
        });
        if self.worker_tx.send(job).is_err() {
            self.busy.store(false, Ordering::Release);
            (self.emit)(Event::Status {
                status: Status::Error,
            });
            return Err("The ACP turn worker has stopped.".into());
        }
        Ok(())
    }

    fn interrupt(&mut self) -> Result<(), String> {
        // ACP `session/cancel` is a JSON-RPC notification (must have no `id`).
        self.peer
            .notify("session/cancel", json!({ "sessionId": self.session_id }))
    }
}

fn call_rpc(
    rpc: &Mutex<Option<Rpc>>,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let rx = {
        let guard = rpc.lock().unwrap_or_else(PoisonError::into_inner);
        let client = guard.as_ref().ok_or("The provider process has exited.")?;
        client.request(method, params)?
    };
    match rx.recv_timeout(timeout) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => Err(format!("{method} timed out.")),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("The provider process has exited.".into()),
    }
}

pub(crate) fn open(launch: Launch, mut config: AcpConfig) -> Result<Box<dyn Adapter>, String> {
    config.supervised = launch.policy != crate::agent::requests::Policy::Full;
    if config.supervised {
        config.allow_fs_write = false;
    }
    let cwd = fs::canonicalize(&launch.cwd).unwrap_or_else(|_| launch.cwd.clone());
    let shared = Arc::new(Mutex::new(SharedState::new()));
    let suppress_updates = Arc::new(AtomicBool::new(false));
    let closed = Arc::new(AtomicBool::new(false));
    let busy = Arc::new(AtomicBool::new(false));

    let raw_rpc = spawn_acp_rpc(
        &launch.cli,
        &cwd,
        &launch.env,
        config,
        shared.clone(),
        suppress_updates.clone(),
        closed.clone(),
        Some(launch.emit.clone()),
    )?;
    let peer = raw_rpc.peer();

    let init = initialize_connection(&raw_rpc, &config)?;
    let mcp_servers = build_mcp_servers(
        launch.mcp.as_ref(),
        init.http_mcp || config.accepts_unadvertised_http_mcp,
    );
    let session_state = setup_session(
        &raw_rpc,
        &init,
        &cwd,
        launch.resume.as_deref(),
        &mcp_servers,
        &suppress_updates,
    )?;

    let session_id = session_state.session_id.clone();
    let initial_model = session_state.current_model_id.clone();
    {
        let mut guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        guard.session = session_state;
    }

    (launch.emit)(Event::Session {
        provider_session_id: session_id.clone(),
        model: initial_model,
    });

    let rpc = Arc::new(Mutex::new(Some(raw_rpc)));
    let (worker_tx, worker_rx) = mpsc::channel::<TurnJob>();
    spawn_turn_worker(TurnWorkerCtx {
        rpc: rpc.clone(),
        emit: launch.emit.clone(),
        shared,
        busy: busy.clone(),
        closed: closed.clone(),
        config,
        instructions: launch.instructions,
        worker_rx,
    });

    Ok(Box::new(AcpAdapter {
        rpc,
        peer,
        session_id,
        emit: launch.emit,
        busy,
        closed,
        worker_tx,
    }))
}

/// Probes available models via ACP `initialize` + `session/new`, then shuts down the process.
pub(crate) fn probe_models(probe: &Probe, config: &AcpConfig) -> Result<Vec<ModelInfo>, String> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let shared = Arc::new(Mutex::new(SharedState::new()));
    let suppress_updates = Arc::new(AtomicBool::new(false));
    let closed = Arc::new(AtomicBool::new(false));

    let config = &AcpConfig {
        allow_fs_read: false,
        allow_fs_write: false,
        ..*config
    };
    let rpc = spawn_acp_rpc(
        &probe.cli,
        &cwd,
        &probe.env,
        *config,
        shared,
        suppress_updates.clone(),
        closed,
        None,
    )?;

    let init = initialize_connection(&rpc, config)?;
    let session = setup_session(&rpc, &init, &cwd, None, &[], &suppress_updates)?;
    Ok(models_from_session(&session))
}

#[allow(clippy::too_many_arguments)]
fn spawn_acp_rpc(
    cli: &Path,
    cwd: &Path,
    env: &[(String, String)],
    config: AcpConfig,
    shared: Arc<Mutex<SharedState>>,
    suppress_updates: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
    emit: Option<Emit>,
) -> Result<Rpc, String> {
    let cwd_owned = cwd.to_path_buf();
    Rpc::spawn(
        cli,
        config.args,
        Some(cwd),
        env,
        move |incoming, peer| match incoming {
            Incoming::Request { id, method, params } => {
                let Some(emit) = emit.as_ref() else {
                    let _ = peer.fail(id, -32601, "Client requests unavailable during discovery");
                    return;
                };
                let session = shared
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .session
                    .session_id
                    .clone();
                if matches!(
                    method.as_str(),
                    "session/request_permission" | "elicitation/create"
                ) && (session.is_empty() || params["sessionId"] != session)
                {
                    let _ = peer.fail(id, -32602, "Unknown session");
                    return;
                }
                if method == "elicitation/create" {
                    review_form(emit, peer, id, params);
                } else if method == "session/request_permission" && config.supervised {
                    review_permission(emit, peer, id, &params);
                } else {
                    handle_incoming_request(peer, id, &method, &params, &cwd_owned, &config);
                }
            }
            Incoming::Notification { method, params } => {
                if method == "session/update" {
                    handle_session_update(
                        &params,
                        &shared,
                        &suppress_updates,
                        &config,
                        emit.as_ref(),
                    );
                }
            }
            Incoming::Closed { stderr } => {
                closed.store(true, Ordering::Release);
                if let Some(emit) = &emit {
                    let trimmed = stderr.trim();
                    if !trimmed.is_empty() {
                        emit(Event::Error {
                            message: "ACP agent exited with an error.".into(),
                        });
                    }
                    emit(Event::Exited);
                }
            }
        },
    )
}

struct TurnWorkerCtx {
    rpc: Arc<Mutex<Option<Rpc>>>,
    emit: Emit,
    shared: Arc<Mutex<SharedState>>,
    busy: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
    config: AcpConfig,
    instructions: Option<String>,
    worker_rx: mpsc::Receiver<TurnJob>,
}

fn spawn_turn_worker(ctx: TurnWorkerCtx) {
    std::thread::spawn(move || {
        let mut applied_mode: Option<Mode> = None;
        let mut applied_model: Option<Option<String>> = None;
        let mut applied_effort: Option<Option<Effort>> = None;
        let mut instructions_sent = false;

        while let Ok(job) = ctx.worker_rx.recv() {
            let started = Instant::now();
            let result = run_turn(
                &ctx,
                &job,
                &mut applied_mode,
                &mut applied_model,
                &mut applied_effort,
                &mut instructions_sent,
            );
            ctx.busy.store(false, Ordering::Release);

            match result {
                Ok(outcome) => {
                    let duration_ms = started.elapsed().as_millis() as u64;
                    if outcome.cancelled {
                        (ctx.emit)(Event::Interrupted {
                            duration_ms,
                            usage: outcome.usage,
                        });
                        (ctx.emit)(Event::Status {
                            status: Status::Idle,
                        });
                    } else if let Some(error_msg) = outcome.error {
                        (ctx.emit)(Event::Error { message: error_msg });
                        (ctx.emit)(Event::Status {
                            status: Status::Error,
                        });
                    } else {
                        (ctx.emit)(Event::Done {
                            duration_ms,
                            cost_usd: outcome.usage.and_then(|u| u.cost_usd),
                            usage: outcome.usage,
                        });
                        (ctx.emit)(Event::Status {
                            status: Status::Idle,
                        });
                    }
                }
                Err(message) => {
                    if !ctx.closed.load(Ordering::Acquire) {
                        (ctx.emit)(Event::Error { message });
                        (ctx.emit)(Event::Status {
                            status: Status::Error,
                        });
                    }
                }
            }
        }
    });
}

struct TurnOutcome {
    cancelled: bool,
    usage: Option<TokenUsage>,
    error: Option<String>,
}

fn run_turn(
    ctx: &TurnWorkerCtx,
    job: &TurnJob,
    applied_mode: &mut Option<Mode>,
    applied_model: &mut Option<Option<String>>,
    applied_effort: &mut Option<Option<Effort>>,
    instructions_sent: &mut bool,
) -> Result<TurnOutcome, String> {
    let mut session_snapshot = {
        let mut guard = ctx.shared.lock().unwrap_or_else(PoisonError::into_inner);
        guard.turn_seq += 1;
        guard.msg_seq = 0;
        guard.tool_since_text = false;
        guard.active_msg_id = None;
        guard.turn_usage = None;
        guard.session.clone()
    };

    if *applied_mode != Some(job.mode) {
        apply_mode(&ctx.rpc, &ctx.config, &mut session_snapshot, job.mode)?;
        *applied_mode = Some(job.mode);
    }

    let wanted_model = job.model.clone();
    if applied_model.as_ref() != Some(&wanted_model) {
        if let Some(raw_model) = wanted_model.as_deref() {
            let resolved = match ctx.config.resolve_model {
                Some(resolve) => resolve(raw_model, &session_snapshot),
                None => raw_model.to_owned(),
            };
            if !resolved.is_empty()
                && session_snapshot.current_model_id.as_deref() != Some(resolved.as_str())
            {
                apply_model(&ctx.rpc, &mut session_snapshot, &resolved)?;
                (ctx.emit)(Event::Session {
                    provider_session_id: session_snapshot.session_id.clone(),
                    model: Some(resolved.clone()),
                });
            }
        }
        *applied_model = Some(wanted_model);
    }

    if applied_effort.as_ref() != Some(&job.effort) {
        if let Some(effort) = job.effort {
            apply_effort(&ctx.rpc, &mut session_snapshot, effort)?;
        }
        *applied_effort = Some(job.effort);
    }

    {
        let mut guard = ctx.shared.lock().unwrap_or_else(PoisonError::into_inner);
        guard.session = session_snapshot.clone();
    }

    let prompt_text = if !*instructions_sent {
        let combined = match ctx.instructions.as_deref() {
            Some(inst) => prefix_instructions(&job.prompt, inst),
            None => job.prompt.clone(),
        };
        if ctx.instructions.is_some() && !job.prompt.trim_start().starts_with('/') {
            *instructions_sent = true;
        }
        combined
    } else {
        job.prompt.clone()
    };

    let blocks = build_prompt_blocks(&prompt_text, &job.images, session_snapshot.supports_images)?;
    if blocks.is_empty() {
        return Err("ACP turn requires non-empty text or attachments.".into());
    }

    let resp = call_rpc(
        &ctx.rpc,
        "session/prompt",
        json!({
            "sessionId": session_snapshot.session_id,
            "prompt": blocks,
        }),
        PROMPT_TIMEOUT,
    )?;

    let fallback_usage = {
        let guard = ctx.shared.lock().unwrap_or_else(PoisonError::into_inner);
        guard.turn_usage
    };
    Ok(parse_prompt_response(&resp, fallback_usage))
}

fn initialize_connection(rpc: &Rpc, config: &AcpConfig) -> Result<InitInfo, String> {
    let params = json!({
        "protocolVersion": 2,
        "clientCapabilities": {
            "elicitation":{"form":{}},
            "fs": {
                "readTextFile": config.allow_fs_read,
                "writeTextFile": config.allow_fs_write,
            },
            "terminal": false,
            "session": {
                "notices": {},
                "compaction": {},
            },
        },
        "clientInfo": {
            "name": config.client_name,
            "version": env!("CARGO_PKG_VERSION"),
        },
    });
    let resp = rpc.call("initialize", params, INIT_TIMEOUT)?;
    Ok(parse_initialize_response(&resp))
}

fn parse_initialize_response(resp: &Value) -> InitInfo {
    let is_v2 = resp.get("capabilities").is_some()
        || (resp.get("info").is_some() && resp.get("agentCapabilities").is_none());
    let caps = resp
        .get("capabilities")
        .or_else(|| resp.get("agentCapabilities"))
        .unwrap_or(&Value::Null);
    let load_session = caps["loadSession"].as_bool().unwrap_or(false);
    let session_caps = caps
        .get("sessionCapabilities")
        .or_else(|| caps.get("session"))
        .unwrap_or(&Value::Null);
    let resume_session = !session_caps["resume"].is_null();
    let mcp_caps = caps
        .get("mcpCapabilities")
        .or_else(|| caps.get("mcp"))
        .unwrap_or(&Value::Null);
    let http_mcp = mcp_caps["http"].as_bool().unwrap_or(false);
    let supports_images = caps["promptCapabilities"]["image"]
        .as_bool()
        .unwrap_or(true);

    InitInfo {
        is_v2,
        load_session,
        resume_session,
        http_mcp,
        supports_images,
    }
}

fn setup_session(
    rpc: &Rpc,
    init: &InitInfo,
    cwd: &Path,
    resume_id: Option<&str>,
    mcp_servers: &[Value],
    suppress_updates: &AtomicBool,
) -> Result<SessionState, String> {
    let cwd_str = cwd.to_string_lossy().into_owned();
    let session_call = |method: &str, params: Value, suppress: bool| -> Result<Value, String> {
        if suppress {
            suppress_updates.store(true, Ordering::Release);
        }
        let first = rpc.call(method, params, SESSION_TIMEOUT);
        if suppress {
            suppress_updates.store(false, Ordering::Release);
        }
        first.map_err(|err| {
            if looks_like_auth_required(&err) {
                "Authentication required".to_owned()
            } else {
                err
            }
        })
    };
    if let Some(rid) = resume_id.map(str::trim).filter(|s| !s.is_empty()) {
        if init.load_session {
            let params = json!({
                "sessionId": rid,
                "cwd": cwd_str,
                "mcpServers": mcp_servers,
            });
            let response = session_call("session/load", params, true);
            if response
                .as_ref()
                .is_err_and(|e| looks_like_auth_required(e))
            {
                return Err("Authentication required".into());
            }
            if let Ok(resp) = response {
                return Ok(parse_session_response(
                    &resp,
                    Some(rid),
                    init.is_v2,
                    init.supports_images,
                ));
            }
        }
        if init.resume_session {
            let params = json!({
                "sessionId": rid,
                "cwd": cwd_str,
                "mcpServers": mcp_servers,
            });
            let response = session_call("session/resume", params, true);
            if response
                .as_ref()
                .is_err_and(|e| looks_like_auth_required(e))
            {
                return Err("Authentication required".into());
            }
            if let Ok(resp) = response {
                return Ok(parse_session_response(
                    &resp,
                    Some(rid),
                    init.is_v2,
                    init.supports_images,
                ));
            }
        }
    }

    let resp = session_call(
        "session/new",
        json!({
            "cwd": cwd_str,
            "mcpServers": mcp_servers,
        }),
        false,
    )?;
    Ok(parse_session_response(
        &resp,
        None,
        init.is_v2,
        init.supports_images,
    ))
}

pub(crate) fn parse_session_response(
    resp: &Value,
    fallback_id: Option<&str>,
    is_v2: bool,
    supports_images: bool,
) -> SessionState {
    let session_id = resp["sessionId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(fallback_id)
        .unwrap_or_default()
        .to_owned();
    let config_options = parse_config_options(&resp["configOptions"]);
    let (modes, current_mode_id) = parse_modes_field(&resp["modes"], &config_options);
    let (models, current_model_id) = parse_models_field(&resp["models"], &config_options);
    SessionState {
        session_id,
        is_v2,
        config_options,
        modes,
        current_mode_id,
        models,
        current_model_id,
        supports_images,
    }
}

fn parse_config_options(raw: &Value) -> Vec<ConfigOption> {
    let Some(items) = raw.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let id = item["id"].as_str()?.trim().to_owned();
            if id.is_empty() {
                return None;
            }
            let category = item["category"].as_str().map(str::to_owned);
            let kind = item["type"].as_str().unwrap_or("select").to_owned();
            let current_value = item.get("currentValue").and_then(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Bool(b) => Some(b.to_string()),
                _ => None,
            });
            let choices = parse_select_choices(&item["options"]);
            Some(ConfigOption {
                id,
                category,
                kind,
                current_value,
                choices,
            })
        })
        .collect()
}

fn parse_select_choices(raw: &Value) -> Vec<SelectChoice> {
    let Some(items) = raw.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        if let Some(group) = item.get("options").and_then(Value::as_array) {
            for sub in group {
                if let Some(choice) = parse_one_choice(sub) {
                    out.push(choice);
                }
            }
        } else if let Some(choice) = parse_one_choice(item) {
            out.push(choice);
        }
    }
    out
}

fn parse_one_choice(item: &Value) -> Option<SelectChoice> {
    let value = item["value"].as_str()?.to_owned();
    let name = item["name"].as_str().unwrap_or(&value).to_owned();
    let description = item["description"].as_str().map(str::to_owned);
    Some(SelectChoice {
        value,
        name,
        description,
    })
}

fn parse_modes_field(
    raw: &Value,
    config_options: &[ConfigOption],
) -> (Vec<ModeOption>, Option<String>) {
    if let Some(opt) = config_options
        .iter()
        .find(|o| o.category.as_deref() == Some("mode") || o.id == "mode")
    {
        let modes = opt
            .choices
            .iter()
            .map(|c| ModeOption {
                id: c.value.clone(),
                name: c.name.clone(),
            })
            .collect();
        return (modes, opt.current_value.clone());
    }
    let current = raw["currentModeId"].as_str().map(str::to_owned);
    let modes = raw["availableModes"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    let id = m["id"].as_str()?.to_owned();
                    let name = m["name"].as_str().unwrap_or(&id).to_owned();
                    Some(ModeOption { id, name })
                })
                .collect()
        })
        .unwrap_or_default();
    (modes, current)
}

fn parse_models_field(
    raw: &Value,
    config_options: &[ConfigOption],
) -> (Vec<ModelCandidate>, Option<String>) {
    let meta_map: HashMap<&str, &Value> = raw["availableModels"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|m| Some((m["modelId"].as_str()?, m.get("_meta")?)))
                .collect()
        })
        .unwrap_or_default();

    if let Some(opt) = config_options
        .iter()
        .find(|o| o.category.as_deref() == Some("model") || o.id == "model")
    {
        let models = opt
            .choices
            .iter()
            .map(|c| ModelCandidate {
                id: c.value.clone(),
                name: c.name.clone(),
                description: c.description.clone(),
                meta: meta_map.get(c.value.as_str()).map(|v| (*v).clone()),
            })
            .collect();
        return (models, opt.current_value.clone());
    }

    let current = raw["currentModelId"].as_str().map(str::to_owned);
    let models = raw["availableModels"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    let id = m["modelId"].as_str()?.to_owned();
                    let name = m["name"].as_str().unwrap_or(&id).to_owned();
                    let description = m["description"].as_str().map(str::to_owned);
                    let meta = m.get("_meta").cloned();
                    Some(ModelCandidate {
                        id,
                        name,
                        description,
                        meta,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    (models, current)
}

pub(crate) fn models_from_session(session: &SessionState) -> Vec<ModelInfo> {
    let effort_opt = find_effort_option(&session.config_options);
    let default_levels: Vec<String> = effort_opt
        .map(|opt| opt.choices.iter().map(|c| c.value.clone()).collect())
        .unwrap_or_default();

    session
        .models
        .iter()
        .map(|m| {
            let mut effort_levels = default_levels.clone();
            if let Some(meta) = &m.meta {
                if meta["supportsReasoningEffort"].as_bool() == Some(false) {
                    effort_levels.clear();
                } else if let Some(arr) = meta["reasoningEfforts"].as_array() {
                    effort_levels = arr
                        .iter()
                        .filter_map(|e| e["value"].as_str().map(str::to_owned))
                        .collect();
                }
            }
            ModelInfo {
                supports_images: Some(session.supports_images),
                id: m.id.clone(),
                name: m.name.clone(),
                description: m.description.clone().unwrap_or_default(),
                supports_effort: !effort_levels.is_empty(),
                effort_levels,
            }
        })
        .collect()
}

fn find_effort_option(options: &[ConfigOption]) -> Option<&ConfigOption> {
    options
        .iter()
        .find(|o| o.category.as_deref() == Some("thought_level"))
        .or_else(|| {
            options.iter().find(|o| {
                matches!(
                    o.id.as_str(),
                    "reasoningEffort" | "effortLevel" | "effort" | "thought_level"
                )
            })
        })
}

fn set_config_option(
    rpc: &Mutex<Option<Rpc>>,
    session: &mut SessionState,
    config_id: &str,
    value: &str,
    is_bool: bool,
) -> Result<(), String> {
    let payload = if session.is_v2 {
        if is_bool {
            json!({
                "sessionId": session.session_id,
                "configId": config_id,
                "type": "boolean",
                "value": value == "true",
            })
        } else {
            json!({
                "sessionId": session.session_id,
                "configId": config_id,
                "type": "id",
                "value": value,
            })
        }
    } else {
        json!({
            "sessionId": session.session_id,
            "configId": config_id,
            "value": value,
        })
    };
    let resp = call_rpc(rpc, "session/set_config_option", payload, CONTROL_TIMEOUT)?;
    if resp["configOptions"].is_array() {
        session.config_options = parse_config_options(&resp["configOptions"]);
    }
    Ok(())
}

fn apply_mode(
    rpc: &Mutex<Option<Rpc>>,
    config: &AcpConfig,
    session: &mut SessionState,
    mode: Mode,
) -> Result<(), String> {
    if let Some(mapper) = config.map_mode {
        for (config_id, value) in mapper(mode, session) {
            if let Some(opt) = session.config_options.iter().find(|o| o.id == config_id) {
                let is_bool = opt.kind == "boolean";
                if opt.current_value.as_deref() != Some(value) {
                    set_config_option(rpc, session, config_id, value, is_bool)?;
                }
            }
        }
        return Ok(());
    }

    let Some(target) = pick_mode_id(&session.modes, mode) else {
        return Ok(());
    };
    if session.current_mode_id.as_deref() == Some(target.as_str()) {
        return Ok(());
    }
    if let Some(opt_id) = session
        .config_options
        .iter()
        .find(|o| o.category.as_deref() == Some("mode") || o.id == "mode")
        .map(|o| o.id.clone())
    {
        set_config_option(rpc, session, &opt_id, &target, false)?;
    } else if !session.is_v2 {
        call_rpc(
            rpc,
            "session/set_mode",
            json!({ "sessionId": session.session_id, "modeId": target }),
            CONTROL_TIMEOUT,
        )?;
    }
    session.current_mode_id = Some(target);
    Ok(())
}

fn pick_mode_id(modes: &[ModeOption], wanted: Mode) -> Option<String> {
    if modes.is_empty() {
        return None;
    }
    match wanted {
        Mode::Plan => modes
            .iter()
            .find(|m| m.id.eq_ignore_ascii_case("plan"))
            .or_else(|| {
                modes.iter().find(|m| {
                    m.id.to_ascii_lowercase().contains("plan")
                        || m.name.to_ascii_lowercase().contains("plan")
                })
            })
            .map(|m| m.id.clone()),
        Mode::Chat => {
            for preferred in [
                "default",
                "code",
                "agent",
                "chat",
                "normal",
                "bypassPermissions",
            ] {
                if let Some(m) = modes.iter().find(|m| m.id.eq_ignore_ascii_case(preferred)) {
                    return Some(m.id.clone());
                }
            }
            modes
                .iter()
                .find(|m| !m.id.to_ascii_lowercase().contains("plan"))
                .map(|m| m.id.clone())
        }
    }
}

fn apply_model(
    rpc: &Mutex<Option<Rpc>>,
    session: &mut SessionState,
    model_id: &str,
) -> Result<(), String> {
    if let Some(opt_id) = session
        .config_options
        .iter()
        .find(|o| o.category.as_deref() == Some("model") || o.id == "model")
        .map(|o| o.id.clone())
    {
        set_config_option(rpc, session, &opt_id, model_id, false)?;
    } else if !session.is_v2 {
        match call_rpc(
            rpc,
            "session/set_model",
            json!({ "sessionId": session.session_id, "modelId": model_id }),
            CONTROL_TIMEOUT,
        ) {
            Ok(_) => {}
            Err(err) if is_method_not_found(&err) => {
                set_config_option(rpc, session, "model", model_id, false)?;
            }
            Err(err) => return Err(err),
        }
    } else {
        set_config_option(rpc, session, "model", model_id, false)?;
    }
    session.current_model_id = Some(model_id.to_owned());
    Ok(())
}

fn apply_effort(
    rpc: &Mutex<Option<Rpc>>,
    session: &mut SessionState,
    effort: Effort,
) -> Result<(), String> {
    let Some(opt) = find_effort_option(&session.config_options) else {
        return Ok(());
    };
    let opt_id = opt.id.clone();
    let aliases: &[&str] = match effort {
        Effort::Minimal => &["minimal", "low"],
        Effort::Low => &["low", "minimal"],
        Effort::Medium => &["medium", "med", "default"],
        Effort::High => &["high"],
        Effort::Xhigh => &["xhigh", "extra_high", "extrahigh", "very_high", "high"],
        Effort::Max => &["max", "xhigh", "high"],
    };
    let chosen = aliases.iter().find_map(|alias| {
        opt.choices
            .iter()
            .find(|c| c.value.eq_ignore_ascii_case(alias) || c.name.eq_ignore_ascii_case(alias))
            .map(|c| c.value.clone())
    });
    if let Some(value) = chosen {
        if opt.current_value.as_deref() != Some(value.as_str()) {
            set_config_option(rpc, session, &opt_id, &value, false)?;
        }
    }
    Ok(())
}

pub(crate) fn build_mcp_servers(mcp: Option<&McpEndpoint>, include_http: bool) -> Vec<Value> {
    if !include_http {
        return Vec::new();
    }
    let Some(mcp) = mcp else {
        return Vec::new();
    };
    vec![json!({
        "type": "http",
        "name": mcp.name,
        "url": mcp.url,
        "headers": [
            { "name": "Authorization", "value": format!("Bearer {}", mcp.token) }
        ]
    })]
}

pub(crate) fn prefix_instructions(prompt: &str, instructions: &str) -> String {
    let inst = instructions.trim();
    if inst.is_empty() || prompt.trim_start().starts_with('/') {
        return prompt.to_owned();
    }
    if prompt.trim().is_empty() {
        format!("<t3_code_instructions>\n{inst}\n</t3_code_instructions>")
    } else {
        format!(
            "<t3_code_instructions>\n{inst}\n</t3_code_instructions>\n\n<user_request>\n{prompt}\n</user_request>"
        )
    }
}

pub(crate) fn build_prompt_blocks(
    prompt: &str,
    images: &[Image],
    supports_images: bool,
) -> Result<Vec<Value>, String> {
    let mut blocks = Vec::new();
    if !prompt.is_empty() {
        blocks.push(json!({ "type": "text", "text": prompt }));
    }
    for image in images {
        if supports_images {
            let bytes = fs::read(&image.path)
                .map_err(|e| format!("Cannot read image '{}': {e}", image.path.display()))?;
            let data = encode_base64(&bytes);
            blocks.push(json!({
                "type": "image",
                "data": data,
                "mimeType": image.mime,
            }));
        } else {
            return Err(
                "This provider does not accept images. Select a vision-capable provider.".into(),
            );
        }
    }
    Ok(blocks)
}

pub(super) fn review_permission(emit: &Emit, peer: &Peer, id: Value, params: &Value) {
    use crate::agent::requests::{Decision, Detail, Request};
    let peer = peer.clone();
    let allow = choose_permission_response(params, false);
    let tool = &params["toolCall"];
    let name = tool["title"]
        .as_str()
        .unwrap_or("Tool request")
        .chars()
        .take(200)
        .collect();
    let input = tool["rawInput"].to_string().chars().take(4000).collect();
    emit(Event::Request(Request {
        rpc_id: id.clone(),
        turn: params["sessionId"].as_str().unwrap_or_default().into(),
        detail: Detail::Tool { name, input },
        timeout_ms: None,
        reply: Box::new(move |decision| {
            let result = if matches!(decision, Decision::Approve) {
                allow
            } else {
                json!({"outcome":{"outcome":"cancelled"}})
            };
            peer.respond(id, result)
        }),
    }));
}

pub(super) fn review_form(emit: &Emit, peer: &Peer, id: Value, params: Value) {
    use crate::agent::requests::{form, form_result, Detail, Request};
    let Some(questions) = form(&params) else {
        let _ = peer.respond(id, json!({"action":"decline"}));
        return;
    };
    let peer = peer.clone();
    emit(Event::Request(Request {
        rpc_id: id.clone(),
        turn: params["sessionId"].as_str().unwrap_or_default().into(),
        detail: Detail::Form { questions },
        timeout_ms: None,
        reply: Box::new(move |d| peer.respond(id, form_result(&params, d))),
    }))
}

fn handle_incoming_request(
    peer: &Peer,
    id: Value,
    method: &str,
    params: &Value,
    cwd: &Path,
    config: &AcpConfig,
) {
    match method {
        "session/request_permission" => {
            let response = choose_permission_response(params, config.allow_always_on_permission);
            let _ = peer.respond(id, response);
        }
        "fs/read_text_file" if config.allow_fs_read => {
            match read_sandboxed_text_file(cwd, params) {
                Ok(content) => {
                    let _ = peer.respond(id, json!({ "content": content }));
                }
                Err((code, msg)) => {
                    let _ = peer.fail(id, code, &msg);
                }
            }
        }
        "fs/write_text_file" if config.allow_fs_write => {
            match write_sandboxed_text_file(cwd, params) {
                Ok(()) => {
                    let _ = peer.respond(id, json!({}));
                }
                Err((code, msg)) => {
                    let _ = peer.fail(id, code, &msg);
                }
            }
        }
        _ => {
            let _ = peer.fail(
                id,
                -32601,
                &format!("Unsupported ACP client method: {method}"),
            );
        }
    }
}

pub(crate) fn choose_permission_response(params: &Value, allow_always: bool) -> Value {
    let options = params["options"].as_array();
    let pick = |kind: &str| -> Option<String> {
        options?
            .iter()
            .find(|opt| opt["kind"].as_str() == Some(kind))
            .and_then(|opt| opt["optionId"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let chosen = pick("allow_once")
        .or_else(|| allow_always.then(|| pick("allow_always")).flatten())
        .or_else(|| {
            if !allow_always {
                return None;
            }
            options?
                .iter()
                .find(|opt| opt["kind"].as_str().is_some_and(|k| k.starts_with("allow")))
                .and_then(|opt| opt["optionId"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        });
    match chosen {
        Some(option_id) => json!({
            "outcome": {
                "outcome": "selected",
                "optionId": option_id,
            }
        }),
        None => json!({ "outcome": { "outcome": "cancelled" } }),
    }
}

fn handle_session_update(
    params: &Value,
    shared: &Arc<Mutex<SharedState>>,
    suppress_updates: &AtomicBool,
    config: &AcpConfig,
    emit: Option<&Emit>,
) {
    let update = &params["update"];
    let Some(kind) = update["sessionUpdate"].as_str() else {
        return;
    };

    if config.ignore_subtask_updates && update["_meta"]["kiro"]["agentSubtaskId"].is_string() {
        return;
    }

    let mut events = Vec::new();
    {
        let mut guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
        match kind {
            "config_option_update" => {
                guard.session.config_options = parse_config_options(&update["configOptions"]);
                let (modes, current_mode) =
                    parse_modes_field(&Value::Null, &guard.session.config_options);
                if !modes.is_empty() {
                    guard.session.modes = modes;
                }
                if current_mode.is_some() {
                    guard.session.current_mode_id = current_mode;
                }
                let (models, current_model) =
                    parse_models_field(&Value::Null, &guard.session.config_options);
                if !models.is_empty() {
                    guard.session.models = models;
                }
                if current_model.is_some() {
                    guard.session.current_model_id = current_model;
                }
                return;
            }
            "current_mode_update" => {
                if let Some(mode_id) = update["currentModeId"].as_str() {
                    guard.session.current_mode_id = Some(mode_id.to_owned());
                }
                return;
            }
            "usage_update" => {
                if suppress_updates.load(Ordering::Acquire) {
                    return;
                }
                let usage = parse_token_usage(update.get("usage").unwrap_or(update));
                if usage.is_some() {
                    guard.turn_usage = usage;
                }
                drop(guard);
                if let Some(emit) = emit {
                    if let Some(used) = update["used"].as_u64() {
                        emit(Event::Context {
                            used,
                            capacity: update["size"].as_u64(),
                        });
                    }
                    if let Some(usage) = usage {
                        emit(Event::Tokens { usage });
                    }
                }
                return;
            }
            _ => {}
        }

        if suppress_updates.load(Ordering::Acquire) {
            return;
        }

        match kind {
            "agent_thought_chunk" => {
                if let Some(delta) =
                    extract_content_text(&update["content"]).filter(|s| !s.is_empty())
                {
                    let message_id = update["messageId"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("acp-thinking-{}", guard.turn_seq));
                    events.push(Event::Thinking { message_id, delta });
                }
            }
            "agent_message_chunk" => {
                if let Some(text) = extract_content_text(&update["content"]) {
                    if !text.is_empty() {
                        let message_id = guard.next_message_id(update["messageId"].as_str());
                        events.push(Event::Text {
                            message_id,
                            delta: text,
                        });
                    }
                }
            }
            "agent_message" => {
                if let Some(arr) = update["content"].as_array() {
                    let combined: String = arr
                        .iter()
                        .filter_map(extract_content_text)
                        .collect::<Vec<_>>()
                        .join("\n");
                    if !combined.is_empty() {
                        let message_id = guard.next_message_id(update["messageId"].as_str());
                        events.push(Event::Text {
                            message_id,
                            delta: combined,
                        });
                    }
                }
            }
            "tool_call" | "tool_call_update" => {
                if let Some(ev) = merge_tool_update(&mut guard, update, kind == "tool_call") {
                    guard.tool_since_text = true;
                    events.push(ev);
                }
            }
            "plan" | "plan_update" => {
                if let Some(ev) = format_plan_event(&guard, update, kind) {
                    guard.tool_since_text = true;
                    events.push(ev);
                }
            }
            _ => {}
        }
    }

    if let Some(emit) = emit {
        for ev in events {
            emit(ev);
        }
    }
}

fn merge_tool_update(guard: &mut SharedState, update: &Value, is_initial: bool) -> Option<Event> {
    let tool_id = update["toolCallId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let prev = guard.tools.get(&tool_id).cloned();

    let name = update["name"]
        .as_str()
        .or_else(|| update["title"].as_str())
        .or_else(|| update["kind"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| prev.as_ref().map(|p| p.name.clone()))
        .unwrap_or_else(|| "tool".into());

    let input = if let Some(raw_in) = update.get("rawInput").filter(|v| !v.is_null()) {
        raw_in.clone()
    } else if let Some(locs) = update.get("locations").filter(|v| v.is_array()) {
        json!({ "locations": locs })
    } else if let Some(prev) = &prev {
        prev.input.clone()
    } else {
        json!({})
    };

    let state = match update["status"].as_str() {
        Some("completed") => ToolState::Done,
        Some("failed" | "cancelled" | "error") => ToolState::Error,
        Some("pending" | "in_progress" | "inProgress" | "requires_action") => ToolState::Started,
        _ if is_initial => ToolState::Started,
        _ => prev.as_ref().map_or(ToolState::Started, |p| p.state),
    };

    let output =
        extract_tool_output(update).or_else(|| prev.as_ref().and_then(|p| p.output.clone()));

    guard.tools.insert(
        tool_id.clone(),
        ToolSnapshot {
            name: name.clone(),
            input: input.clone(),
            state,
            output: output.clone(),
        },
    );

    Some(Event::Tool {
        tool_use_id: tool_id,
        name,
        input,
        state,
        output,
    })
}

fn format_plan_event(guard: &SharedState, update: &Value, kind: &str) -> Option<Event> {
    if kind == "plan" {
        let entries = update["entries"].as_array()?;
        let mut lines = Vec::with_capacity(entries.len());
        let mut all_done = !entries.is_empty();
        for entry in entries {
            let content = entry["content"].as_str().unwrap_or("").trim();
            let status = entry["status"].as_str().unwrap_or("pending");
            let marker = match status {
                "completed" => "[x]",
                "in_progress" | "inProgress" => {
                    all_done = false;
                    "[-]"
                }
                _ => {
                    all_done = false;
                    "[ ]"
                }
            };
            if !content.is_empty() {
                lines.push(format!("- {marker} {content}"));
            }
        }
        return Some(Event::Tool {
            tool_use_id: format!("acp:{}:plan", guard.turn_seq),
            name: "plan".into(),
            input: json!({ "entries": entries }),
            state: if all_done {
                ToolState::Done
            } else {
                ToolState::Started
            },
            output: Some(lines.join("\n")),
        });
    }

    let plan = &update["plan"];
    let plan_id = plan["planId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("plan");
    let plan_type = plan["type"].as_str().unwrap_or("items");
    let (state, output) = match plan_type {
        "items" => {
            let entries = plan["entries"].as_array()?;
            let mut lines = Vec::with_capacity(entries.len());
            let mut all_done = !entries.is_empty();
            for entry in entries {
                let content = entry["content"].as_str().unwrap_or("").trim();
                let status = entry["status"].as_str().unwrap_or("pending");
                let marker = match status {
                    "completed" => "[x]",
                    "in_progress" | "inProgress" => {
                        all_done = false;
                        "[-]"
                    }
                    _ => {
                        all_done = false;
                        "[ ]"
                    }
                };
                if !content.is_empty() {
                    lines.push(format!("- {marker} {content}"));
                }
            }
            (
                if all_done {
                    ToolState::Done
                } else {
                    ToolState::Started
                },
                Some(lines.join("\n")),
            )
        }
        "markdown" => (ToolState::Done, plan["content"].as_str().map(str::to_owned)),
        "file" => (
            ToolState::Done,
            plan["uri"].as_str().map(|u| format!("Plan file: {u}")),
        ),
        _ => (ToolState::Done, None),
    };
    Some(Event::Tool {
        tool_use_id: format!("acp:{}:plan:{plan_id}", guard.turn_seq),
        name: "plan".into(),
        input: plan.clone(),
        state,
        output,
    })
}

fn extract_content_text(block: &Value) -> Option<String> {
    match block["type"].as_str() {
        Some("text") => block["text"].as_str().map(str::to_owned),
        Some("resource_link") => block["uri"]
            .as_str()
            .or_else(|| block["name"].as_str())
            .map(str::to_owned),
        Some("resource") => block["resource"]["text"]
            .as_str()
            .or_else(|| block["resource"]["uri"].as_str())
            .map(str::to_owned),
        _ => None,
    }
}

fn extract_tool_output(update: &Value) -> Option<String> {
    let diffs: Vec<_> = update["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["type"] == "diff")
        .filter_map(super::acp_diff_text)
        .collect();
    if !diffs.is_empty() {
        return Some(diffs.join("\n"));
    }
    if let Some(raw) = update.get("rawOutput").filter(|v| !v.is_null()) {
        if let Some(s) = raw.as_str() {
            return Some(s.to_owned());
        }
        if let Some(s) = raw.get("output").and_then(Value::as_str) {
            return Some(super::tool_output_tail(s).to_owned());
        }
        if let Some(s) = raw.get("stdout").and_then(Value::as_str) {
            return Some(super::tool_output_tail(s).to_owned());
        }
        if let Some(s) = raw.get("content").and_then(Value::as_str) {
            return Some(s.to_owned());
        }
        return Some(raw.to_string());
    }
    let items = update["content"].as_array()?;
    let mut parts = Vec::new();
    for item in items {
        match item["type"].as_str() {
            Some("content") => {
                if let Some(text) = extract_content_text(&item["content"]) {
                    if !text.is_empty() {
                        parts.push(text);
                    }
                }
            }
            Some("terminal") => {
                if let Some(tid) = item["terminalId"].as_str() {
                    parts.push(format!("terminal:{tid}"));
                }
            }
            _ => {}
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

fn parse_prompt_response(resp: &Value, fallback_usage: Option<TokenUsage>) -> TurnOutcome {
    let usage = parse_token_usage(&resp["usage"])
        .or_else(|| parse_token_usage(resp))
        .or(fallback_usage);
    let stop = resp["stopReason"].as_str().unwrap_or("end_turn");
    let error = match stop {
        "error" | "refusal" => Some(
            resp["error"]["message"]
                .as_str()
                .or_else(|| resp["message"].as_str())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("ACP turn ended with {stop}.")),
        ),
        _ => None,
    };
    TurnOutcome {
        usage,
        error,
        cancelled: stop == "cancelled",
    }
}

fn parse_token_usage(val: &Value) -> Option<TokenUsage> {
    if !val.is_object() {
        return None;
    }
    let num = |keys: &[&str]| -> Option<u64> { keys.iter().find_map(|k| val[*k].as_u64()) };
    let input = num(&["inputTokens", "input_tokens", "promptTokens"]);
    let output = num(&["outputTokens", "output_tokens", "completionTokens"]);
    let cache_read = num(&["cacheReadTokens", "cachedReadTokens", "cache_read_tokens"]);
    let cache_write = num(&[
        "cacheWriteTokens",
        "cachedWriteTokens",
        "cache_write_tokens",
    ]);
    let cost_usd = val["costUsd"]
        .as_f64()
        .or_else(|| val["totalCostUsd"].as_f64())
        .or_else(|| {
            (val["cost"]["currency"].as_str() == Some("USD"))
                .then(|| val["cost"]["amount"].as_f64())
                .flatten()
        });

    if input.is_none()
        && output.is_none()
        && cache_read.is_none()
        && cache_write.is_none()
        && cost_usd.is_none()
    {
        return None;
    }
    Some(TokenUsage {
        reasoning_tokens: None,
        input_tokens: input.unwrap_or(0),
        output_tokens: output.unwrap_or(0),
        cache_read_tokens: cache_read.unwrap_or(0),
        cache_write_tokens: cache_write.unwrap_or(0),
        cost_usd,
    })
}

pub(crate) fn read_sandboxed_text_file(
    cwd: &Path,
    params: &Value,
) -> Result<String, (i64, String)> {
    let raw_path = params["path"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| (-32602, "Missing file path.".to_owned()))?;
    let path = resolve_within_cwd(cwd, Path::new(raw_path), false)?;
    let meta = fs::metadata(&path).map_err(|e| (-32001, format!("Cannot stat file: {e}")))?;
    if meta.len() > MAX_FS_READ_BYTES {
        return Err((-32001, "File exceeds 4 MiB read limit.".into()));
    }
    let bytes = fs::read(&path).map_err(|e| (-32001, format!("Cannot read file: {e}")))?;
    if bytes.contains(&0) {
        return Err((-32001, "Binary files cannot be read as text.".into()));
    }
    let text =
        String::from_utf8(bytes).map_err(|_| (-32001, "File is not valid UTF-8 text.".into()))?;
    let start_line = params["line"]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(1)
        .saturating_sub(1);
    let limit = params["limit"]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok());

    if start_line == 0 && limit.is_none() {
        return Ok(text);
    }
    let iter = text.split_inclusive('\n').skip(start_line);
    let sliced: String = match limit {
        Some(n) => iter.take(n).collect(),
        None => iter.collect(),
    };
    Ok(sliced)
}

pub(crate) fn write_sandboxed_text_file(cwd: &Path, params: &Value) -> Result<(), (i64, String)> {
    let raw_path = params["path"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| (-32602, "Missing file path.".to_owned()))?;
    let content = params["content"]
        .as_str()
        .ok_or_else(|| (-32602, "Missing text content.".to_owned()))?;
    if content.len() > MAX_FS_WRITE_BYTES {
        return Err((-32001, "Write exceeds 8 MiB limit.".into()));
    }
    let path = resolve_within_cwd(cwd, Path::new(raw_path), true)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| (-32001, format!("Cannot create parent directory: {e}")))?;
    }
    fs::write(&path, content.as_bytes()).map_err(|e| (-32001, format!("Cannot write file: {e}")))
}

fn resolve_within_cwd(
    cwd: &Path,
    target: &Path,
    allow_missing_leaf: bool,
) -> Result<PathBuf, (i64, String)> {
    let root = fs::canonicalize(cwd)
        .map_err(|e| (-32001, format!("Cannot resolve workspace root: {e}")))?;
    let joined = if target.is_absolute() {
        target.to_path_buf()
    } else {
        root.join(target)
    };
    if !allow_missing_leaf {
        let canon =
            fs::canonicalize(&joined).map_err(|e| (-32001, format!("Cannot resolve path: {e}")))?;
        if !canon.starts_with(&root) {
            return Err((-32001, "Path escapes workspace directory.".into()));
        }
        return Ok(canon);
    }

    // Walk up until an existing ancestor can be canonicalized so symlinks/.. cannot escape `cwd`.
    let mut missing_tail = Vec::new();
    let mut cursor = joined.as_path();
    loop {
        if cursor.exists() {
            let canon_anc = fs::canonicalize(cursor)
                .map_err(|e| (-32001, format!("Cannot resolve path: {e}")))?;
            if !canon_anc.starts_with(&root) {
                return Err((-32001, "Path escapes workspace directory.".into()));
            }
            let mut full = canon_anc;
            for part in missing_tail.into_iter().rev() {
                match part {
                    Component::Normal(seg) => full.push(seg),
                    _ => return Err((-32001, "Invalid path segment.".into())),
                }
            }
            return Ok(full);
        }
        let Some(comp) = cursor.components().next_back() else {
            return Err((-32001, "Path has no existing ancestor.".into()));
        };
        missing_tail.push(comp);
        cursor = cursor
            .parent()
            .ok_or_else(|| (-32001, "Path has no existing ancestor.".to_owned()))?;
    }
}

fn is_method_not_found(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("method not found") || lower.contains("-32601")
}

fn looks_like_auth_required(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("auth")
        || lower.contains("unauthorized")
        || lower.contains("login")
        || lower.contains("credential")
        || lower.contains("-32000")
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = chunk.get(1).copied().unwrap_or(0) as usize;
        let b2 = chunk.get(2).copied().unwrap_or(0) as usize;
        out.push(TABLE[b0 >> 2] as char);
        out.push(TABLE[((b0 & 0x03) << 4) | (b1 >> 4)] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((b1 & 0x0f) << 2) | (b2 >> 6)] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[b2 & 0x3f] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
pub(super) fn assert_thinking_chunk(config: &AcpConfig) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let captured = events.clone();
    let emit: Emit = Arc::new(move |event| captured.lock().unwrap().push(event));
    handle_session_update(
        &json!({"update": {
            "sessionUpdate": "agent_thought_chunk",
            "messageId": "m1",
            "content": { "type": "text", "text": "checking" }
        }}),
        &Arc::new(Mutex::new(SharedState::new())),
        &AtomicBool::new(false),
        config,
        Some(&emit),
    );
    let events = events.lock().unwrap();
    assert!(
        matches!(events.as_slice(), [Event::Thinking { message_id, delta }] if message_id == "m1" && delta == "checking")
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    #[test]
    fn discovery_never_starts_browser_auth() {
        const FIXTURE: &str = r#"
          const fs = require('node:fs');
          require('node:readline').createInterface({input: process.stdin}).on('line', line => {
            const {id,method}=JSON.parse(line);
            fs.appendFileSync(process.env.TRACE, method+'\n');
            const result = {authMethods:[{id:'browser',type:'agent'}]};
            const error = {code:-32000,message:'Authentication required'};
            console.log(JSON.stringify({jsonrpc:'2.0',id,...(method==='initialize'?{result}:{error})}));
          });
        "#;
        let temp = tempfile::tempdir().unwrap();
        let trace = temp.path().join("methods");
        let probe = Probe {
            cli: "node".into(),
            env: vec![("TRACE".into(), trace.display().to_string())],
        };
        let config = AcpConfig::new(&["-e", FIXTURE]);
        for _ in 0..3 {
            assert!(probe_models(&probe, &config).is_err());
        }
        assert_eq!(
            fs::read_to_string(trace).unwrap(),
            "initialize\nsession/new\n".repeat(3)
        );
    }

    #[test]
    fn base64_encodes_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn parses_initialize_v1_and_v2_capabilities() {
        let v1 = json!({
            "protocolVersion": 1,
            "agentCapabilities": {
                "loadSession": true,
                "mcpCapabilities": { "http": true },
                "promptCapabilities": { "image": false }
            },
            "authMethods": [
                { "id": "term", "type": "terminal", "name": "Terminal" },
                { "id": "agent-auth", "type": "agent", "name": "Agent" }
            ]
        });
        let info = parse_initialize_response(&v1);
        assert!(!info.is_v2);
        assert!(info.load_session);
        assert!(!info.resume_session);
        assert!(info.http_mcp);
        assert!(!info.supports_images);

        let v2 = json!({
            "protocolVersion": 2,
            "capabilities": {
                "loadSession": false,
                "sessionCapabilities": { "resume": {} },
                "mcpCapabilities": { "http": true }
            },
            "info": { "name": "grok", "version": "1.0.0" },
            "authMethods": [{ "methodId": "grok-login", "name": "Log in" }]
        });
        let info2 = parse_initialize_response(&v2);
        assert!(info2.is_v2);
        assert!(!info2.load_session);
        assert!(info2.resume_session);
        assert!(info2.http_mcp);
    }

    #[test]
    fn parses_session_models_and_effort_metadata() {
        let resp = json!({
            "sessionId": "sess-123",
            "configOptions": [
                {
                    "id": "model",
                    "category": "model",
                    "type": "select",
                    "currentValue": "grok-4",
                    "options": [
                        { "value": "grok-4", "name": "Grok 4", "description": "Flagship" },
                        { "value": "grok-mini", "name": "Grok Mini" }
                    ]
                },
                {
                    "id": "reasoningEffort",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": "medium",
                    "options": [
                        { "value": "low", "name": "Low" },
                        { "value": "medium", "name": "Medium" },
                        { "value": "high", "name": "High" }
                    ]
                }
            ],
            "models": {
                "currentModelId": "grok-4",
                "availableModels": [
                    {
                        "modelId": "grok-4",
                        "name": "Grok 4",
                        "_meta": {
                            "reasoningEfforts": [
                                { "value": "low", "label": "Low" },
                                { "value": "high", "label": "High" }
                            ]
                        }
                    },
                    {
                        "modelId": "grok-mini",
                        "name": "Grok Mini",
                        "_meta": { "supportsReasoningEffort": false }
                    }
                ]
            }
        });
        let state = parse_session_response(&resp, None, true, true);
        assert_eq!(state.session_id, "sess-123");
        let models = models_from_session(&state);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "grok-4");
        assert!(models[0].supports_effort);
        assert_eq!(models[0].effort_levels, vec!["low", "high"]);
        assert!(!models[1].supports_effort);
        assert!(models[1].effort_levels.is_empty());
    }

    #[test]
    fn mcp_servers_and_instruction_prefix() {
        let endpoint = McpEndpoint {
            name: "t3-code",
            url: "http://127.0.0.1:4321/mcp".into(),
            token: "secret-tok".into(),
        };
        assert!(build_mcp_servers(Some(&endpoint), false).is_empty());
        let servers = build_mcp_servers(Some(&endpoint), true);
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["type"], "http");
        assert_eq!(servers[0]["name"], "t3-code");
        assert_eq!(servers[0]["headers"][0]["name"], "Authorization");
        assert_eq!(servers[0]["headers"][0]["value"], "Bearer secret-tok");

        let prefixed = prefix_instructions("Fix bug", "Use tools carefully.");
        assert!(prefixed
            .contains("<t3_code_instructions>\nUse tools carefully.\n</t3_code_instructions>"));
        assert!(prefixed.ends_with("<user_request>\nFix bug\n</user_request>"));
        assert_eq!(
            prefix_instructions("/compact", "Use tools carefully."),
            "/compact"
        );
    }

    #[test]
    fn permission_auto_allow_prefers_once_and_respects_always_flag() {
        let params = json!({
            "options": [
                { "optionId": "always", "kind": "allow_always", "name": "Always" },
                { "optionId": "once", "kind": "allow_once", "name": "Once" },
                { "optionId": "deny", "kind": "reject_once", "name": "Deny" }
            ]
        });
        assert_eq!(
            choose_permission_response(&params, true),
            json!({ "outcome": { "outcome": "selected", "optionId": "once" } })
        );

        let always_only = json!({
            "options": [{ "optionId": "always", "kind": "allow_always", "name": "Always" }]
        });
        assert_eq!(
            choose_permission_response(&always_only, false),
            json!({ "outcome": { "outcome": "cancelled" } })
        );
        assert_eq!(
            choose_permission_response(&always_only, true),
            json!({ "outcome": { "outcome": "selected", "optionId": "always" } })
        );
    }

    #[test]
    fn streams_billing_and_context_separately() {
        let config = AcpConfig::new(&["acp"]);
        let state = Arc::new(Mutex::new(SharedState::new()));
        let suppressed = AtomicBool::new(false);
        let logged = Arc::new(Mutex::new(Vec::new()));
        let capture = Arc::clone(&logged);
        let emit: Emit = Arc::new(move |event| capture.lock().unwrap().push(event));
        for update in [
            json!({"sessionUpdate":"usage_update", "used":999, "size":1000}),
            json!({"sessionUpdate":"usage_update", "usage":{"inputTokens":12,"outputTokens":5}}),
        ] {
            handle_session_update(
                &json!({"update":update}),
                &state,
                &suppressed,
                &config,
                Some(&emit),
            );
        }
        let events = logged.lock().unwrap();
        assert_eq!(events.len(), 2);
        assert!(matches!(
            &events[0],
            Event::Context {
                used: 999,
                capacity: Some(1000)
            }
        ));
        assert!(matches!(&events[1], Event::Tokens { usage }
            if usage.input_tokens == 12 && usage.output_tokens == 5));
    }

    #[test]
    fn session_update_maps_text_tools_and_plan() {
        let shared = Arc::new(Mutex::new(SharedState::new()));
        let suppress = Arc::new(AtomicBool::new(false));
        let config = AcpConfig::new(&["acp"]);
        let collected: Arc<StdMutex<Vec<Value>>> = Arc::new(StdMutex::new(Vec::new()));
        let out = collected.clone();
        let emit: Emit = Arc::new(move |ev| {
            out.lock().unwrap().push(serde_json::to_value(ev).unwrap());
        });

        handle_session_update(
            &json!({
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "Hello " }
                }
            }),
            &shared,
            &suppress,
            &config,
            Some(&emit),
        );
        handle_session_update(
            &json!({
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "tc-1",
                    "title": "Read file",
                    "status": "in_progress",
                    "rawInput": { "path": "Cargo.toml" }
                }
            }),
            &shared,
            &suppress,
            &config,
            Some(&emit),
        );
        handle_session_update(
            &json!({
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "tc-1",
                    "status": "completed",
                    "content": [
                        { "type": "diff", "path": "Cargo.toml", "oldText": "name = \"old\"", "newText": "name = \"xim3k\"" }
                    ]
                }
            }),
            &shared,
            &suppress,
            &config,
            Some(&emit),
        );
        handle_session_update(
            &json!({
                "update": {
                    "sessionUpdate": "plan",
                    "entries": [
                        { "content": "Inspect code", "status": "completed" },
                        { "content": "Write tests", "status": "in_progress" }
                    ]
                }
            }),
            &shared,
            &suppress,
            &config,
            Some(&emit),
        );

        let events = collected.lock().unwrap();
        assert_eq!(events.len(), 4);
        assert_eq!(events[0]["kind"], "text");
        assert_eq!(events[0]["delta"], "Hello ");
        assert_eq!(events[1]["kind"], "tool");
        assert_eq!(events[1]["state"], "started");
        assert_eq!(events[1]["name"], "Read file");
        assert_eq!(events[2]["kind"], "tool");
        assert_eq!(events[2]["state"], "done");
        assert_eq!(
            events[2]["output"],
            "diff Cargo.toml\n-name = \"old\"\n+name = \"xim3k\""
        );
        assert_eq!(events[3]["kind"], "tool");
        assert_eq!(events[3]["name"], "plan");
        assert_eq!(events[3]["state"], "started");
        assert_eq!(events[3]["output"], "- [x] Inspect code\n- [-] Write tests");
    }

    #[test]
    fn fs_read_and_write_stay_within_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let write_ok = write_sandboxed_text_file(
            dir.path(),
            &json!({ "path": "sub/hello.txt", "content": "a\nb\nc\n" }),
        );
        assert!(write_ok.is_ok());
        let read_slice = read_sandboxed_text_file(
            dir.path(),
            &json!({ "path": "sub/hello.txt", "line": 2, "limit": 1 }),
        )
        .unwrap();
        assert_eq!(read_slice, "b\n");

        let escape_read =
            read_sandboxed_text_file(dir.path(), &json!({ "path": "../outside.txt" }));
        assert!(escape_read.is_err());
        let escape_write = write_sandboxed_text_file(
            dir.path(),
            &json!({ "path": "../outside.txt", "content": "nope" }),
        );
        assert!(escape_write.is_err());
    }
}
