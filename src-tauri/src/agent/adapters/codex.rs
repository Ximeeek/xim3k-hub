//! ChatGPT (Codex) driver over `codex app-server` JSON-RPC 2.0.
use crate::agent::requests::Policy;
use crate::{
    agent::{
        adapter::{
            Adapter, CompactReply, Driver, Emit, Event, Launch, Probe, TokenUsage, ToolState, Turn,
        },
        jsonrpc::{Incoming, Peer, Rpc},
        Effort, Mode, ModelInfo, Status,
    },
    usage::{Limits, UsageWindow, WindowKind},
};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, PoisonError,
    },
    time::{Duration, Instant},
};

const INIT_TIMEOUT: Duration = Duration::from_secs(30);
const START_TIMEOUT: Duration = Duration::from_secs(30);
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);
const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(10);
const MCP_TOKEN_ENV: &str = "XIM3K_MCP_TOKEN";
const MAX_MODEL_DESC_CHARS: usize = 300;
const WEEK_WINDOW_MIN_MINS: f64 = 7.0 * 24.0 * 60.0;
const MONTH_WINDOW_MIN_MINS: f64 = 30.0 * 24.0 * 60.0;

pub const DRIVER: Driver = Driver {
    kind: "codex",
    label: "ChatGPT",
    binaries: &["codex"],
    home_env: Some("CODEX_HOME"),
    login_args: &["login"],
    open,
    models,
    usage,
};

struct CodexAdapter {
    policy: Policy,
    rpc: Rpc,
    state: Arc<Mutex<SessionState>>,
    emit: Emit,
    closing: Arc<AtomicBool>,
}

impl Adapter for CodexAdapter {
    fn send(&mut self, turn: &Turn) -> Result<(), String> {
        let params = {
            let mut state = lock(&self.state);
            state.begin_turn();
            turn_start_params(
                &state.thread_id,
                &state.cwd,
                state.default_model.as_deref(),
                turn,
                self.policy,
            )
        };
        let chosen_model = turn.model.map(str::trim).filter(|m| !m.is_empty());
        let response = match self.rpc.call("turn/start", params, START_TIMEOUT) {
            Ok(resp) => resp,
            Err(err) => {
                lock(&self.state).cancel_pending_turn();
                return Err(err);
            }
        };
        let turn_id = response["turn"]["id"].as_str().map(str::to_owned);
        let running = {
            let mut state = lock(&self.state);
            if let Some(model) = chosen_model {
                state.default_model = Some(model.to_owned());
            }
            if let Some(id) = turn_id {
                if state.active && state.turn_id.is_none() {
                    state.turn_id = Some(id);
                }
            }
            state.take_running_event()
        };
        drain_early(&self.state, &self.emit);
        if let Some(ev) = running {
            (self.emit)(ev);
        }
        Ok(())
    }

    fn compact(&mut self, reply: CompactReply) -> Result<(), String> {
        let thread_id = {
            let mut state = lock(&self.state);
            if state.active || state.thread_id.is_empty() {
                return Err("Wait for a live Codex thread to become idle.".into());
            }
            state.begin_turn();
            state.compaction = Some((reply, false));
            state.thread_id.clone()
        };
        if let Err(error) = self.rpc.call(
            "thread/compact/start",
            json!({"threadId":thread_id}),
            START_TIMEOUT,
        ) {
            let mut state = lock(&self.state);
            if state.compaction.is_some() && state.turn_id.is_none() {
                state.compaction = None;
                state.cancel_pending_turn();
                return Err(error);
            }
        }
        Ok(())
    }

    fn steer(&mut self, prompt: &str) -> Result<(), String> {
        let (thread, turn) = {
            let state = lock(&self.state);
            if !state.active || state.interrupted || state.compaction.is_some() {
                return Err("Turn no longer available.".into());
            }
            (
                state.thread_id.clone(),
                state.turn_id.clone().ok_or("Wait for Codex to start.")?,
            )
        };
        let rx = self
            .rpc
            .request(
                "turn/steer",
                json!({
                    "threadId":thread,"expectedTurnId":turn,
                    "input":[{"type":"text","text":prompt,"text_elements":[]}]
                }),
            )
            .map_err(|_| "Delivery unconfirmed. Check the thread before sending again.")?;
        match rx.recv_timeout(Duration::from_secs(8)) {
            Ok(Ok(reply)) if reply["turnId"] == turn => Ok(()),
            Ok(Err(_)) => Err("Codex rejected the steer. The draft was kept.".into()),
            _ => Err("Delivery unconfirmed. Check the thread before sending again.".into()),
        }
    }

    fn interrupt(&mut self) -> Result<(), String> {
        let (thread_id, turn_id) = {
            let mut state = lock(&self.state);
            if !state.active || state.interrupted {
                return Ok(());
            }
            if state.turn_id.is_none() {
                return Err("No active Codex turn ID.".into());
            }
            state.interrupted = true;
            (state.thread_id.clone(), state.turn_id.clone())
        };
        if let Some(turn_id) = turn_id {
            if let Err(err) = self.rpc.call(
                "turn/interrupt",
                json!({ "threadId": thread_id, "turnId": turn_id }),
                INTERRUPT_TIMEOUT,
            ) {
                if lock(&self.state).active {
                    return Err(err);
                }
            }
        }
        Ok(())
    }
}

impl Drop for CodexAdapter {
    fn drop(&mut self) {
        self.closing.store(true, Ordering::Release);
    }
}

fn open(launch: Launch) -> Result<Box<dyn Adapter>, String> {
    let mut env = launch.env.clone();
    if let Some(mcp) = &launch.mcp {
        env.retain(|(k, _)| k != MCP_TOKEN_ENV);
        env.push((MCP_TOKEN_ENV.into(), mcp.token.clone()));
    }

    let state = Arc::new(Mutex::new(SessionState::new(
        launch.cwd.to_string_lossy().into_owned(),
    )));
    let closing = Arc::new(AtomicBool::new(false));

    let rpc = {
        let state = Arc::clone(&state);
        let emit = Arc::clone(&launch.emit);
        let closing = Arc::clone(&closing);
        Rpc::spawn(
            &launch.cli,
            &["app-server"],
            Some(&launch.cwd),
            &env,
            move |incoming, peer| match incoming {
                Incoming::Notification { method, params } => {
                    if method == "serverRequest/resolved"
                        && params["threadId"] == lock(&state).thread_id
                    {
                        lock(&state)
                            .early
                            .retain(|(id, ..)| *id != params["requestId"]);
                        emit(Event::Resolved(params["requestId"].clone()));
                    }
                    let events = lock(&state).handle_notification(&method, &params);
                    if method == "turn/started" {
                        drain_early(&state, &emit);
                    }
                    for ev in events {
                        emit(ev);
                    }
                }
                Incoming::Request { id, method, params } => {
                    if method == "item/tool/requestUserInput" {
                        let mut st = lock(&state);
                        if st.active
                            && !st.interrupted
                            && st.turn_id.is_none()
                            && params["threadId"] == st.thread_id
                            && params["turnId"].is_string()
                            && st.early.len() < 8
                        {
                            st.early.push((id, method, params, peer.clone()));
                            return;
                        }
                    }
                    if let Some(request) = interactive_request(&state, &id, &method, &params, peer)
                    {
                        emit(Event::Request(request));
                    } else {
                        handle_server_request(id, &method, &params, peer);
                    }
                }
                Incoming::Closed { stderr } => {
                    if closing.load(Ordering::Acquire) {
                        return;
                    }
                    let events = lock(&state).handle_closed(&stderr);
                    for ev in events {
                        emit(ev);
                    }
                }
            },
        )?
    };

    handshake(&rpc, INIT_TIMEOUT)?;

    let (method, params) = thread_open_request(&launch);
    let resp = match rpc.call(method, params.clone(), INIT_TIMEOUT) {
        Ok(resp) => resp,
        Err(err)
            if method == "thread/resume"
                && (err.contains("is archived") || err.contains("codex unarchive")) =>
        {
            if let Some(tid) = launch.resume.as_deref() {
                rpc.call("thread/unarchive", json!({ "threadId": tid }), INIT_TIMEOUT)?;
            }
            rpc.call(method, params, INIT_TIMEOUT)?
        }
        Err(err) => return Err(err),
    };
    let thread_id = resp["thread"]["id"]
        .as_str()
        .or(launch.resume.as_deref())
        .ok_or("Codex did not return a thread id.")?
        .to_owned();
    let model = resp["model"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    {
        let mut st = lock(&state);
        st.thread_id = thread_id.clone();
        st.default_model = model.clone();
    }

    (launch.emit)(Event::Session {
        provider_session_id: thread_id,
        model,
    });

    Ok(Box::new(CodexAdapter {
        policy: launch.policy,
        rpc,
        state,
        emit: launch.emit,
        closing,
    }))
}

fn models(probe: &Probe) -> Result<Vec<ModelInfo>, String> {
    let rpc = Rpc::spawn(
        &probe.cli,
        &["app-server"],
        None,
        &probe.env,
        |msg, peer| {
            if let Incoming::Request { id, method, params } = msg {
                handle_server_request(id, &method, &params, peer);
            }
        },
    )?;
    handshake(&rpc, INIT_TIMEOUT)?;

    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    let mut seen_cursors = HashSet::new();
    for _ in 0..50 {
        let params = match cursor.as_deref() {
            Some(c) => json!({ "cursor": c }),
            None => json!({}),
        };
        let resp = rpc.call("model/list", params, PROBE_TIMEOUT)?;
        let (page, next) = parse_model_list_page(&resp);
        out.extend(page);
        match next {
            Some(c) if !c.is_empty() && seen_cursors.insert(c.clone()) => cursor = Some(c),
            _ => break,
        }
    }
    Ok(out)
}

fn usage(probe: &Probe) -> Result<Limits, String> {
    let rpc = account_rpc(probe)?;
    let auth = rpc.call("account/read", json!({"refreshToken":false}), PROBE_TIMEOUT)?;
    if auth["account"]["type"] != "chatgpt" {
        return Ok(Limits {
            unavailable: Some("No signed-in subscription quota.".into()),
            ..Default::default()
        });
    }
    let resp = rpc.call("account/rateLimits/read", json!({}), PROBE_TIMEOUT)?;
    Ok(parse_rate_limits(&resp))
}

pub(in crate::agent) fn account_email(probe: &Probe) -> Option<String> {
    let rpc = account_rpc(probe).ok()?;
    let response = rpc
        .call(
            "account/read",
            json!({ "refreshToken": false }),
            PROBE_TIMEOUT,
        )
        .ok()?;
    response["account"]["email"].as_str().map(str::to_owned)
}

fn account_rpc(probe: &Probe) -> Result<Rpc, String> {
    let rpc = Rpc::spawn(
        &probe.cli,
        &["app-server"],
        None,
        &probe.env,
        |msg, peer| {
            if let Incoming::Request { id, method, params } = msg {
                handle_server_request(id, &method, &params, peer);
            }
        },
    )?;
    handshake(&rpc, INIT_TIMEOUT)?;
    Ok(rpc)
}

fn handshake(rpc: &Rpc, timeout: Duration) -> Result<(), String> {
    rpc.call("initialize", initialize_params(), timeout)?;
    rpc.peer().notify("initialized", json!({}))
}

fn initialize_params() -> Value {
    json!({
        "clientInfo": {
            "name": "xim3k-hub",
            "title": "xim3k-hub",
            "version": env!("CARGO_PKG_VERSION"),
        },
        "capabilities": {
            "experimentalApi": true,
        },
    })
}

fn thread_open_request(launch: &Launch) -> (&'static str, Value) {
    let mut obj = Map::new();
    obj.insert(
        "approvalsReviewer".into(),
        json!(if launch.policy == Policy::AutoReview {
            "auto_review"
        } else {
            "user"
        }),
    );
    obj.insert(
        "approvalPolicy".into(),
        json!(
            if matches!(launch.policy, Policy::ReadOnly | Policy::Full) {
                "never"
            } else {
                "on-request"
            }
        ),
    );
    obj.insert(
        "sandbox".into(),
        json!(if launch.policy == Policy::ReadOnly {
            "read-only"
        } else if launch.policy == Policy::Full {
            "danger-full-access"
        } else {
            "workspace-write"
        }),
    );
    obj.insert("cwd".into(), json!(launch.cwd.to_string_lossy()));

    if let Some(instructions) = launch.instructions.as_deref() {
        let trimmed = instructions.trim();
        if !trimmed.is_empty() {
            obj.insert("developerInstructions".into(), json!(trimmed));
        }
    }

    if let Some(mcp) = &launch.mcp {
        let mut config = Map::new();
        config.insert(
            format!("mcp_servers.{}", mcp.name),
            json!({
                "url": mcp.url,
                "bearer_token_env_var": MCP_TOKEN_ENV,
            }),
        );
        obj.insert("config".into(), Value::Object(config));
    }

    if let Some(thread_id) = &launch.resume {
        obj.insert("threadId".into(), json!(thread_id));
        ("thread/resume", Value::Object(obj))
    } else {
        ("thread/start", Value::Object(obj))
    }
}

fn effort_str(effort: Effort) -> &'static str {
    match effort {
        Effort::Minimal => "minimal",
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::Xhigh => "xhigh",
        Effort::Max => "max",
    }
}

fn turn_start_params(
    thread_id: &str,
    cwd: &str,
    default_model: Option<&str>,
    turn: &Turn,
    policy: Policy,
) -> Value {
    let mut input = Vec::with_capacity(1 + turn.images.len());
    if !turn.prompt.is_empty() || turn.images.is_empty() {
        input.push(json!({ "type": "text", "text": turn.prompt }));
    }
    for img in turn.images {
        input.push(json!({
            "type": "localImage",
            "path": img.path.to_string_lossy(),
        }));
    }

    let mut obj = Map::new();
    obj.insert("threadId".into(), json!(thread_id));
    obj.insert("input".into(), Value::Array(input));
    obj.insert("cwd".into(), json!(cwd));
    obj.insert(
        "approvalsReviewer".into(),
        json!(if policy == Policy::AutoReview {
            "auto_review"
        } else {
            "user"
        }),
    );
    obj.insert(
        "approvalPolicy".into(),
        json!(if matches!(policy, Policy::ReadOnly | Policy::Full) {
            "never"
        } else {
            "on-request"
        }),
    );
    obj.insert(
        "sandboxPolicy".into(),
        json!({ "type": "workspaceWrite", "networkAccess":policy==Policy::WorkspaceNetwork, "excludeTmpdirEnvVar":true,"excludeSlashTmp":true,"writableRoots":[cwd] }),
    );

    if policy == Policy::ReadOnly {
        obj.insert(
            "sandboxPolicy".into(),
            json!({"type":"readOnly","networkAccess":false}),
        );
    }
    if policy == Policy::Full {
        obj.insert("sandboxPolicy".into(), json!({"type":"dangerFullAccess"}));
    }
    let chosen_model = turn.model.map(str::trim).filter(|m| !m.is_empty());
    let effective_model = chosen_model.or(default_model);
    if let Some(model) = chosen_model {
        obj.insert("model".into(), json!(model));
    }
    let effort = turn.effort.map(effort_str);
    if let Some(effort) = effort {
        obj.insert("effort".into(), json!(effort));
    }

    // Send both modes when model is known so switching back to Chat exits Plan mode cleanly.
    if let Some(model) = effective_model {
        let mut settings = Map::new();
        settings.insert("model".into(), json!(model));
        if let Some(effort) = effort {
            settings.insert("reasoning_effort".into(), json!(effort));
        }
        obj.insert(
            "collaborationMode".into(),
            json!({
                "mode": match turn.mode {
                    Mode::Plan => "plan",
                    Mode::Chat => "default",
                },
                "settings": Value::Object(settings),
            }),
        );
    }

    Value::Object(obj)
}

fn handle_server_request(id: Value, method: &str, _params: &Value, peer: &Peer) {
    let result = match method {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
            peer.respond(id, json!({ "decision": "decline" }))
        }
        "item/permissions/requestApproval" => peer.respond(
            id,
            json!({
                "permissions": {},
                "scope": "turn",
            }),
        ),
        "mcpServer/elicitation/request" => peer.respond(id, json!({"action":"decline"})),
        "item/tool/requestUserInput" => peer.fail(id, -32800, "Input unavailable"),
        _ => peer.fail(id, -32601, "Method not found"),
    };
    let _ = result;
}

#[derive(Clone, Copy, Default)]
struct TokenCounts {
    input: u64,
    cached_input: u64,
    cache_write: u64,
    output: u64,
    reasoning: Option<u64>,
}

impl TokenCounts {
    fn from_breakdown(v: &Value) -> Self {
        Self {
            input: v["inputTokens"].as_u64().unwrap_or(0),
            cached_input: v["cachedInputTokens"].as_u64().unwrap_or(0),
            cache_write: v["cacheWriteInputTokens"].as_u64().unwrap_or(0),
            reasoning: v["reasoningOutputTokens"].as_u64(),
            output: v["outputTokens"].as_u64().unwrap_or(0),
        }
    }

    fn is_zero(self) -> bool {
        self.input == 0 && self.cached_input == 0 && self.cache_write == 0 && self.output == 0
    }

    fn checked_sub(self, prev: Self) -> Option<Self> {
        Some(Self {
            input: self.input.checked_sub(prev.input)?,
            cached_input: self.cached_input.checked_sub(prev.cached_input)?,
            cache_write: self.cache_write.checked_sub(prev.cache_write)?,
            output: self.output.checked_sub(prev.output)?,
            reasoning: self
                .reasoning
                .zip(prev.reasoning)
                .and_then(|(a, b)| a.checked_sub(b)),
        })
    }

    fn add_assign(&mut self, rhs: Self) {
        self.input += rhs.input;
        self.cached_input += rhs.cached_input;
        self.cache_write += rhs.cache_write;
        self.output += rhs.output;
        if let Some(n) = rhs.reasoning {
            self.reasoning = Some(self.reasoning.unwrap_or_default().saturating_add(n))
        }
    }

    fn into_token_usage(self) -> TokenUsage {
        // Codex includes cached and cache-write tokens inside `inputTokens`.
        let cache_read = self.cached_input.min(self.input);
        let cache_write = self.cache_write.min(self.input.saturating_sub(cache_read));
        TokenUsage {
            reasoning_tokens: self.reasoning.map(|n| n.min(self.output)),
            input_tokens: self
                .input
                .saturating_sub(cache_read)
                .saturating_sub(cache_write),
            output_tokens: self.output,
            cache_read_tokens: cache_read,
            cache_write_tokens: cache_write,
            cost_usd: None,
        }
    }
}

struct SessionState {
    thread_id: String,
    cwd: String,
    default_model: Option<String>,
    active: bool,
    early: Vec<(Value, String, Value, Peer)>,
    compaction: Option<(CompactReply, bool)>,
    running_emitted: bool,
    turn_id: Option<String>,
    turn_started: Option<Instant>,
    interrupted: bool,
    last_error: Option<String>,
    streamed_messages: HashSet<String>,
    seen_tools: HashSet<String>,
    commands: HashMap<String, (String, String)>,
    token_baseline: Option<TokenCounts>,
    turn_tokens: HashMap<String, TokenCounts>,
}

impl SessionState {
    fn new(cwd: String) -> Self {
        Self {
            thread_id: String::new(),
            cwd,
            default_model: None,
            active: false,
            early: Vec::new(),
            compaction: None,
            running_emitted: false,
            turn_id: None,
            turn_started: None,
            interrupted: false,
            last_error: None,
            streamed_messages: HashSet::new(),
            seen_tools: HashSet::new(),
            commands: HashMap::new(),
            token_baseline: None,
            turn_tokens: HashMap::new(),
        }
    }

    fn begin_turn(&mut self) {
        self.active = true;
        self.running_emitted = false;
        self.turn_id = None;
        self.turn_started = Some(Instant::now());
        self.interrupted = false;
        self.last_error = None;
        self.streamed_messages.clear();
        self.seen_tools.clear();
        self.commands.clear();
    }

    fn cancel_pending_turn(&mut self) {
        self.active = false;
        for (id, _, _, peer) in self.early.drain(..) {
            let _ = peer.fail(id, -32800, "Turn unavailable");
        }
        self.running_emitted = false;
        self.turn_id = None;
        self.turn_started = None;
        self.interrupted = false;
        self.last_error = None;
    }

    fn finish_turn(&mut self) {
        self.active = false;
        for (id, _, _, peer) in self.early.drain(..) {
            let _ = peer.fail(id, -32800, "Turn ended");
        }
        self.running_emitted = false;
        self.turn_id = None;
        self.turn_started = None;
        self.interrupted = false;
        self.last_error = None;
        self.streamed_messages.clear();
        self.seen_tools.clear();
        self.commands.clear();
    }

    fn take_running_event(&mut self) -> Option<Event> {
        if self.active && !self.running_emitted {
            self.running_emitted = true;
            Some(Event::Status {
                status: Status::Running,
            })
        } else {
            None
        }
    }

    fn ensure_running(&mut self, events: &mut Vec<Event>) {
        if let Some(ev) = self.take_running_event() {
            events.push(ev);
        }
    }

    fn accepts_turn_update(&self, params: &Value) -> bool {
        self.active
            && self.turn_id.as_deref().is_none_or(|id| {
                params["turnId"]
                    .as_str()
                    .is_none_or(|turn_id| turn_id == id)
            })
    }

    fn handle_notification(&mut self, method: &str, params: &Value) -> Vec<Event> {
        let mut events = Vec::new();
        // Ignore notifications from Codex subagent threads sharing this app-server process.
        if let Some(tid) = params["threadId"].as_str() {
            if !self.thread_id.is_empty() && tid != self.thread_id {
                return events;
            }
        }
        match method {
            "turn/started" => {
                if self.active && self.turn_id.is_none() {
                    self.turn_id = params["turn"]["id"].as_str().map(str::to_owned);
                }
                self.ensure_running(&mut events);
            }
            "model/rerouted" => {
                if let Some(model) = params["toModel"].as_str().filter(|s| !s.is_empty()) {
                    self.default_model = Some(model.to_owned());
                    if !self.thread_id.is_empty() {
                        events.push(Event::Session {
                            provider_session_id: self.thread_id.clone(),
                            model: Some(model.to_owned()),
                        });
                    }
                }
            }
            "item/agentMessage/delta" => {
                let item_id = params["itemId"].as_str().unwrap_or_default();
                let delta = params["delta"].as_str().unwrap_or_default();
                if self.active && !item_id.is_empty() && !delta.is_empty() {
                    self.ensure_running(&mut events);
                    self.streamed_messages.insert(item_id.to_owned());
                    events.push(Event::Text {
                        message_id: item_id.to_owned(),
                        delta: delta.to_owned(),
                    });
                }
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                if self.accepts_turn_update(params) {
                    if let (Some(id), Some(delta)) = (
                        params["itemId"].as_str().filter(|s| !s.is_empty()),
                        params["delta"].as_str().filter(|s| !s.is_empty()),
                    ) {
                        events.push(Event::Thinking {
                            message_id: id.to_owned(),
                            delta: delta.to_owned(),
                        });
                    }
                }
            }
            "item/commandExecution/outputDelta" if self.accepts_turn_update(params) => {
                if let (Some(id), Some(delta)) = (
                    params["itemId"].as_str(),
                    params["delta"].as_str().filter(|s| !s.is_empty()),
                ) {
                    if let Some((command, output)) = self.commands.get_mut(id) {
                        super::append_tool_output(output, delta);
                        events.push(Event::Tool {
                            tool_use_id: id.to_owned(),
                            name: "Bash".into(),
                            input: json!({ "command": command }),
                            state: ToolState::Started,
                            output: Some(output.clone()),
                        });
                    }
                }
            }
            "item/fileChange/patchUpdated" if self.accepts_turn_update(params) => {
                if let Some(id) = params["itemId"].as_str().filter(|s| !s.is_empty()) {
                    self.map_file_change(id, params, false, &mut events);
                }
            }
            "item/started" => {
                if self.active {
                    self.ensure_running(&mut events);
                    self.map_item(&params["item"], false, &mut events);
                }
            }
            "item/completed" => {
                if self.accepts_turn_update(params)
                    && params["item"]["type"] == "contextCompaction"
                    && params["threadId"] == self.thread_id
                    && params["turnId"].as_str().is_some()
                    && params["turnId"].as_str() == self.turn_id.as_deref()
                {
                    if let Some((_, observed)) = &mut self.compaction {
                        *observed = true;
                    }
                }
                if self.active {
                    self.ensure_running(&mut events);
                    self.map_item(&params["item"], true, &mut events);
                }
            }
            "thread/tokenUsage/updated" => {
                let Some(turn_id) = params["turnId"].as_str() else {
                    return events;
                };
                let usage = &params["tokenUsage"];
                let total = TokenCounts::from_breakdown(&usage["total"]);
                let last = TokenCounts::from_breakdown(&usage["last"]);
                if !self.active || self.turn_id.as_deref() != Some(turn_id) || total.is_zero() {
                    return events;
                }
                // A backwards snapshot can be replayed after resume. Never lower
                // the high-water mark or charge "last" twice.
                let delta = match self.token_baseline {
                    Some(prev) => match total.checked_sub(prev) {
                        Some(delta) if !delta.is_zero() => delta,
                        _ => return events,
                    },
                    None => last,
                };
                self.token_baseline = Some(total);
                if self.active && self.turn_id.as_deref().is_none_or(|id| id == turn_id) {
                    let tokens = self.turn_tokens.entry(turn_id.to_owned()).or_default();
                    tokens.add_assign(delta);
                    if let Some(used) = usage["last"]["totalTokens"].as_u64() {
                        events.push(Event::Context {
                            used,
                            capacity: usage["modelContextWindow"].as_u64().filter(|n| *n > 0),
                        });
                    }
                    let usage = tokens.into_token_usage();
                    if usage.has_tokens() {
                        events.push(Event::Tokens { usage });
                    }
                }
            }
            "account/rateLimits/updated" => {
                let limits = rate_limits_from_snapshot(&params["rateLimits"]);
                if !limits.windows.is_empty() {
                    events.push(Event::Usage(limits));
                }
            }
            "error" => {
                if self.active && params["willRetry"].as_bool() != Some(true) {
                    let err = &params["error"];
                    if let Some(msg) = err["additionalDetails"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .or_else(|| err["message"].as_str().filter(|s| !s.is_empty()))
                    {
                        self.last_error = Some(msg.to_owned());
                    }
                }
            }
            "turn/completed" => {
                if !self.active {
                    return events;
                }
                let turn = &params["turn"];
                let turn_id = turn["id"].as_str().unwrap_or_default();
                if let Some(expected) = self.turn_id.as_deref() {
                    if !turn_id.is_empty() && turn_id != expected {
                        return events;
                    }
                }
                if turn_id.is_empty()
                    || (!self.thread_id.is_empty() && params["threadId"] != self.thread_id)
                {
                    return events;
                }
                let Some(status) = turn["status"].as_str() else {
                    return events;
                };
                if let Some((reply, observed)) = self.compaction.take() {
                    let verified = observed
                        && !self.interrupted
                        && turn["status"] == "completed"
                        && !turn_id.is_empty()
                        && params["threadId"] == self.thread_id;
                    let _ = reply.send(if verified {
                        Ok(())
                    } else {
                        Err("Codex did not confirm completion of context compaction.".into())
                    });
                }
                let usage = self
                    .turn_tokens
                    .remove(turn_id)
                    .filter(|c| !c.is_zero())
                    .map(TokenCounts::into_token_usage);

                self.ensure_running(&mut events);
                if !matches!(status, "completed" | "interrupted") {
                    let message = turn["error"]["additionalDetails"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .or_else(|| self.last_error.take())
                        .or_else(|| {
                            turn["error"]["message"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned)
                        })
                        .unwrap_or_else(|| "Codex turn failed.".into());
                    events.push(Event::Error { message });
                    events.push(Event::Status {
                        status: Status::Error,
                    });
                } else {
                    let duration_ms = turn["durationMs"].as_u64().unwrap_or_else(|| {
                        self.turn_started
                            .map_or(0, |t| t.elapsed().as_millis() as u64)
                    });
                    events.push(if status == "interrupted" {
                        Event::Interrupted { duration_ms, usage }
                    } else {
                        Event::Done {
                            duration_ms,
                            cost_usd: None,
                            usage,
                        }
                    });
                    events.push(Event::Status {
                        status: Status::Idle,
                    });
                }
                self.finish_turn();
            }
            _ => {}
        }
        events
    }

    fn handle_closed(&mut self, stderr: &str) -> Vec<Event> {
        self.compaction = None;
        let mut events = Vec::new();
        if self.active {
            {
                let tail = stderr.trim();
                let message = self
                    .last_error
                    .take()
                    .or_else(|| (!tail.is_empty()).then(|| tail.to_owned()))
                    .unwrap_or_else(|| "Codex process exited unexpectedly.".into());
                events.push(Event::Error { message });
                events.push(Event::Status {
                    status: Status::Error,
                });
            }
            self.finish_turn();
        }
        events.push(Event::Exited);
        events
    }

    fn map_item(&mut self, item: &Value, completed: bool, events: &mut Vec<Event>) {
        let Some(id) = item["id"].as_str().filter(|s| !s.is_empty()) else {
            return;
        };
        let Some(kind) = item["type"].as_str() else {
            return;
        };
        match kind {
            "agentMessage" => {
                if completed && !self.streamed_messages.contains(id) {
                    if let Some(text) = item["text"].as_str().filter(|s| !s.is_empty()) {
                        events.push(Event::Text {
                            message_id: id.to_owned(),
                            delta: text.to_owned(),
                        });
                    }
                }
            }
            "commandExecution" => {
                let command = item["command"].as_str().unwrap_or_default();
                let input = json!({ "command": command });
                let status = item["status"].as_str().unwrap_or_default();
                let exit_code = item["exitCode"]
                    .as_i64()
                    .or_else(|| item["exit_code"].as_i64());
                let ok = !matches!(status, "failed" | "declined" | "cancelled" | "interrupted")
                    && exit_code.unwrap_or(0) == 0;
                let aggregate = item["aggregatedOutput"]
                    .as_str()
                    .or_else(|| item["aggregated_output"].as_str())
                    .unwrap_or_default();
                if completed {
                    let streamed = self.commands.remove(id).map(|(_, output)| output);
                    let output = if aggregate.is_empty() {
                        streamed.as_deref().unwrap_or_default()
                    } else {
                        super::tool_output_tail(aggregate)
                    };
                    self.emit_tool(id, "Bash", input, true, ok, output, events);
                } else {
                    self.commands.entry(id.to_owned()).or_insert_with(|| {
                        (
                            command.to_owned(),
                            super::tool_output_tail(aggregate).to_owned(),
                        )
                    });
                    self.emit_tool(
                        id,
                        "Bash",
                        input,
                        false,
                        ok,
                        super::tool_output_tail(aggregate),
                        events,
                    );
                }
            }
            "fileChange" => self.map_file_change(id, item, completed, events),
            "mcpToolCall" => {
                let server = item["server"].as_str().unwrap_or_default();
                let tool = item["tool"].as_str().unwrap_or_default();
                let name = format!("mcp__{server}__{tool}");
                let input = item.get("arguments").cloned().unwrap_or_else(|| json!({}));
                let err_msg = item["error"]["message"]
                    .as_str()
                    .or_else(|| item["error"].as_str().filter(|s| !s.is_empty()));
                let result_text = mcp_result_text(&item["result"]);
                let status = item["status"].as_str().unwrap_or_default();
                let result_error = item["result"]["isError"].as_bool() == Some(true);
                let ok = status != "failed"
                    && status != "declined"
                    && item["error"].is_null()
                    && !result_error;
                let output = err_msg.map(str::to_owned).unwrap_or(result_text);
                self.emit_tool(id, &name, input, completed, ok, &output, events);
            }
            "webSearch" => {
                let query = item["query"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| item["action"]["query"].as_str().filter(|s| !s.is_empty()))
                    .or_else(|| item["action"]["url"].as_str().filter(|s| !s.is_empty()))
                    .or_else(|| item["action"]["pattern"].as_str().filter(|s| !s.is_empty()))
                    .unwrap_or_default();
                self.emit_tool(
                    id,
                    "WebSearch",
                    json!({ "query": query }),
                    completed,
                    true,
                    "",
                    events,
                );
            }
            _ => {}
        }
    }

    fn map_file_change(
        &mut self,
        id: &str,
        item: &Value,
        completed: bool,
        events: &mut Vec<Event>,
    ) {
        use std::fmt::Write as _;

        let mut output = String::new();
        let changes: Vec<Value> = item["changes"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|change| {
                let path = change["path"].as_str().unwrap_or_default();
                let kind = change["kind"]["type"]
                    .as_str()
                    .or_else(|| change["kind"].as_str())
                    .unwrap_or("update");
                let diff = change["diff"].as_str().unwrap_or_default();
                if !output.is_empty() {
                    output.push('\n');
                }
                let _ = write!(output, "{kind} {path}");
                if !diff.is_empty() {
                    output.push('\n');
                    output.push_str(diff);
                }
                json!({ "path": path, "kind": kind })
            })
            .collect();
        let status = item["status"].as_str().unwrap_or_default();
        let ok = !matches!(status, "failed" | "declined");
        self.emit_tool(
            id,
            "Edit",
            json!({ "changes": changes }),
            completed,
            ok,
            &output,
            events,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_tool(
        &mut self,
        id: &str,
        name: &str,
        input: Value,
        completed: bool,
        ok: bool,
        output: &str,
        events: &mut Vec<Event>,
    ) {
        if self.seen_tools.insert(id.to_owned()) || (!completed && !output.is_empty()) {
            events.push(Event::Tool {
                tool_use_id: id.to_owned(),
                name: name.to_owned(),
                input: input.clone(),
                state: ToolState::Started,
                output: (!completed && !output.is_empty()).then(|| output.to_owned()),
            });
        }
        if completed {
            events.push(Event::Tool {
                tool_use_id: id.to_owned(),
                name: name.to_owned(),
                input,
                state: if ok {
                    ToolState::Done
                } else {
                    ToolState::Error
                },
                output: Some(output.to_owned()),
            });
        }
    }
}

fn mcp_result_text(result: &Value) -> String {
    if let Some(items) = result["content"].as_array() {
        let joined: Vec<String> = items
            .iter()
            .filter_map(|c| {
                let ty = c["type"].as_str().unwrap_or("unknown");
                if ty == "text" {
                    c["text"].as_str().map(str::to_owned)
                } else {
                    Some(format!("[{ty}]"))
                }
            })
            .collect();
        if !joined.is_empty() {
            return joined.join("\n");
        }
    }
    match result.get("structuredContent") {
        Some(sc) if !sc.is_null() => sc.to_string(),
        _ => String::new(),
    }
}

fn parse_model_list_page(resp: &Value) -> (Vec<ModelInfo>, Option<String>) {
    let models = resp["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| !m["hidden"].as_bool().unwrap_or(false))
        .filter_map(|m| {
            let id = m["model"].as_str().or_else(|| m["id"].as_str())?;
            let name = m["displayName"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(id);
            let description = truncate_chars(
                m["description"].as_str().unwrap_or(""),
                MAX_MODEL_DESC_CHARS,
            );
            let effort_levels: Vec<String> = m["supportedReasoningEfforts"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|o| o["reasoningEffort"].as_str().map(str::to_owned))
                .collect();
            Some(ModelInfo {
                supports_images: m["inputModalities"]
                    .as_array()
                    .map(|items| items.iter().any(|i| i == "image")),
                id: id.to_owned(),
                name: name.to_owned(),
                description,
                supports_effort: !effort_levels.is_empty(),
                effort_levels,
            })
        })
        .collect();
    let next_cursor = resp["nextCursor"].as_str().map(str::to_owned);
    (models, next_cursor)
}

fn parse_rate_limits(resp: &Value) -> Limits {
    let snap = resp["rateLimitsByLimitId"]
        .get("codex")
        .filter(|v| !v.is_null())
        .unwrap_or(&resp["rateLimits"]);
    let mut limits = rate_limits_from_snapshot(snap);
    if let Some(account) = resp["accountId"].as_str().filter(|s| !s.is_empty()) {
        use sha2::{Digest, Sha256};
        limits.subject = Some(format!("{:x}", Sha256::digest(account.as_bytes())));
    }
    limits.ordinary = resp["ordinaryUsageAllowed"].as_bool();
    limits
}

fn rate_limits_from_snapshot(snap: &Value) -> Limits {
    const NO_LIMITS_MSG: &str = "Codex reported no plan limits (API key login?)";
    let plan = snap["planType"].as_str().map(str::to_owned);
    if let Some(limit_id) = snap["limitId"].as_str() {
        if !limit_id.is_empty() && limit_id != "codex" {
            return Limits {
                plan,
                windows: Vec::new(),
                unavailable: Some(NO_LIMITS_MSG.to_owned()),
                ..Default::default()
            };
        }
    }

    let is_monthly_plan = matches!(plan.as_deref(), Some("free" | "go"));
    let mut windows = Vec::new();
    for (idx, w) in [&snap["primary"], &snap["secondary"]]
        .into_iter()
        .enumerate()
    {
        let Some(used) = w["usedPercent"]
            .as_f64()
            .filter(|v| (0.0..=100.0).contains(v))
        else {
            continue;
        };
        let mins = w["windowDurationMins"].as_f64().filter(|v| v.is_finite());
        let (kind, label) = match mins {
            Some(300.0) => (WindowKind::Session, "5-hour".to_owned()),
            Some(m) if m >= MONTH_WINDOW_MIN_MINS => (WindowKind::Other, "Monthly".to_owned()),
            Some(m) if m == WEEK_WINDOW_MIN_MINS => (WindowKind::Weekly, "Weekly".to_owned()),
            Some(m) => (
                WindowKind::Other,
                format!("{}-hour", (m / 60.0).round() as u64),
            ),
            None if idx == 0 && is_monthly_plan => (WindowKind::Other, "Monthly".to_owned()),
            None if idx == 0 => (WindowKind::Session, "Session".to_owned()),
            None => (WindowKind::Weekly, "Weekly".to_owned()),
        };
        let kind_slug = match kind {
            WindowKind::Session => "session",
            WindowKind::Weekly => "weekly",
            WindowKind::Other => "other",
        };
        let resets_at = parse_resets_at(&w["resetsAt"]);
        windows.push(UsageWindow {
            scope: crate::usage::LimitScope::Account,
            duration_minutes: w["windowDurationMins"].as_u64(),
            id: format!("{kind_slug}-{idx}"),
            kind,
            label,
            used_percent: used.clamp(0.0, 100.0),
            resets_at,
        });
    }

    if let Some(rem) = snap["individualLimit"]["remainingPercent"]
        .as_f64()
        .filter(|v| (0.0..=100.0).contains(v))
    {
        windows.push(UsageWindow {
            scope: crate::usage::LimitScope::Account,
            duration_minutes: None,
            id: "individual".into(),
            kind: WindowKind::Other,
            label: "Monthly credit limit".into(),
            used_percent: (100.0 - rem).clamp(0.0, 100.0),
            resets_at: parse_resets_at(&snap["individualLimit"]["resetsAt"]),
        });
    }

    let unavailable = windows.is_empty().then(|| NO_LIMITS_MSG.to_owned());

    Limits {
        plan,
        windows,
        unavailable,
        ..Default::default()
    }
}

fn parse_resets_at(value: &Value) -> Option<String> {
    if let Some(secs) = value.as_i64() {
        return epoch_secs_to_iso(secs);
    }
    if let Some(secs) = value.as_f64().filter(|v| v.is_finite()) {
        return epoch_secs_to_iso(secs as i64);
    }
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn epoch_secs_to_iso(secs: i64) -> Option<String> {
    if secs <= 0 {
        return None;
    }
    let rem = secs.rem_euclid(86_400);
    let z = secs.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.000Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    ))
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => format!("{}…", &s[..idx]),
        None => s.to_owned(),
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(in crate::agent) fn review_text(raw: &str) -> Option<String> {
    static SENSITIVE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
        r"(?i)(bearer|password|passwd|secret|token|api[_-]?key|authorization|cookie|sk-|gh[pousr]_|github_pat_|://[^/ ]+@|[a-z0-9+/=_-]{40,})"
    ).unwrap()
    });
    if raw.len() > 2048
        || raw
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        || SENSITIVE.is_match(raw)
    {
        None
    } else {
        Some(raw.to_owned())
    }
}

fn drain_early(state: &Arc<Mutex<SessionState>>, emit: &Emit) {
    let mut st = lock(state);
    if st.turn_id.is_none() {
        return;
    }
    let pending = std::mem::take(&mut st.early);
    drop(st);
    for (id, method, params, peer) in pending {
        if let Some(request) = interactive_request(state, &id, &method, &params, &peer) {
            emit(Event::Request(request))
        } else {
            let _ = peer.fail(id, -32800, "Input unavailable");
        }
    }
}

fn interactive_request(
    state: &Arc<Mutex<SessionState>>,
    id: &Value,
    method: &str,
    params: &Value,
    peer: &Peer,
) -> Option<crate::agent::requests::Request> {
    use crate::agent::requests::{Decision, Detail, Request};
    let turn = params["turnId"].as_str()?.to_owned();
    {
        let st = lock(state);
        if !st.active
            || st.interrupted
            || st.thread_id != params["threadId"].as_str()?
            || st.turn_id.as_ref() != Some(&turn)
        {
            return None;
        }
    }
    let mut form = None;
    let mut keys = Vec::new();
    let detail = match method {
        "item/commandExecution/requestApproval"
            if params["networkApprovalContext"].is_null()
                && params["kind"].as_str().unwrap_or("command") == "command" =>
        {
            Detail::Command {
                command: review_text(params["command"].as_str()?)?,
                cwd: review_text(params["cwd"].as_str()?)?,
                reason: review_text(params["reason"].as_str().unwrap_or(""))?,
            }
        }
        "mcpServer/elicitation/request" => {
            let questions = crate::agent::requests::form(params)?;
            form = Some(params.clone());
            Detail::Form { questions }
        }
        "item/tool/requestUserInput" => {
            let questions = crate::agent::requests::questions(&params["questions"], false)?;
            keys.extend(questions.iter().map(|q| q.id.clone()));
            Detail::Input { questions }
        }
        _ => return None,
    };
    let weak = Arc::downgrade(state);
    let rpc_id = id.clone();
    let id = id.clone();
    let peer = peer.clone();
    Some(Request {
        rpc_id,
        detail,
        turn: turn.clone(),
        timeout_ms: params["autoResolutionMs"]
            .as_u64()
            .filter(|_| params["isBlocking"].is_null()),
        reply: Box::new(move |decision| {
            let state = weak.upgrade().ok_or("Connection closed")?;
            let st = lock(&state);
            if !st.active || st.interrupted || st.turn_id.as_ref() != Some(&turn) {
                return Err("Turn ended".into());
            }
            drop(st);
            if let Some(params) = form {
                return peer.respond(id, crate::agent::requests::form_result(&params, decision));
            }
            let result = match decision {
                Decision::Answer { answers } => {
                    let answers: Map<String, Value> = keys
                        .into_iter()
                        .zip(answers)
                        .map(|(key, value)| (key, json!({"answers":value})))
                        .collect();
                    json!({"answers":answers})
                }
                Decision::Cancel if !keys.is_empty() => {
                    return peer.fail(id, -32800, "Cancelled");
                }
                Decision::Approve => json!({"decision":"accept"}),
                Decision::Deny => json!({"decision":"decline"}),
                Decision::Cancel => json!({"decision":"cancel"}),
            };
            peer.respond(id, result)
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::adapter::{Image, McpEndpoint};
    use std::{path::PathBuf, sync::Arc};

    fn test_launch(resume: Option<&str>, with_mcp: bool, instructions: Option<&str>) -> Launch {
        Launch {
            policy: Policy::Ask,
            ephemeral: false,
            cwd: PathBuf::from("/workspace/project"),
            env: vec![],
            cli: PathBuf::from("codex"),
            resume: resume.map(str::to_owned),
            mcp: with_mcp.then(|| McpEndpoint {
                name: "xim3k-agents",
                url: "http://127.0.0.1:43210/mcp".into(),
                token: "0123456789abcdef0123456789abcdef".into(),
            }),
            instructions: instructions.map(str::to_owned),
            emit: Arc::new(|_| {}),
        }
    }

    #[test]
    fn rejects_sensitive_or_ambiguous_prompts() {
        assert!(review_text("echo hello").is_some());
        assert!(review_text("echo --password dummy").is_none());
        assert!(review_text("echo hello\r\nnext").is_none());
        assert!(review_text(&"x".repeat(2049)).is_none());
    }

    #[test]
    fn thread_open_params_support_start_resume_mcp_and_instructions() {
        let start = test_launch(None, true, Some("Use sub-agents carefully."));
        let (method, params) = thread_open_request(&start);
        assert_eq!(method, "thread/start");
        assert_eq!(params["approvalsReviewer"], "user");
        assert_eq!(params["approvalPolicy"], "on-request");
        assert_eq!(params["sandbox"], "workspace-write");
        assert_eq!(params["developerInstructions"], "Use sub-agents carefully.");
        assert_eq!(
            params["config"]["mcp_servers.xim3k-agents"]["url"],
            "http://127.0.0.1:43210/mcp"
        );
        assert_eq!(
            params["config"]["mcp_servers.xim3k-agents"]["bearer_token_env_var"],
            "XIM3K_MCP_TOKEN"
        );
        assert!(params.get("threadId").is_none());

        let mut unrestricted = test_launch(None, false, None);
        unrestricted.policy = Policy::ReadOnly;
        assert_eq!(thread_open_request(&unrestricted).1["sandbox"], "read-only");
        unrestricted.policy = Policy::Full;
        let (_, full) = thread_open_request(&unrestricted);
        assert_eq!(full["approvalPolicy"], "never");
        assert_eq!(full["sandbox"], "danger-full-access");
        let resume = test_launch(Some("thr_123"), false, None);
        let (method, params) = thread_open_request(&resume);
        assert_eq!(method, "thread/resume");
        assert_eq!(params["threadId"], "thr_123");
        assert_eq!(params["approvalsReviewer"], "user");
        assert_eq!(params["approvalPolicy"], "on-request");
        assert_eq!(params["sandbox"], "workspace-write");
        assert!(params.get("config").is_none());
        assert!(params.get("developerInstructions").is_none());
    }

    #[test]
    fn turn_start_params_encode_model_effort_plan_mode_and_local_images() {
        let images = [Image {
            mime: "image/png".into(),
            path: PathBuf::from("/tmp/screen.png"),
        }];
        let turn = Turn {
            prompt: "Inspect this screenshot",
            images: &images,
            model: Some("gpt-5.4"),
            effort: Some(Effort::Xhigh),
            mode: Mode::Plan,
        };
        let params = |policy| turn_start_params("thr_1", "/work", None, &turn, policy);
        assert_eq!(
            params(Policy::AutoReview)["approvalsReviewer"],
            "auto_review"
        );
        assert_eq!(
            params(Policy::WorkspaceNetwork)["sandboxPolicy"]["networkAccess"],
            true
        );
        assert_eq!(
            params(Policy::ReadOnly)["sandboxPolicy"]["type"],
            "readOnly"
        );
        assert_eq!(params(Policy::ReadOnly)["approvalPolicy"], "never");
        let params = turn_start_params("thr_1", "/work", None, &turn, Policy::Ask);
        assert_eq!(
            turn_start_params("thr_1", "/work", None, &turn, Policy::Full)["approvalPolicy"],
            "never"
        );
        assert_eq!(params["threadId"], "thr_1");
        assert_eq!(params["model"], "gpt-5.4");
        assert_eq!(params["effort"], "xhigh");
        assert_eq!(params["approvalsReviewer"], "user");
        assert_eq!(params["approvalPolicy"], "on-request");
        assert_eq!(params["sandboxPolicy"]["type"], "workspaceWrite");
        assert_eq!(params["sandboxPolicy"]["networkAccess"], false);
        assert_eq!(params["sandboxPolicy"]["writableRoots"], json!(["/work"]));
        assert_eq!(
            turn_start_params("thr_1", "/work", None, &turn, Policy::Full)["sandboxPolicy"]["type"],
            "dangerFullAccess"
        );
        assert_eq!(params["collaborationMode"]["mode"], "plan");
        assert_eq!(params["collaborationMode"]["settings"]["model"], "gpt-5.4");
        assert_eq!(
            params["collaborationMode"]["settings"]["reasoning_effort"],
            "xhigh"
        );
        assert_eq!(
            params["input"],
            json!([
                { "type": "text", "text": "Inspect this screenshot" },
                { "type": "localImage", "path": "/tmp/screen.png" }
            ])
        );

        let chat_turn = Turn {
            prompt: "Continue",
            images: &[],
            model: None,
            effort: None,
            mode: Mode::Chat,
        };
        let params = turn_start_params("thr_1", "/work", Some("gpt-5.4"), &chat_turn, Policy::Ask);
        assert!(params.get("model").is_none());
        assert_eq!(params["collaborationMode"]["mode"], "default");
        assert_eq!(params["collaborationMode"]["settings"]["model"], "gpt-5.4");
    }

    #[test]
    fn parses_model_list_and_skips_hidden() {
        let sample = json!({
            "data": [
                {
                    "model": "gpt-5.4",
                    "displayName": "GPT-5.4",
                    "description": "Frontier model",
                    "inputModalities": ["text"],
                    "hidden": false,
                    "supportedReasoningEfforts": [
                        { "reasoningEffort": "low" },
                        { "reasoningEffort": "high" }
                    ]
                },
                {
                    "model": "internal-hidden",
                    "displayName": "Hidden",
                    "hidden": true,
                    "supportedReasoningEfforts": []
                }
            ],
            "nextCursor": "page-2"
        });
        let (models, next) = parse_model_list_page(&sample);
        assert_eq!(next.as_deref(), Some("page-2"));
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gpt-5.4");
        assert_eq!(models[0].name, "GPT-5.4");
        assert_eq!(models[0].supports_images, Some(false));
        assert!(models[0].supports_effort);
        assert_eq!(models[0].effort_levels, vec!["low", "high"]);
    }

    #[test]
    fn parses_rate_limits_five_hour_and_weekly_windows() {
        let sample = json!({
            "rateLimits": {
                "planType": "pro",
                "primary": {
                    "usedPercent": 42.5,
                    "windowDurationMins": 300,
                    "resetsAt": 1796857505
                },
                "secondary": {
                    "usedPercent": 15.0,
                    "windowDurationMins": 10080,
                    "resetsAt": "2026-12-16T00:00:00.000Z"
                }
            }
        });
        let limits = parse_rate_limits(&sample);
        assert_eq!(limits.plan.as_deref(), Some("pro"));
        assert!(limits.unavailable.is_none());
        assert_eq!(limits.windows.len(), 2);
        assert!(matches!(limits.windows[0].kind, WindowKind::Session));
        assert_eq!(limits.windows[0].label, "5-hour");
        assert_eq!(limits.windows[0].used_percent, 42.5);
        assert_eq!(
            limits.windows[0].resets_at.as_deref(),
            Some("2026-12-09T23:05:05.000Z")
        );
        assert!(matches!(limits.windows[1].kind, WindowKind::Weekly));
        assert_eq!(limits.windows[1].label, "Weekly");
        assert_eq!(
            limits.windows[1].resets_at.as_deref(),
            Some("2026-12-16T00:00:00.000Z")
        );

        let empty = parse_rate_limits(&json!({ "rateLimits": {} }));
        assert!(empty.windows.is_empty());
        assert!(empty.unavailable.is_some());
    }

    #[test]
    fn compaction_needs_an_item_and_terminal_event_from_the_same_thread() {
        for thread in ["original", "other"] {
            let mut state = SessionState::new("workspace".into());
            state.thread_id = "original".into();
            state.begin_turn();
            let (tx, rx) = std::sync::mpsc::channel();
            state.compaction = Some((tx, false));
            state.handle_notification(
                "turn/started",
                &json!({"threadId":"original","turn":{"id":"a"}}),
            );
            state.handle_notification(
                "item/completed",
                &json!({"threadId":thread,"turnId":"a","item":{"type":"contextCompaction"}}),
            );
            assert!(rx.try_recv().is_err());
            state.handle_notification(
                "turn/completed",
                &json!({"threadId":"original","turn":{"id":"a","status":"completed"}}),
            );
            assert_eq!(rx.try_recv().unwrap().is_ok(), thread == "original");
        }
    }

    #[test]
    fn resumed_thread_counts_last_once_then_monotonic_deltas() {
        let mut st = SessionState::new("/work".into());
        st.thread_id = "thread".into();
        st.begin_turn();
        st.turn_id = Some("t".into());
        let mut update = |total: u64| {
            st.handle_notification(
                "thread/tokenUsage/updated",
                &json!({"threadId":"thread","turnId":"t","tokenUsage":{
                "total":{"inputTokens":total},"last":{"inputTokens":20}}}),
            )
            .into_iter()
            .find_map(|e| {
                if let Event::Tokens { usage } = e {
                    Some(usage.input_tokens)
                } else {
                    None
                }
            })
        };
        assert_eq!(update(1020), Some(20));
        assert_eq!(update(1020), None);
        assert_eq!(update(1000), None);
        assert_eq!(update(1050), Some(50));
    }

    #[test]
    fn maps_streaming_deltas_tools_usage_and_done() {
        let mut st = SessionState::new("/work".into());
        st.thread_id = "thr_1".into();
        st.begin_turn();

        let mut emitted = Vec::new();
        emitted.extend(st.handle_notification(
            "turn/started",
            &json!({ "threadId": "thr_1", "turn": { "id": "turn_1", "status": "inProgress" } }),
        ));
        emitted.extend(st.handle_notification(
            "item/agentMessage/delta",
            &json!({ "threadId": "thr_1", "turnId": "turn_1", "itemId": "msg_1", "delta": "Hello " }),
        ));
        // Completed agentMessage after streaming deltas must not duplicate text.
        emitted.extend(st.handle_notification(
            "item/completed",
            &json!({ "threadId": "thr_1", "turnId": "turn_1", "item": { "id": "msg_1", "type": "agentMessage", "text": "Hello " } }),
        ));
        emitted.extend(st.handle_notification(
            "item/started",
            &json!({ "threadId": "thr_1", "turnId": "turn_1", "item": { "id": "cmd_1", "type": "commandExecution", "command": "cargo test", "status": "inProgress" } }),
        ));
        emitted.extend(st.handle_notification(
            "item/completed",
            &json!({ "threadId": "thr_1", "turnId": "turn_1", "item": { "id": "cmd_1", "type": "commandExecution", "command": "cargo test", "status": "completed", "exitCode": 0, "aggregatedOutput": "ok" } }),
        ));
        emitted.extend(st.handle_notification(
            "item/completed",
            &json!({ "threadId": "thr_1", "turnId": "turn_1", "item": { "id": "fc_1", "type": "fileChange", "status": "completed", "changes": [{ "path": "src/main.rs", "kind": { "type": "update" }, "diff": "" }] } }),
        ));
        emitted.extend(st.handle_notification(
            "item/completed",
            &json!({ "threadId": "thr_1", "turnId": "turn_1", "item": { "id": "mcp_1", "type": "mcpToolCall", "server": "xim3k-agents", "tool": "delegate", "arguments": { "agent": "claude" }, "status": "completed", "result": { "content": [{ "type": "text", "text": "done" }] } } }),
        ));
        emitted.extend(st.handle_notification(
            "item/completed",
            &json!({ "threadId": "thr_1", "turnId": "turn_1", "item": { "id": "ws_1", "type": "webSearch", "query": "rust std" } }),
        ));
        emitted.extend(st.handle_notification(
            "thread/tokenUsage/updated",
            &json!({
                "threadId": "thr_1",
                "turnId": "turn_1",
                "tokenUsage": {
                    "modelContextWindow": 100000,
                    "last": { "inputTokens": 120, "cachedInputTokens": 20, "cacheWriteInputTokens": 10, "outputTokens": 30, "reasoningOutputTokens": 5, "totalTokens": 150 },
                    "total": { "inputTokens": 120, "cachedInputTokens": 20, "cacheWriteInputTokens": 10, "outputTokens": 30, "reasoningOutputTokens": 5, "totalTokens": 150 }
                }
            }),
        ));
        emitted.extend(st.handle_notification(
            "turn/completed",
            &json!({ "threadId": "thr_1", "turn": { "id": "turn_1", "status": "completed", "durationMs": 420 } }),
        ));

        assert!(matches!(
            emitted.remove(10),
            Event::Context {
                used: 150,
                capacity: Some(100000)
            }
        ));
        let values: Vec<Value> = emitted
            .into_iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .collect();
        assert_eq!(values[0]["kind"], "status");
        assert_eq!(values[0]["status"], "running");
        assert_eq!(values[1]["kind"], "text");
        assert_eq!(values[1]["delta"], "Hello ");
        assert_eq!(values[2]["kind"], "tool");
        assert_eq!(values[2]["name"], "Bash");
        assert_eq!(values[2]["state"], "started");
        assert_eq!(values[3]["kind"], "tool");
        assert_eq!(values[3]["state"], "done");
        assert_eq!(values[3]["output"], "ok");
        assert_eq!(values[4]["name"], "Edit");
        assert_eq!(values[4]["state"], "started");
        assert_eq!(values[5]["name"], "Edit");
        assert_eq!(values[5]["state"], "done");
        assert_eq!(values[5]["output"], "update src/main.rs");
        assert_eq!(values[6]["name"], "mcp__xim3k-agents__delegate");
        assert_eq!(values[7]["output"], "done");
        assert_eq!(values[8]["name"], "WebSearch");
        assert_eq!(values[9]["state"], "done");
        assert_eq!(values[10]["kind"], "tokens");
        let done = &values[11];
        assert_eq!(values[10]["usage"], done["usage"]);
        assert_eq!(done["kind"], "done");
        assert_eq!(done["durationMs"], 420);
        assert_eq!(done["usage"]["inputTokens"], 90);
        assert_eq!(done["usage"]["cacheReadTokens"], 20);
        assert_eq!(done["usage"]["cacheWriteTokens"], 10);
        assert_eq!(done["usage"]["outputTokens"], 30);
        assert_eq!(values[12]["kind"], "status");
        assert_eq!(values[12]["status"], "idle");
    }

    #[test]
    fn streams_reasoning_command_tail_and_file_patch() {
        let mut st = SessionState::new("/work".into());
        st.begin_turn();
        for method in [
            "item/reasoning/summaryTextDelta",
            "item/reasoning/textDelta",
        ] {
            let events =
                st.handle_notification(method, &json!({ "itemId": "r1", "delta": "checking" }));
            assert!(
                matches!(events.as_slice(), [Event::Thinking { message_id, delta }]
                if message_id == "r1" && delta == "checking")
            );
        }

        st.handle_notification(
            "item/started",
            &json!({
                "item": { "id": "bash1", "type": "commandExecution", "command": "cargo test" }
            }),
        );
        let output = format!("{}\ntest result: ok", "é".repeat(4100));
        let events = st.handle_notification(
            "item/commandExecution/outputDelta",
            &json!({
                "itemId": "bash1", "delta": output,
            }),
        );
        assert!(
            matches!(events.as_slice(), [Event::Tool { input, state: ToolState::Started, output: Some(out), .. }]
            if input["command"] == "cargo test" && out.chars().count() == 4000 && out.ends_with("test result: ok"))
        );
        let events = st.handle_notification("item/completed", &json!({
            "item": { "id": "bash1", "type": "commandExecution", "command": "cargo test", "status": "completed" }
        }));
        assert!(
            matches!(events.as_slice(), [Event::Tool { state: ToolState::Done, output: Some(out), .. }]
            if out.ends_with("test result: ok"))
        );

        let events = st.handle_notification("item/fileChange/patchUpdated", &json!({
            "itemId": "edit1",
            "changes": [{ "path": "src/lib.rs", "kind": { "type": "update" }, "diff": "-old\n+new" }],
        }));
        assert!(
            matches!(events.as_slice(), [Event::Tool { input, state: ToolState::Started, output: Some(out), .. }]
            if input["changes"][0]["path"] == "src/lib.rs" && out == "update src/lib.rs\n-old\n+new")
        );
    }

    #[test]
    fn maps_errors_and_process_exit() {
        let mut st = SessionState::new("/work".into());
        st.begin_turn();
        // Transient retry error is ignored.
        assert!(st
            .handle_notification(
                "error",
                &json!({ "threadId": "t", "turnId": "1", "willRetry": true, "error": { "message": "retrying" } })
            )
            .is_empty());
        // Non-retried error is surfaced when the turn fails.
        assert!(st
            .handle_notification(
                "error",
                &json!({ "threadId": "t", "turnId": "1", "willRetry": false, "error": { "message": "quota exceeded" } })
            )
            .is_empty());
        let events = st.handle_notification(
            "turn/completed",
            &json!({ "threadId": "t", "turn": { "id": "1", "status": "failed" } }),
        );
        let values: Vec<Value> = events
            .into_iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .collect();
        assert_eq!(values[0]["kind"], "status");
        assert_eq!(values[0]["status"], "running");
        assert_eq!(values[1]["kind"], "error");
        assert_eq!(values[1]["message"], "quota exceeded");
        assert_eq!(values[2]["kind"], "status");
        assert_eq!(values[2]["status"], "error");

        // Process exit while idle emits Exited.
        let closed: Vec<Value> = st
            .handle_closed("")
            .into_iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .collect();
        assert_eq!(closed.len(), 1);
        assert_eq!(closed[0]["kind"], "exited");

        // Interrupted turn completes as Done + Idle rather than Error.
        st.begin_turn();
        st.interrupted = true;
        let interrupted: Vec<Value> = st
            .handle_notification(
                "turn/completed",
                &json!({ "threadId": "t", "turn": { "id": "2", "status": "interrupted" } }),
            )
            .into_iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .collect();
        assert_eq!(interrupted[0]["kind"], "status");
        assert_eq!(interrupted[0]["status"], "running");
        assert_eq!(interrupted[1]["kind"], "interrupted");
        assert_eq!(interrupted[2]["kind"], "status");
        assert_eq!(interrupted[2]["status"], "idle");

        // Non-streaming agentMessage + rate-limit update + process exit mid-turn.
        st.begin_turn();
        let non_stream: Vec<Value> = st
            .handle_notification(
                "item/completed",
                &json!({ "threadId": "t", "turnId": "3", "item": { "id": "m2", "type": "agentMessage", "text": "Direct reply" } }),
            )
            .into_iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .collect();
        assert_eq!(non_stream[1]["kind"], "text");
        assert_eq!(non_stream[1]["delta"], "Direct reply");

        let usage_ev: Vec<Value> = st
            .handle_notification(
                "account/rateLimits/updated",
                &json!({ "rateLimits": { "planType": "plus", "primary": { "usedPercent": 12.0, "windowDurationMins": 300 } } }),
            )
            .into_iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .collect();
        assert_eq!(usage_ev[0]["kind"], "usage");
        assert_eq!(usage_ev[0]["plan"], "plus");

        let crash: Vec<Value> = st
            .handle_closed("fatal stderr")
            .into_iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .collect();
        assert_eq!(crash[0]["kind"], "error");
        assert_eq!(crash[0]["message"], "fatal stderr");
        assert_eq!(crash[1]["kind"], "status");
        assert_eq!(crash[1]["status"], "error");
        assert_eq!(crash[2]["kind"], "exited");
    }

    #[test]
    fn ignores_foreign_thread_and_mismatched_or_idle_turn_notifications() {
        let mut st = SessionState::new("/work".into());
        st.thread_id = "thr_root".into();

        // Notifications while idle (no active turn) do not emit turn output.
        assert!(st
            .handle_notification(
                "item/agentMessage/delta",
                &json!({ "threadId": "thr_root", "turnId": "t0", "itemId": "m0", "delta": "late" }),
            )
            .is_empty());
        assert!(st
            .handle_notification(
                "turn/completed",
                &json!({ "threadId": "thr_root", "turn": { "id": "t0", "status": "completed" } }),
            )
            .is_empty());

        st.begin_turn();
        st.turn_id = Some("turn_root".into());

        // Foreign thread (e.g. Codex native subagent) is completely ignored.
        assert!(st
            .handle_notification(
                "item/agentMessage/delta",
                &json!({ "threadId": "thr_child", "turnId": "turn_child", "itemId": "mc", "delta": "sub" }),
            )
            .is_empty());
        assert!(st
            .handle_notification(
                "turn/completed",
                &json!({ "threadId": "thr_child", "turn": { "id": "turn_child", "status": "completed" } }),
            )
            .is_empty());
        assert!(st.active);

        // Mismatched turn/completed is ignored.
        assert!(st
            .handle_notification(
                "turn/completed",
                &json!({ "threadId": "thr_root", "turn": { "id": "turn_other", "status": "completed" } }),
            )
            .is_empty());
        assert!(st.active);

        // Zero-only token update omits usage on Done.
        assert!(st
            .handle_notification(
                "thread/tokenUsage/updated",
                &json!({
                    "threadId": "thr_root",
                    "turnId": "turn_root",
                    "tokenUsage": {
                        "last": { "inputTokens": 0, "cachedInputTokens": 0, "outputTokens": 0 },
                        "total": { "inputTokens": 0, "cachedInputTokens": 0, "outputTokens": 0 }
                    }
                }),
            )
            .is_empty());

        let done: Vec<Value> = st
            .handle_notification(
                "turn/completed",
                &json!({ "threadId": "thr_root", "turn": { "id": "turn_root", "status": "completed", "durationMs": 10 } }),
            )
            .into_iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .collect();
        assert!(!st.active);
        assert_eq!(done[1]["kind"], "done");
        assert!(done[1]["usage"].is_null());
    }

    #[test]
    fn handles_rate_limit_variants_tool_errors_and_fallbacks() {
        // Non-codex limitId returns unavailable on read and does not emit empty Usage event.
        let non_codex = parse_rate_limits(&json!({
            "rateLimits": { "limitId": "custom_tool", "planType": "pro" }
        }));
        assert!(non_codex.windows.is_empty());
        assert!(non_codex.unavailable.is_some());

        let mut st = SessionState::new("/work".into());
        assert!(st
            .handle_notification(
                "account/rateLimits/updated",
                &json!({ "rateLimits": { "limitId": "custom_tool", "planType": "pro" } }),
            )
            .is_empty());

        // individualLimit parses into Monthly credit limit window.
        let indiv = parse_rate_limits(&json!({
            "rateLimits": {
                "planType": "plus",
                "individualLimit": { "remainingPercent": 72.5, "resetsAt": 1796857505 }
            }
        }));
        assert!(indiv.unavailable.is_none());
        assert_eq!(indiv.windows.len(), 1);
        assert_eq!(indiv.windows[0].id, "individual");
        assert_eq!(indiv.windows[0].label, "Monthly credit limit");
        assert_eq!(indiv.windows[0].used_percent, 27.5);

        // MCP result.isError, cancelled command, webSearch action.query fallback.
        st.begin_turn();
        let events: Vec<Value> = [
            st.handle_notification(
                "item/completed",
                &json!({ "item": { "id": "m1", "type": "mcpToolCall", "server": "s", "tool": "t", "status": "completed", "result": { "isError": true, "content": [{ "type": "text", "text": "boom" }] } } }),
            ),
            st.handle_notification(
                "item/completed",
                &json!({ "item": { "id": "c1", "type": "commandExecution", "command": "sleep 10", "status": "cancelled", "aggregatedOutput": "" } }),
            ),
            st.handle_notification(
                "item/completed",
                &json!({ "item": { "id": "w1", "type": "webSearch", "query": "", "action": { "query": "codex app-server" } } }),
            ),
        ]
        .into_iter()
        .flatten()
        .map(|e| serde_json::to_value(e).unwrap())
        .collect();
        let mcp_done = events
            .iter()
            .find(|v| v["toolUseId"] == "m1" && v["state"] == "error");
        assert!(mcp_done.is_some());
        let cmd_done = events
            .iter()
            .find(|v| v["toolUseId"] == "c1" && v["state"] == "error");
        assert!(cmd_done.is_some());
        let ws_done = events
            .iter()
            .find(|v| v["toolUseId"] == "w1" && v["state"] == "done");
        assert_eq!(ws_done.unwrap()["input"]["query"], "codex app-server");

        // Empty turn.model is omitted; empty displayName falls back to model id.
        let empty_model_turn = Turn {
            prompt: "hi",
            images: &[],
            model: Some("   "),
            effort: None,
            mode: Mode::Chat,
        };
        let params = turn_start_params("thr_1", "/work", None, &empty_model_turn, Policy::Ask);
        assert!(params.get("model").is_none());
        assert!(params.get("collaborationMode").is_none());

        let (models, next) = parse_model_list_page(&json!({
            "data": [{ "model": "gpt-5.4", "displayName": "", "supportedReasoningEfforts": [] }]
        }));
        assert!(next.is_none());
        assert_eq!(models[0].name, "gpt-5.4");
    }
}
