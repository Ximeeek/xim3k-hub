//! Antigravity driver (`agy acp` JSON-RPC + `agy usage --json`), ported from T3 Code (MIT).
use crate::{
    agent::{
        adapter::{Adapter, Driver, Event, Launch, Probe, TokenUsage, ToolState, Turn},
        jsonrpc::{Incoming, Peer, Rpc},
        process::Process,
        Effort, Mode, ModelInfo, Status,
    },
    usage::{Limits, UsageWindow, WindowKind},
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, PoisonError,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const PROBE_TIMEOUT: Duration = Duration::from_secs(18);
const TURN_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_TOOL_OUTPUT_CHARS: usize = 8000;
const TRUNCATED_PREFIX: &str = "[Earlier output truncated]\n\n";

const PLAN_NOTE: &str =
    "Plan mode is active. Inspect and explain your plan only; do not edit files or run mutating commands.";

pub const DRIVER: Driver = Driver {
    kind: "gemini",
    label: "Antigravity",
    binaries: &["agy"],
    home_env: Some("GEMINI_HOME"),
    login_args: &["acp", "--login"],
    open,
    models,
    usage,
};

struct OwnedImage {
    mime: String,
    path: PathBuf,
}

struct TurnOwned {
    prompt: String,
    images: Vec<OwnedImage>,
    model: Option<String>,
    effort: Option<Effort>,
    mode: Mode,
}

#[derive(Default)]
struct ToolTrack {
    name: String,
    input: Value,
    started: bool,
    finished: bool,
}

struct SharedState {
    emit: crate::agent::adapter::Emit,
    session_id: String,
    turn_seq: u64,
    text_seq: u64,
    active_turn: bool,
    interrupted: bool,
    closing: bool,
    exited: bool,
    mode: Mode,
    last_cost_usd: Option<f64>,
    tools: HashMap<String, ToolTrack>,
}

impl SharedState {
    fn emit(&self, event: Event) {
        (self.emit)(event);
    }
}

struct SessionConfig {
    model: Option<String>,
    last_requested_model: Option<String>,
    model_config_id: Option<String>,
    thought_config_id: Option<String>,
    thought_level: Option<String>,
    thought_levels: Vec<String>,
    mode_config_id: Option<String>,
    has_modes_object: bool,
    available_modes: Vec<String>,
    current_mode: Option<String>,
}

pub struct AntigravityAdapter {
    rpc: Arc<Mutex<Option<Rpc>>>,
    state: Arc<Mutex<SharedState>>,
    tx: Option<mpsc::Sender<TurnOwned>>,
    worker: Option<JoinHandle<()>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn env_val<'a>(env: &'a [(String, String)], key: &str) -> Option<&'a str> {
    env.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

fn build_env(base: &[(String, String)]) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = base
        .iter()
        .filter(|(k, _)| !k.eq_ignore_ascii_case("CHROME_CRASHPAD_PIPE_NAME"))
        .cloned()
        .collect();
    let has_key = |env: &[(String, String)], target: &str| {
        env.iter().any(|(k, _)| k.eq_ignore_ascii_case(target))
    };
    if !has_key(&env, "AGY_CLI_DISABLE_AUTO_UPDATE") {
        env.push(("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "true".into()));
    }
    if !has_key(&env, "PYTHONUNBUFFERED") {
        env.push(("PYTHONUNBUFFERED".into(), "1".into()));
    }
    if env_val(&env, "GEMINI_HOME").is_some() {
        if !has_key(&env, "AGY_ACP_FORCE_FILE_STORAGE") {
            env.push(("AGY_ACP_FORCE_FILE_STORAGE".into(), "1".into()));
        }
        if !has_key(&env, "SSH_CONNECTION") && std::env::var_os("SSH_CONNECTION").is_none() {
            env.push(("SSH_CONNECTION".into(), "127.0.0.1 0 127.0.0.1 0".into()));
        }
    }
    env
}

fn build_mcp_servers(mcp: Option<&crate::agent::adapter::McpEndpoint>) -> Value {
    match mcp {
        Some(ep) => json!([{
            "type": "http",
            "name": ep.name,
            "url": ep.url,
            "headers": [{
                "name": "Authorization",
                "value": format!("Bearer {}", ep.token),
            }],
        }]),
        None => json!([]),
    }
}

fn supports_system_prompt_append(init: &Value) -> bool {
    init["agentCapabilities"]["_meta"]["antigravity"]["systemPrompt"]["append"]
        .as_bool()
        .unwrap_or(false)
}

fn build_session_params(
    cwd: &Path,
    mcp: Option<&crate::agent::adapter::McpEndpoint>,
    instructions: Option<&str>,
    append_supported: bool,
    resume_id: Option<&str>,
) -> Value {
    let mut params = json!({
        "cwd": cwd.to_string_lossy(),
        "mcpServers": build_mcp_servers(mcp),
    });
    if let Some(id) = resume_id {
        params["sessionId"] = Value::String(id.to_owned());
    }
    if append_supported {
        if let Some(instr) = instructions.map(str::trim).filter(|s| !s.is_empty()) {
            params["_meta"] = json!({
                "antigravity": {
                    "systemPrompt": {
                        "append": instr
                    }
                }
            });
        }
    }
    params
}

fn select_option_values(option: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let Some(entries) = option["options"].as_array() else {
        return out;
    };
    for entry in entries {
        if let Some(v) = entry["value"].as_str().filter(|s| !s.trim().is_empty()) {
            out.push(v.to_owned());
        } else if let Some(nested) = entry["options"].as_array() {
            for sub in nested {
                if let Some(v) = sub["value"].as_str().filter(|s| !s.trim().is_empty()) {
                    out.push(v.to_owned());
                }
            }
        }
    }
    out
}

fn parse_session_config(setup: &Value) -> SessionConfig {
    let mut model = None;
    let mut model_config_id = None;
    let mut thought_config_id = None;
    let mut thought_level = None;
    let mut thought_levels = Vec::new();
    let mut mode_config_id = None;
    let has_modes_object = setup.get("modes").is_some_and(Value::is_object);
    let mut current_mode = setup["modes"]["currentModeId"].as_str().map(str::to_owned);
    let mut available_modes: Vec<String> = setup["modes"]["availableModes"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m["id"].as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();

    if let Some(options) = setup["configOptions"].as_array() {
        for opt in options {
            if opt["type"].as_str() != Some("select") {
                continue;
            }
            let id = opt["id"].as_str().unwrap_or("");
            let cat = opt["category"].as_str().unwrap_or("");
            if id == "model" || cat == "model" {
                model_config_id = Some(if id.is_empty() { "model" } else { id }.to_owned());
                if let Some(cur) = opt["currentValue"].as_str() {
                    model = Some(cur.to_owned());
                }
            } else if id == "thought_level" || cat == "thought_level" {
                thought_config_id =
                    Some(if id.is_empty() { "thought_level" } else { id }.to_owned());
                if let Some(cur) = opt["currentValue"].as_str() {
                    thought_level = Some(cur.to_owned());
                }
                thought_levels = select_option_values(opt);
            } else if id == "mode" || cat == "mode" {
                mode_config_id = Some(if id.is_empty() { "mode" } else { id }.to_owned());
                if current_mode.is_none() {
                    current_mode = opt["currentValue"].as_str().map(str::to_owned);
                }
                if available_modes.is_empty() {
                    available_modes = select_option_values(opt);
                }
            }
        }
    }
    if model.is_none() {
        model = setup["models"]["currentModelId"]
            .as_str()
            .map(str::to_owned);
    }
    SessionConfig {
        model,
        last_requested_model: None,
        model_config_id,
        thought_config_id,
        thought_level,
        thought_levels,
        mode_config_id,
        has_modes_object,
        available_modes,
        current_mode,
    }
}

fn is_auth_required_error(err: &str) -> bool {
    err.contains("Authentication required") || err.contains("-32000")
}

fn format_auth_error(err: &str) -> String {
    if is_auth_required_error(err) {
        "Antigravity is not signed in. Click Login in provider settings (or run 'agy acp --login')."
            .into()
    } else {
        err.to_owned()
    }
}

fn call_session_setup(
    rpc: &Rpc,
    method: &str,
    params: Value,
    _env: &[(String, String)],
    timeout: Duration,
) -> Result<Value, String> {
    rpc.call(method, params, timeout)
}

fn handle_process_closed(state: &Mutex<SharedState>, stderr: &str) {
    let mut st = lock(state);
    if st.closing || st.exited {
        return;
    }
    st.exited = true;
    if st.active_turn {
        st.active_turn = false;
        if st.interrupted {
            st.emit(Event::Error {
                message: "Antigravity disconnected before confirming cancellation.".into(),
            });
            st.emit(Event::Status {
                status: Status::Error,
            });
        } else {
            let tail = stderr.trim();
            let message = if tail.is_empty() {
                "Antigravity process exited unexpectedly.".to_owned()
            } else {
                format!("Antigravity process exited: {}", cap_chars(tail, 800))
            };
            st.emit(Event::Error { message });
            st.emit(Event::Status {
                status: Status::Error,
            });
        }
    }
    st.emit(Event::Exited);
}

fn open(launch: Launch) -> Result<Box<dyn Adapter>, String> {
    let env = build_env(&launch.env);
    let state = Arc::new(Mutex::new(SharedState {
        emit: launch.emit.clone(),
        session_id: String::new(),
        turn_seq: 0,
        text_seq: 0,
        active_turn: false,
        interrupted: false,
        closing: false,
        exited: false,
        mode: Mode::Chat,
        last_cost_usd: None,
        tools: HashMap::new(),
    }));
    let suppress_replay = Arc::new(AtomicBool::new(false));
    let supervised = launch.policy != crate::agent::requests::Policy::Full;
    let handler_state = Arc::clone(&state);
    let handler_suppress = Arc::clone(&suppress_replay);

    let rpc = Rpc::spawn(
        &launch.cli,
        &["acp"],
        Some(&launch.cwd),
        &env,
        move |incoming, peer| match incoming {
            Incoming::Notification { method, params } => {
                if method == "session/update" && !handler_suppress.load(Ordering::Acquire) {
                    handle_session_update(&handler_state, &params);
                }
            }
            Incoming::Request { id, method, params } => {
                if matches!(
                    method.as_str(),
                    "session/request_permission" | "elicitation/create"
                ) {
                    let st = lock(&handler_state);
                    if !st.active_turn
                        || st.interrupted
                        || st.session_id.is_empty()
                        || params["sessionId"] != st.session_id
                    {
                        drop(st);
                        let _ = peer.fail(id, -32602, "No matching active session");
                        return;
                    }
                }
                if method == "elicitation/create" {
                    let emit = lock(&handler_state).emit.clone();
                    super::acp::review_form(&emit, peer, id, params);
                } else if method == "session/request_permission" && supervised {
                    let emit = lock(&handler_state).emit.clone();
                    super::acp::review_permission(&emit, peer, id, &params);
                } else {
                    handle_incoming_request(&handler_state, peer, id, &method, &params);
                }
            }
            Incoming::Closed { stderr } => {
                handle_process_closed(&handler_state, &stderr);
            }
        },
    )?;

    let init = rpc
        .call(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {
                    "elicitation":{"form":{}},
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false
                },
                "clientInfo": {
                    "name": "xim3k-hub",
                    "title": "xim3k-hub",
                    "version": env!("CARGO_PKG_VERSION"),
                }
            }),
            STARTUP_TIMEOUT,
        )
        .map_err(|e| format!("Antigravity initialize failed: {e}"))?;

    let supports_image = init["agentCapabilities"]["promptCapabilities"]["image"]
        .as_bool()
        .unwrap_or(false);
    let append_supported = supports_system_prompt_append(&init);
    let has_resume = init["agentCapabilities"]["sessionCapabilities"]["resume"].is_object()
        || init["agentCapabilities"]["session_capabilities"]["resume"].is_object();
    let has_load = init["agentCapabilities"]["loadSession"]
        .as_bool()
        .unwrap_or(false)
        || init["agentCapabilities"]["load_session"]
            .as_bool()
            .unwrap_or(false);

    let mut setup: Option<Value> = None;
    let mut resumed_id: Option<&str> = None;
    if let Some(resume_id) = launch
        .resume
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if has_resume {
            let params = build_session_params(
                &launch.cwd,
                launch.mcp.as_ref(),
                launch.instructions.as_deref(),
                append_supported,
                Some(resume_id),
            );
            match call_session_setup(&rpc, "session/resume", params, &env, STARTUP_TIMEOUT) {
                Ok(val) => {
                    setup = Some(val);
                    resumed_id = Some(resume_id);
                }
                Err(e) if is_auth_required_error(&e) => {
                    return Err(format!(
                        "Antigravity resume failed: {}",
                        format_auth_error(&e)
                    ));
                }
                Err(_) => {}
            }
        }
        if setup.is_none() && has_load {
            suppress_replay.store(true, Ordering::Release);
            let params = build_session_params(
                &launch.cwd,
                launch.mcp.as_ref(),
                launch.instructions.as_deref(),
                append_supported,
                Some(resume_id),
            );
            let res = call_session_setup(&rpc, "session/load", params, &env, STARTUP_TIMEOUT);
            suppress_replay.store(false, Ordering::Release);
            match res {
                Ok(val) => {
                    setup = Some(val);
                    resumed_id = Some(resume_id);
                }
                Err(e) if is_auth_required_error(&e) => {
                    return Err(format!(
                        "Antigravity load failed: {}",
                        format_auth_error(&e)
                    ));
                }
                Err(_) => {}
            }
        }
    }

    let setup = match setup {
        Some(val) => val,
        None => {
            let params = build_session_params(
                &launch.cwd,
                launch.mcp.as_ref(),
                launch.instructions.as_deref(),
                append_supported,
                None,
            );
            call_session_setup(&rpc, "session/new", params, &env, STARTUP_TIMEOUT)
                .map_err(|e| format!("Antigravity session failed: {}", format_auth_error(&e)))?
        }
    };

    let session_id = setup["sessionId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or(resumed_id)
        .ok_or_else(|| "Antigravity returned no sessionId.".to_owned())?
        .to_owned();

    let config = parse_session_config(&setup);
    let reported_model = setup["models"]["currentModelId"]
        .as_str()
        .map(str::to_owned)
        .or_else(|| config.model.clone());

    {
        let mut st = lock(&state);
        st.session_id = session_id.clone();
        st.emit(Event::Session {
            provider_session_id: session_id.clone(),
            model: reported_model,
        });
    }

    let rpc = Arc::new(Mutex::new(Some(rpc)));
    let (tx, rx) = mpsc::channel::<TurnOwned>();
    let worker_rpc = Arc::clone(&rpc);
    let worker_state = Arc::clone(&state);
    let pending_instructions = if append_supported {
        None
    } else {
        launch
            .instructions
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
    };

    let worker = thread::Builder::new()
        .name("antigravity-turn".into())
        .spawn(move || {
            run_worker(
                rx,
                worker_rpc,
                worker_state,
                session_id,
                config,
                supports_image,
                pending_instructions,
            );
        })
        .map_err(|e| format!("Could not start Antigravity worker: {e}"))?;

    Ok(Box::new(AntigravityAdapter {
        rpc,
        state,
        tx: Some(tx),
        worker: Some(worker),
    }))
}

impl Adapter for AntigravityAdapter {
    fn send(&mut self, turn: &Turn) -> Result<(), String> {
        {
            let st = lock(&self.state);
            if st.closing || st.exited {
                return Err("Antigravity session has exited.".to_owned());
            }
        }
        let tx = self
            .tx
            .as_ref()
            .ok_or_else(|| "Antigravity session is closed.".to_owned())?;
        let owned = TurnOwned {
            prompt: turn.prompt.to_owned(),
            images: turn
                .images
                .iter()
                .map(|img| OwnedImage {
                    mime: img.mime.clone(),
                    path: img.path.clone(),
                })
                .collect(),
            model: turn.model.map(str::to_owned),
            effort: turn.effort,
            mode: turn.mode,
        };
        tx.send(owned)
            .map_err(|_| "Antigravity session has exited.".to_owned())
    }

    fn interrupt(&mut self) -> Result<(), String> {
        let (sid, active) = {
            let mut st = lock(&self.state);
            let active = st.active_turn;
            if active {
                st.interrupted = true;
            }
            (st.session_id.clone(), active)
        };
        if active {
            let guard = lock(&self.rpc);
            if let Some(rpc) = guard.as_ref() {
                let _ = rpc
                    .peer()
                    .notify("session/cancel", json!({ "sessionId": sid }));
            }
        }
        Ok(())
    }
}

impl Drop for AntigravityAdapter {
    fn drop(&mut self) {
        {
            let mut st = lock(&self.state);
            st.closing = true;
        }
        self.tx.take();
        // Dropping Rpc immediately closes/kills the child process tree so any blocked turn unblocks.
        self.rpc
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn rpc_request(
    rpc_slot: &Mutex<Option<Rpc>>,
    method: &str,
    params: Value,
) -> Result<mpsc::Receiver<Result<Value, String>>, String> {
    let guard = lock(rpc_slot);
    let rpc = guard
        .as_ref()
        .ok_or_else(|| "The Antigravity process has exited.".to_owned())?;
    rpc.request(method, params)
}

fn rpc_call_unlocked(
    rpc_slot: &Mutex<Option<Rpc>>,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let rx = rpc_request(rpc_slot, method, params)?;
    match rx.recv_timeout(timeout) {
        Ok(res) => res,
        Err(mpsc::RecvTimeoutError::Timeout) => Err(format!("{method} timed out.")),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err("The Antigravity process has exited.".into())
        }
    }
}

fn run_worker(
    rx: mpsc::Receiver<TurnOwned>,
    rpc: Arc<Mutex<Option<Rpc>>>,
    state: Arc<Mutex<SharedState>>,
    session_id: String,
    mut config: SessionConfig,
    supports_image: bool,
    mut pending_instructions: Option<String>,
) {
    while let Ok(turn) = rx.recv() {
        let started = Instant::now();
        {
            let mut st = lock(&state);
            if st.closing || st.exited {
                break;
            }
            st.turn_seq += 1;
            st.text_seq = 0;
            st.active_turn = true;
            st.interrupted = false;
            st.mode = turn.mode;
            st.last_cost_usd = None;
            st.tools.clear();
            st.emit(Event::Status {
                status: Status::Running,
            });
        }

        let outcome = execute_turn(
            &rpc,
            &state,
            &session_id,
            &mut config,
            supports_image,
            pending_instructions.take(),
            &turn,
        );

        let mut st = lock(&state);
        st.active_turn = false;
        let interrupted = st.interrupted;
        let cost_usd = st.last_cost_usd;
        if st.closing || st.exited {
            break;
        }
        match outcome {
            Ok((stop_reason, usage)) => {
                if stop_reason == "cancelled" {
                    st.emit(Event::Interrupted {
                        duration_ms: started.elapsed().as_millis() as u64,
                        usage,
                    });
                    st.emit(Event::Status {
                        status: Status::Idle,
                    });
                } else if stop_reason == "end_turn" {
                    st.emit(Event::Done {
                        duration_ms: started.elapsed().as_millis() as u64,
                        cost_usd: usage.as_ref().and_then(|u| u.cost_usd).or(cost_usd),
                        usage,
                    });
                    st.emit(Event::Status {
                        status: Status::Idle,
                    });
                } else {
                    st.emit(Event::Error {
                        message: format!("Antigravity stopped: {stop_reason}"),
                    });
                    st.emit(Event::Status {
                        status: Status::Error,
                    });
                }
            }
            Err(err) => {
                if interrupted {
                    st.emit(Event::Error {
                        message: "Antigravity cancellation could not be confirmed.".into(),
                    });
                    st.emit(Event::Status {
                        status: Status::Error,
                    });
                } else {
                    st.emit(Event::Error {
                        message: format!("Antigravity run failed: {}", format_auth_error(&err)),
                    });
                    st.emit(Event::Status {
                        status: Status::Error,
                    });
                }
            }
        }
    }
}

fn effort_to_value(effort: Effort, available: &[String]) -> Option<&'static str> {
    let candidates: &[&str] = match effort {
        Effort::Minimal => &["minimal", "low"],
        Effort::Low => &["low"],
        Effort::Medium => &["medium"],
        Effort::High => &["high"],
        Effort::Xhigh => &["xhigh", "high"],
        Effort::Max => &["max", "xhigh", "high"],
    };
    if available.is_empty() {
        Some(candidates[0])
    } else {
        candidates
            .iter()
            .copied()
            .find(|c| available.iter().any(|a| a == c))
    }
}

fn apply_config_refresh(config: &mut SessionConfig, updated: SessionConfig) {
    if updated.thought_config_id.is_some() {
        config.thought_config_id = updated.thought_config_id;
    }
    if !updated.thought_levels.is_empty() {
        config.thought_levels = updated.thought_levels;
    }
    if updated.thought_level.is_some() {
        config.thought_level = updated.thought_level;
    }
    if updated.mode_config_id.is_some() {
        config.mode_config_id = updated.mode_config_id;
    }
    if !updated.available_modes.is_empty() {
        config.available_modes = updated.available_modes;
    }
    if updated.current_mode.is_some() {
        config.current_mode = updated.current_mode;
    }
}

fn execute_turn(
    rpc: &Mutex<Option<Rpc>>,
    state: &Mutex<SharedState>,
    session_id: &str,
    config: &mut SessionConfig,
    supports_image: bool,
    instructions: Option<String>,
    turn: &TurnOwned,
) -> Result<(String, Option<TokenUsage>), String> {
    if let Some(wanted_model) = turn
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let variants = if config.thought_config_id.is_none() {
            level_variant_ids(wanted_model, turn.effort)
        } else {
            Vec::new()
        };
        let target = variants.first().map_or(wanted_model, String::as_str);
        if config.last_requested_model.as_deref() != Some(target)
            && config.model.as_deref() != Some(target)
        {
            let reported = if let Some(model_cfg_id) = config.model_config_id.clone() {
                let res = rpc_call_unlocked(
                    rpc,
                    "session/set_config_option",
                    json!({
                        "sessionId": session_id,
                        "configId": model_cfg_id,
                        "value": wanted_model,
                    }),
                    STARTUP_TIMEOUT,
                )?;
                let updated = parse_session_config(&res);
                let next_model = updated.model.clone();
                apply_config_refresh(config, updated);
                next_model.unwrap_or_else(|| wanted_model.to_owned())
            } else {
                let mut result = Err(String::new());
                for id in variants.iter().map(String::as_str).chain([wanted_model]) {
                    result = rpc_call_unlocked(
                        rpc,
                        "session/set_model",
                        json!({
                            "sessionId": session_id,
                            "modelId": id,
                        }),
                        STARTUP_TIMEOUT,
                    )
                    .map(|_| id.to_owned());
                    if result.is_ok() {
                        break;
                    }
                }
                result?
            };
            config.last_requested_model = Some(target.to_owned());
            if config.model.as_deref() != Some(reported.as_str()) {
                config.model = Some(reported.clone());
                lock(state).emit(Event::Session {
                    provider_session_id: session_id.to_owned(),
                    // Report the collapsed id the user picked, not the per-level variant.
                    model: Some(if variants.is_empty() {
                        reported
                    } else {
                        wanted_model.to_owned()
                    }),
                });
            }
        }
    }

    if let Some(effort) = turn.effort {
        if let Some(thought_cfg_id) = config.thought_config_id.as_deref() {
            if let Some(wanted) = effort_to_value(effort, &config.thought_levels) {
                if config.thought_level.as_deref() != Some(wanted) {
                    let _ = rpc_call_unlocked(
                        rpc,
                        "session/set_config_option",
                        json!({
                            "sessionId": session_id,
                            "configId": thought_cfg_id,
                            "value": wanted,
                        }),
                        STARTUP_TIMEOUT,
                    )?;
                    config.thought_level = Some(wanted.to_owned());
                }
            }
        }
    }

    let wanted_mode = match turn.mode {
        Mode::Plan => {
            if config.available_modes.iter().any(|m| m == "plan") {
                Some("plan")
            } else {
                None
            }
        }
        Mode::Chat => {
            if config.available_modes.iter().any(|m| m == "auto") {
                Some("auto")
            } else if config.available_modes.iter().any(|m| m == "accept-edits") {
                Some("accept-edits")
            } else if config.available_modes.iter().any(|m| m == "default") {
                Some("default")
            } else {
                None
            }
        }
    };
    let mut native_plan = turn.mode == Mode::Plan && wanted_mode == Some("plan");
    if let Some(mode_id) = wanted_mode {
        if config.current_mode.as_deref() != Some(mode_id) {
            let res = if !config.has_modes_object {
                if let Some(mode_cfg_id) = config.mode_config_id.as_deref() {
                    rpc_call_unlocked(
                        rpc,
                        "session/set_config_option",
                        json!({
                            "sessionId": session_id,
                            "configId": mode_cfg_id,
                            "value": mode_id,
                        }),
                        STARTUP_TIMEOUT,
                    )
                } else {
                    rpc_call_unlocked(
                        rpc,
                        "session/set_mode",
                        json!({
                            "sessionId": session_id,
                            "modeId": mode_id,
                        }),
                        STARTUP_TIMEOUT,
                    )
                }
            } else {
                rpc_call_unlocked(
                    rpc,
                    "session/set_mode",
                    json!({
                        "sessionId": session_id,
                        "modeId": mode_id,
                    }),
                    STARTUP_TIMEOUT,
                )
            };
            match res {
                Ok(_) => config.current_mode = Some(mode_id.to_owned()),
                Err(_) if turn.mode == Mode::Plan => native_plan = false,
                Err(e) => return Err(e),
            }
        }
    }

    let blocks = build_prompt_blocks(
        &turn.prompt,
        &turn.images,
        supports_image,
        instructions.as_deref(),
        turn.mode == Mode::Plan && !native_plan,
    )?;

    let res = rpc_call_unlocked(
        rpc,
        "session/prompt",
        json!({
            "sessionId": session_id,
            "prompt": blocks,
        }),
        TURN_TIMEOUT,
    )?;

    let stop_reason = res["stopReason"].as_str().unwrap_or("end_turn").to_owned();
    let usage = parse_turn_token_usage(&res["usage"]);
    Ok((stop_reason, usage))
}

fn supported_image_mime(raw: &str) -> Option<&'static str> {
    let base = raw.split(';').next().unwrap_or("").trim();
    if base.eq_ignore_ascii_case("image/png") {
        Some("image/png")
    } else if base.eq_ignore_ascii_case("image/jpeg") || base.eq_ignore_ascii_case("image/jpg") {
        Some("image/jpeg")
    } else if base.eq_ignore_ascii_case("image/gif") {
        Some("image/gif")
    } else if base.eq_ignore_ascii_case("image/webp") {
        Some("image/webp")
    } else if base.eq_ignore_ascii_case("image/bmp") {
        Some("image/bmp")
    } else {
        None
    }
}

fn build_prompt_blocks(
    prompt: &str,
    images: &[OwnedImage],
    supports_image: bool,
    instructions: Option<&str>,
    include_plan_note: bool,
) -> Result<Vec<Value>, String> {
    let mut text = String::new();
    if let Some(instr) = instructions.map(str::trim).filter(|s| !s.is_empty()) {
        text.push_str(instr);
        text.push_str("\n\n");
    }
    if include_plan_note {
        text.push_str(PLAN_NOTE);
        text.push_str("\n\n");
    }
    text.push_str(prompt);

    let mut image_blocks = Vec::new();
    for img in images {
        if supports_image {
            let bytes = fs::read(&img.path).map_err(|e| {
                format!(
                    "Could not read attached image '{}': {e}",
                    img.path.display()
                )
            })?;
            if bytes.len() <= MAX_IMAGE_BYTES {
                if let Some(mime) =
                    sniff_image_mime(&bytes).or_else(|| supported_image_mime(&img.mime))
                {
                    image_blocks.push(json!({
                        "type": "image",
                        "mimeType": mime,
                        "data": base64_encode(&bytes),
                    }));
                    continue;
                }
            }
        }
        return Err("Image unsupported by this provider or too large. Switch models or re-export a smaller PNG.".into());
    }

    let mut blocks = Vec::with_capacity(1 + image_blocks.len());
    if !text.is_empty() || image_blocks.is_empty() {
        blocks.push(json!({ "type": "text", "text": text }));
    }
    blocks.extend(image_blocks);
    Ok(blocks)
}

fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(b"BM") {
        Some("image/bmp")
    } else {
        None
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = *chunk.get(1).unwrap_or(&0) as usize;
        let b2 = *chunk.get(2).unwrap_or(&0) as usize;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[(n >> 18) & 63] as char);
        out.push(TABLE[(n >> 12) & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(n >> 6) & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[n & 63] as char
        } else {
            '='
        });
    }
    out
}

fn handle_incoming_request(
    state: &Mutex<SharedState>,
    peer: &Peer,
    id: Value,
    method: &str,
    params: &Value,
) {
    if method == "session/request_permission" {
        let mode = lock(state).mode;
        let response = permission_response(params, mode);
        let _ = peer.respond(id, response);
    } else {
        let _ = peer.fail(id, -32601, &format!("Unsupported method '{method}'"));
    }
}

fn permission_response(params: &Value, mode: Mode) -> Value {
    let kind = params["toolCall"]["kind"].as_str().unwrap_or("");
    let deny_in_plan = mode == Mode::Plan && matches!(kind, "edit" | "delete" | "move");
    let opts = params["options"].as_array();
    let find_kind = |wanted: &[&str]| -> Option<&str> {
        opts?.iter().find_map(|o| {
            let ok = o["kind"].as_str()?;
            if wanted.contains(&ok) {
                o["optionId"].as_str()
            } else {
                None
            }
        })
    };
    let picked = if deny_in_plan {
        find_kind(&["reject_once"])
    } else {
        find_kind(&["allow_once"])
    };
    match picked {
        Some(option_id) => json!({ "outcome": { "outcome": "selected", "optionId": option_id } }),
        None => json!({ "outcome": { "outcome": "cancelled" } }),
    }
}

fn handle_session_update(state: &Mutex<SharedState>, params: &Value) {
    let upd = &params["update"];
    let Some(kind) = upd["sessionUpdate"].as_str() else {
        return;
    };
    let mut st = lock(state);
    match kind {
        "agent_thought_chunk" => {
            if upd["content"]["type"].as_str() == Some("text") {
                if let Some(delta) = upd["content"]["text"].as_str().filter(|s| !s.is_empty()) {
                    let message_id = upd["messageId"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("a-thinking-{}", st.turn_seq));
                    st.emit(Event::Thinking {
                        message_id,
                        delta: delta.to_owned(),
                    });
                }
            }
        }
        "agent_message_chunk" => {
            if upd["content"]["type"].as_str() == Some("text") {
                if let Some(text) = upd["content"]["text"].as_str() {
                    if !text.is_empty() && !text.starts_with("[MODE_UPDATE]") {
                        let message_id = upd["messageId"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                            .unwrap_or_else(|| format!("a{}-{}", st.turn_seq, st.text_seq));
                        st.emit(Event::Text {
                            message_id,
                            delta: text.to_owned(),
                        });
                    }
                }
            }
        }
        "tool_call" | "tool_call_update" => {
            let Some(tool_id) = upd["toolCallId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return;
            };
            let is_new = !st.tools.contains_key(tool_id);
            if is_new {
                st.text_seq += 1;
            }
            let mapped_name = map_tool_name(upd);
            let parsed_input = extract_tool_input(upd);
            let output = extract_tool_output(upd);
            let status_str = upd["status"].as_str();

            let mut to_emit = Vec::new();
            {
                let entry = st.tools.entry(tool_id.to_owned()).or_default();
                if entry.name.is_empty() {
                    entry.name = mapped_name;
                } else if let Some(explicit) = upd["name"].as_str().filter(|s| !s.is_empty()) {
                    entry.name = normalize_tool_name(explicit);
                }
                if entry.input.is_null()
                    || (entry.input == json!({})
                        && !parsed_input.is_null()
                        && parsed_input != json!({}))
                {
                    entry.input = parsed_input;
                }
                if !entry.started {
                    entry.started = true;
                    to_emit.push(Event::Tool {
                        tool_use_id: tool_id.to_owned(),
                        name: entry.name.clone(),
                        input: entry.input.clone(),
                        state: ToolState::Started,
                        output: if matches!(status_str, Some("completed" | "failed" | "cancelled"))
                        {
                            None
                        } else {
                            output.clone()
                        },
                    });
                }
                match status_str {
                    Some("completed") if !entry.finished => {
                        entry.finished = true;
                        to_emit.push(Event::Tool {
                            tool_use_id: tool_id.to_owned(),
                            name: entry.name.clone(),
                            input: entry.input.clone(),
                            state: ToolState::Done,
                            output: Some(output.unwrap_or_default()),
                        });
                    }
                    Some("failed" | "cancelled") if !entry.finished => {
                        entry.finished = true;
                        to_emit.push(Event::Tool {
                            tool_use_id: tool_id.to_owned(),
                            name: entry.name.clone(),
                            input: entry.input.clone(),
                            state: ToolState::Error,
                            output: Some(output.unwrap_or_else(|| "Tool failed".into())),
                        });
                    }
                    _ if to_emit.is_empty() && !entry.finished && output.is_some() => {
                        to_emit.push(Event::Tool {
                            tool_use_id: tool_id.to_owned(),
                            name: entry.name.clone(),
                            input: entry.input.clone(),
                            state: ToolState::Started,
                            output,
                        });
                    }
                    _ => {}
                }
            }
            for ev in to_emit {
                st.emit(ev);
            }
        }
        "usage_update" => {
            if let Some(used) = upd["used"].as_u64() {
                st.emit(Event::Context {
                    used,
                    capacity: upd["size"].as_u64(),
                });
            }
            let cost = (upd["cost"]["currency"].as_str() == Some("USD"))
                .then(|| upd["cost"]["amount"].as_f64())
                .flatten()
                .filter(|c| *c >= 0.0);
            let mut usage =
                parse_turn_token_usage(upd.get("usage").unwrap_or(upd)).unwrap_or_default();
            usage.cost_usd = usage.cost_usd.or(cost);
            if usage.cost_usd.is_some() {
                st.last_cost_usd = usage.cost_usd;
            }
            if usage.has_tokens() || usage.cost_usd.is_some() {
                st.emit(Event::Tokens { usage });
            }
        }
        "config_option_update" => {
            if let Some(options) = upd["configOptions"].as_array() {
                for opt in options {
                    if (opt["id"].as_str() == Some("model")
                        || opt["category"].as_str() == Some("model"))
                        && opt["type"].as_str() == Some("select")
                    {
                        if let Some(model) = opt["currentValue"].as_str() {
                            let sid = st.session_id.clone();
                            if !sid.is_empty() {
                                st.emit(Event::Session {
                                    provider_session_id: sid,
                                    model: Some(model.to_owned()),
                                });
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

fn normalize_tool_name(raw: &str) -> String {
    match raw.trim() {
        "run_command" => "Bash".into(),
        "view_file" | "list_dir" => "Read".into(),
        "write_to_file"
        | "write_file"
        | "replace_file_content"
        | "multi_replace_file_content"
        | "sed_file" => "Edit".into(),
        "grep_search" | "find_by_name" => "Grep".into(),
        "read_url_content" => "WebFetch".into(),
        "search_web" => "WebSearch".into(),
        other => cap_chars(other, 60),
    }
}

fn map_tool_name(upd: &Value) -> String {
    if let Some(name) = upd["name"].as_str().filter(|s| !s.trim().is_empty()) {
        return normalize_tool_name(name);
    }
    if let Some(title) = upd["title"].as_str().map(str::trim) {
        let stripped = title
            .strip_prefix("Running ")
            .or_else(|| title.strip_prefix("Run "))
            .unwrap_or(title)
            .trim_end_matches('?');
        let mapped = normalize_tool_name(stripped);
        if mapped != cap_chars(stripped, 60) {
            return mapped;
        }
    }
    match upd["kind"].as_str().unwrap_or("") {
        "execute" => "Bash".into(),
        "read" => "Read".into(),
        "edit" | "delete" | "move" => "Edit".into(),
        "search" => "Grep".into(),
        "fetch" => "WebFetch".into(),
        "think" => "Think".into(),
        _ => upd["title"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| cap_chars(s, 60))
            .unwrap_or_else(|| "tool".into()),
    }
}

fn extract_tool_input(upd: &Value) -> Value {
    if let Some(raw) = upd.get("rawInput").filter(|v| !v.is_null()) {
        raw.clone()
    } else if let Some(title) = upd["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        json!({ "title": title })
    } else {
        json!({})
    }
}

fn extract_tool_output(upd: &Value) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(content) = upd["content"].as_array() {
        for entry in content {
            match entry["type"].as_str() {
                Some("content") => {
                    if entry["content"]["type"].as_str() == Some("text") {
                        if let Some(text) = entry["content"]["text"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            parts.push(text.to_owned());
                        }
                    }
                }
                Some("diff") => {
                    if let Some(diff) = super::acp_diff_text(entry) {
                        parts.push(diff);
                    }
                }
                _ => {}
            }
        }
    }
    if parts.is_empty() {
        let raw = &upd["rawOutput"];
        if let Some(s) = raw.as_str().filter(|s| !s.trim().is_empty()) {
            parts.push(s.to_owned());
        } else if let Some(obj) = raw.as_object() {
            for key in [
                "error",
                "error_message",
                "combinedOutput",
                "combined_output",
                "output",
                "stdout",
                "stderr",
                "content",
            ] {
                if let Some(s) = obj
                    .get(key)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    parts.push(s.to_owned());
                    break;
                }
            }
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(bound_tail(&parts.join("\n"), MAX_TOOL_OUTPUT_CHARS))
    }
}

fn parse_turn_token_usage(u: &Value) -> Option<TokenUsage> {
    let obj = u.as_object()?;
    let n = |keys: &[&str]| -> u64 {
        keys.iter()
            .find_map(|k| obj.get(*k).and_then(Value::as_u64))
            .unwrap_or(0)
    };
    let input = n(&["inputTokens", "input_tokens"]);
    let output = n(&["outputTokens", "output_tokens"]);
    let cache_read = n(&[
        "cacheReadTokens",
        "cachedReadTokens",
        "cache_read_tokens",
        "cached_read_tokens",
    ]);
    let cache_write = n(&[
        "cacheWriteTokens",
        "cachedWriteTokens",
        "cache_write_tokens",
        "cached_write_tokens",
    ]);
    let cost_usd = ["costUsd", "cost_usd"]
        .iter()
        .find_map(|k| obj.get(*k).and_then(Value::as_f64))
        .filter(|c| *c >= 0.0);
    if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 && cost_usd.is_none() {
        return None;
    }
    Some(TokenUsage {
        reasoning_tokens: None,
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        cost_usd,
    })
}

fn bound_tail(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_owned();
    }
    let start = text
        .char_indices()
        .nth(count - max_chars)
        .map_or(0, |(idx, _)| idx);
    format!("{TRUNCATED_PREFIX}{}", &text[start..])
}

fn cap_chars(text: &str, max_chars: usize) -> String {
    match text.char_indices().nth(max_chars) {
        Some((idx, _)) => text[..idx].to_owned(),
        None => text.to_owned(),
    }
}

fn run_oneshot(
    cli: &Path,
    args: &[&str],
    env: &[(String, String)],
    timeout: Duration,
) -> Result<(String, String), String> {
    let lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let lines_writer = Arc::clone(&lines);
    let (done_tx, done_rx) = mpsc::channel::<String>();
    let proc = Process::spawn(
        cli,
        args,
        None,
        env,
        move |line, _| {
            lock(&lines_writer).push(line.to_owned());
        },
        move |stderr| {
            let _ = done_tx.send(stderr);
        },
    )?;
    let stderr = match done_rx.recv_timeout(timeout) {
        Ok(err) => err,
        Err(_) => {
            drop(proc);
            return Err("Antigravity CLI timed out.".into());
        }
    };
    drop(proc);
    let stdout = lock(&lines).join("\n");
    Ok((stdout, stderr))
}

fn models(probe: &Probe) -> Result<Vec<ModelInfo>, String> {
    let env = build_env(&probe.env);
    if let Ok(list) = probe_models_via_acp(&probe.cli, &env) {
        if !list.is_empty() {
            return Ok(collapse_level_variants(list));
        }
    }
    let (stdout, stderr) = run_oneshot(&probe.cli, &["models"], &env, PROBE_TIMEOUT)?;
    let list = collapse_level_variants(parse_models_tsv(&stdout));
    if list.is_empty() {
        let msg = stderr.trim();
        return Err(if msg.is_empty() {
            "Antigravity listed no models.".into()
        } else {
            msg.to_owned()
        });
    }
    Ok(list)
}

fn probe_models_via_acp(cli: &Path, env: &[(String, String)]) -> Result<Vec<ModelInfo>, String> {
    let cwd = std::env::temp_dir();
    let rpc = Rpc::spawn(cli, &["acp"], Some(&cwd), env, |incoming, peer| {
        if let Incoming::Request { id, method, .. } = incoming {
            let _ = peer.fail(id, -32601, &format!("Unsupported method '{method}'"));
        }
    })?;
    rpc.call(
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
            "clientInfo": { "name": "xim3k-hub", "version": env!("CARGO_PKG_VERSION") }
        }),
        PROBE_TIMEOUT,
    )?;
    let setup = call_session_setup(
        &rpc,
        "session/new",
        json!({ "cwd": cwd.to_string_lossy(), "mcpServers": [] }),
        env,
        PROBE_TIMEOUT,
    )?;
    drop(rpc);
    Ok(parse_models_from_session_setup(&setup))
}

fn parse_models_from_session_setup(setup: &Value) -> Vec<ModelInfo> {
    let mut effort_levels = Vec::new();
    let mut model_rows: Vec<(String, String)> = Vec::new();

    if let Some(options) = setup["configOptions"].as_array() {
        for opt in options {
            if opt["type"].as_str() != Some("select") {
                continue;
            }
            let id = opt["id"].as_str().unwrap_or("");
            let cat = opt["category"].as_str().unwrap_or("");
            if id == "thought_level" || cat == "thought_level" {
                effort_levels = select_option_values(opt);
            } else if id == "model" || cat == "model" {
                if let Some(entries) = opt["options"].as_array() {
                    for entry in entries {
                        if let Some(val) = entry["value"].as_str().filter(|s| !s.trim().is_empty())
                        {
                            let name = entry["name"]
                                .as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or(val);
                            model_rows.push((val.to_owned(), name.to_owned()));
                        } else if let Some(nested) = entry["options"].as_array() {
                            for sub in nested {
                                if let Some(val) =
                                    sub["value"].as_str().filter(|s| !s.trim().is_empty())
                                {
                                    let name = sub["name"]
                                        .as_str()
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .unwrap_or(val);
                                    model_rows.push((val.to_owned(), name.to_owned()));
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if !model_rows.is_empty() {
        let mut seen = HashSet::new();
        return model_rows
            .into_iter()
            .filter(|(id, _)| seen.insert(id.clone()))
            .map(|(id, name)| ModelInfo {
                supports_images: None,
                id,
                name,
                description: String::new(),
                supports_effort: !effort_levels.is_empty(),
                effort_levels: effort_levels.clone(),
            })
            .collect();
    }

    let mut seen = HashSet::new();
    setup["models"]["availableModels"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    let id = m["modelId"].as_str()?.trim();
                    if id.is_empty() || !seen.insert(id.to_owned()) {
                        return None;
                    }
                    let name = m["name"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(id);
                    let description = m["description"]
                        .as_str()
                        .map(str::trim)
                        .unwrap_or("")
                        .to_owned();
                    Some(ModelInfo {
                        supports_images: None,
                        id: id.to_owned(),
                        name: name.to_owned(),
                        description,
                        supports_effort: false,
                        effort_levels: Vec::new(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

const LEVELS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// Thinking levels of each collapsed model, filled by `collapse_level_variants`.
static LEVEL_VARIANTS: Mutex<Vec<(String, Vec<String>)>> = Mutex::new(Vec::new());

fn split_level(id: &str) -> Option<(&str, &'static str)> {
    LEVELS.iter().find_map(|level| {
        let base = id.strip_suffix(level)?.strip_suffix('-')?;
        Some((base, *level))
    })
}

/// `agy` lists one model per thinking level (`gemini-4-hydrogen-high`, `-low`, ...).
/// Show them as a single model with selectable thinking levels instead.
fn collapse_level_variants(list: Vec<ModelInfo>) -> Vec<ModelInfo> {
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for model in list.iter().filter(|m| !m.supports_effort) {
        if let Some((base, _)) = split_level(&model.id) {
            *counts.entry(base).or_default() += 1;
        }
    }
    let grouped: HashSet<String> = counts
        .into_iter()
        .filter(|(_, n)| *n > 1)
        .map(|(base, _)| base.to_owned())
        .collect();
    if grouped.is_empty() {
        return list;
    }
    let mut out: Vec<ModelInfo> = Vec::with_capacity(list.len());
    let mut found: Vec<(String, Vec<String>)> = Vec::new();
    for model in list {
        let Some((base, level)) = split_level(&model.id)
            .filter(|(base, _)| !model.supports_effort && grouped.contains(*base))
        else {
            out.push(model);
            continue;
        };
        if let Some((_, levels)) = found.iter_mut().find(|(b, _)| b == base) {
            levels.push(level.to_owned());
            continue;
        }
        let name = model
            .name
            .strip_suffix(')')
            .and_then(|n| n.rsplit_once(" ("))
            .map_or(model.name.as_str(), |(n, _)| n)
            .to_owned();
        found.push((base.to_owned(), vec![level.to_owned()]));
        out.push(ModelInfo {
            supports_images: None,
            id: base.to_owned(),
            name,
            description: model.description,
            supports_effort: true,
            effort_levels: Vec::new(),
        });
    }
    for (base, levels) in &mut found {
        levels.sort_by_key(|l| LEVELS.iter().position(|x| x == l));
        if let Some(model) = out.iter_mut().find(|m| m.id == *base) {
            model.effort_levels = levels.clone();
        }
    }
    *LEVEL_VARIANTS
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = found;
    out
}

/// Concrete model ids to try for a collapsed model, best match first.
fn level_variant_ids(base: &str, effort: Option<Effort>) -> Vec<String> {
    if split_level(base).is_some() {
        return Vec::new();
    }
    let wish: &[&str] = match effort {
        Some(Effort::Minimal) => &["minimal", "low"],
        Some(Effort::Low) => &["low"],
        Some(Effort::Medium) => &["medium", "low"],
        Some(Effort::High) | None => &["high", "medium", "low"],
        Some(Effort::Xhigh) => &["xhigh", "high", "medium", "low"],
        Some(Effort::Max) => &["max", "xhigh", "high", "medium", "low"],
    };
    let variants = LEVEL_VARIANTS
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    let known = variants
        .iter()
        .find(|(b, _)| b == base)
        .map(|(_, levels)| levels);
    wish.iter()
        .filter(|level| known.is_none_or(|k| k.iter().any(|l| l == *level)))
        .map(|level| format!("{base}-{level}"))
        .collect()
}

fn parse_models_tsv(stdout: &str) -> Vec<ModelInfo> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in stdout.lines() {
        let Some((id, name)) = line.split_once('\t') else {
            continue;
        };
        let id = id.trim();
        if id.is_empty() || !seen.insert(id.to_owned()) {
            continue;
        }
        let name = name.trim();
        out.push(ModelInfo {
            supports_images: None,
            id: id.to_owned(),
            name: if name.is_empty() {
                id.to_owned()
            } else {
                name.to_owned()
            },
            description: String::new(),
            supports_effort: false,
            effort_levels: Vec::new(),
        });
    }
    out
}

const LEGACY_TOKEN: &str = "antigravity-oauth-token";
const UNIFIED_TOKEN: &str = "antigravity-oauth-token-unified";
const UNIFIED_SESSION: &str = "antigravity-oauth-token-unified-session";

fn active_token(profile: &Path) -> Option<PathBuf> {
    let unified = std::env::var("AGY_UNIFIED_LOGIN").unwrap_or_default();
    let allow_unified = matches!(
        unified.trim().to_ascii_lowercase().as_str(),
        "" | "1" | "true" | "on"
    );
    let dirs = [
        profile.join("antigravity-acp"),
        profile.join("antigravity-cli"),
    ];
    if allow_unified {
        if let Some(dir) = dirs.iter().find(|dir| dir.join(UNIFIED_SESSION).is_file()) {
            let token = dir.join(UNIFIED_TOKEN);
            return token.is_file().then_some(token);
        }
    }
    dirs.iter()
        .map(|dir| dir.join(LEGACY_TOKEN))
        .find(|token| token.is_file())
}

pub(in crate::agent) fn has_account_token(profile: &Path) -> bool {
    active_token(profile).is_some()
}

pub(in crate::agent) fn account_email(profile: Option<&Path>) -> Option<String> {
    let default_home;
    let profile = match profile {
        Some(profile) => profile,
        None => {
            default_home = dirs::home_dir()?.join(".gemini");
            &default_home
        }
    };
    let token = fs::read(active_token(profile)?).ok()?;
    let fields: Value = serde_json::from_slice(&token).ok()?;
    fields["id_token_email"].as_str().map(str::to_owned)
}

fn usage(probe: &Probe) -> Result<Limits, String> {
    let mut env = build_env(&probe.env);
    let work =
        tempfile::tempdir().map_err(|_| "Could not create an Antigravity quota directory.")?;
    // The quota command uses HOME/.gemini independently of the ACP profile.
    if let Some(profile) = env_val(&env, "GEMINI_HOME") {
        let Some(token) = active_token(Path::new(profile)) else {
            return Ok(Limits {
                unavailable: Some("Sign in with Google to see Antigravity limits.".into()),
                ..Default::default()
            });
        };
        let dir = work.path().join(".gemini").join("antigravity-cli");
        let file = token
            .file_name()
            .ok_or("Antigravity account token is unavailable.")?;
        fs::create_dir_all(&dir).map_err(|_| "Could not prepare the Antigravity quota profile.")?;
        fs::copy(&token, dir.join(file))
            .map_err(|_| "Could not prepare the Antigravity quota profile.")?;
        if file == UNIFIED_TOKEN {
            fs::write(dir.join(UNIFIED_SESSION), b"")
                .map_err(|_| "Could not select the Antigravity account.")?;
        }
        let home = work.path().to_string_lossy().into_owned();
        env.retain(|(key, _)| {
            !["HOME", "USERPROFILE"]
                .iter()
                .any(|name| key.eq_ignore_ascii_case(name))
        });
        env.push(("HOME".into(), home.clone()));
        env.push(("USERPROFILE".into(), home));
    }

    let log_file = work.path().join("agy.log");
    let log_file = log_file
        .to_str()
        .ok_or("Invalid Antigravity quota directory.")?;
    let (stdout, stderr) = run_oneshot(
        &probe.cli,
        &["--log-file", log_file, "usage", "--json"],
        &env,
        PROBE_TIMEOUT,
    )?;
    let text = stdout.trim();
    let diagnostic = format!("{text}\n{stderr}").to_ascii_lowercase();
    let unavailable = if diagnostic.contains("unexpected argument \"usage\"")
        || diagnostic.contains("unknown command \"usage\"")
    {
        Some("Update Antigravity to 1.5.22 or newer to see limits.")
    } else if diagnostic.contains("please sign in") {
        Some("Sign in with Google to see Antigravity limits.")
    } else {
        None
    };
    if let Some(message) = unavailable {
        return Ok(Limits {
            unavailable: Some(message.into()),
            ..Default::default()
        });
    }
    if text.is_empty()
        || serde_json::from_str::<Value>(text)
            .is_ok_and(|value| value["status"].as_str() != Some("SUCCESS"))
    {
        return Err("Antigravity could not read quota.".into());
    }
    Ok(parse_usage_output(text))
}

fn slug(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_dash = true;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_end_matches('-').to_owned()
}

#[allow(clippy::too_many_arguments)]
fn push_usage_bucket(
    windows: &mut Vec<UsageWindow>,
    seen: &mut HashSet<String>,
    group: &str,
    id: &str,
    window: &str,
    name: &str,
    used_percent: f64,
    reset_time: Option<&str>,
) {
    let base = if id.trim().is_empty() {
        slug(&format!("{group}-{window}"))
    } else {
        id.trim().to_owned()
    };
    let mut uid = base.clone();
    let mut suffix = 2u32;
    while !seen.insert(uid.clone()) {
        uid = format!("{base}-{suffix}");
        suffix += 1;
    }
    let (kind, window_label) = match window {
        "5h" => (WindowKind::Session, "5-hour"),
        "weekly" => (WindowKind::Weekly, "Weekly"),
        "monthly" => (WindowKind::Other, "Monthly"),
        _ => (
            WindowKind::Other,
            if name.trim().is_empty() {
                if window.trim().is_empty() {
                    "Quota"
                } else {
                    window.trim()
                }
            } else {
                name.trim()
            },
        ),
    };
    let group_clean = group.trim();
    let group_prefix = group_clean.strip_suffix(" Models").unwrap_or(group_clean);
    let prefix = if group_prefix.is_empty() {
        "Antigravity"
    } else {
        group_prefix
    };
    let resets_at = reset_time
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with("1970-01-01T00:00:00"))
        .map(str::to_owned);
    windows.push(UsageWindow {
        scope: Default::default(),
        duration_minutes: None,
        id: uid,
        kind,
        label: format!("{prefix} · {window_label}"),
        used_percent: used_percent.clamp(0.0, 100.0),
        resets_at,
    });
}

fn parse_usage_output(stdout: &str) -> Limits {
    let mut windows = Vec::new();
    let mut seen = HashSet::new();

    if let Ok(json) = serde_json::from_str::<Value>(stdout) {
        if json["status"].as_str() == Some("SUCCESS") {
            if let Some(groups) = json["command"]["data"]["groups"].as_array() {
                for g in groups {
                    let group_name = g["name"].as_str().unwrap_or("");
                    if let Some(buckets) = g["buckets"].as_array() {
                        for b in buckets {
                            let Some(remaining) =
                                b["remaining_fraction"].as_f64().filter(|f| f.is_finite())
                            else {
                                continue;
                            };
                            let used = (1.0 - remaining) * 100.0;
                            let id = b["id"].as_str().unwrap_or("");
                            let window = b["window"].as_str().unwrap_or("");
                            let name = b["name"].as_str().unwrap_or("");
                            let reset = b["reset_time"].as_str();
                            push_usage_bucket(
                                &mut windows,
                                &mut seen,
                                group_name,
                                id,
                                window,
                                name,
                                used,
                                reset,
                            );
                        }
                    }
                }
            }
        } else {
            return Limits {
                plan: None,
                windows: Vec::new(),
                unavailable: Some("Could not read Antigravity limits.".into()),
                ..Default::default()
            };
        }
    } else {
        for row in stdout.lines() {
            let mut cols = row.split('\t');
            let (Some(group), Some(name), Some(left), Some(reset)) =
                (cols.next(), cols.next(), cols.next(), cols.next())
            else {
                continue;
            };
            let lower = name.to_ascii_lowercase();
            let window = if lower.contains("five") || lower.contains("5h") || lower.contains("5-h")
            {
                "5h"
            } else if lower.contains("week") {
                "weekly"
            } else {
                name.trim()
            };
            let Ok(remaining_pct) = left.trim().trim_end_matches('%').parse::<f64>() else {
                continue;
            };
            if !remaining_pct.is_finite() {
                continue;
            }
            push_usage_bucket(
                &mut windows,
                &mut seen,
                group,
                "",
                window,
                name,
                100.0 - remaining_pct,
                Some(reset),
            );
        }
    }

    if windows.is_empty() {
        Limits {
            plan: None,
            windows,
            unavailable: Some("Antigravity did not return usable quota information.".into()),
            ..Default::default()
        }
    } else {
        windows.sort_by_key(|w| match w.kind {
            WindowKind::Session => 0u8,
            WindowKind::Weekly => 1,
            WindowKind::Other => 2,
        });
        Limits {
            plan: None,
            windows,
            unavailable: None,
            ..Default::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::adapter::McpEndpoint;
    use std::sync::Mutex as StdMutex;

    fn collect_emit() -> (crate::agent::adapter::Emit, Arc<StdMutex<Vec<Event>>>) {
        let log = Arc::new(StdMutex::new(Vec::new()));
        let copy = Arc::clone(&log);
        let emit = Arc::new(move |ev: Event| {
            copy.lock().unwrap().push(ev);
        });
        (emit, log)
    }

    #[test]
    fn driver_metadata_keeps_gemini_kind() {
        assert_eq!(DRIVER.kind, "gemini");
        assert_eq!(DRIVER.binaries, &["agy"]);
        assert_eq!(DRIVER.home_env, Some("GEMINI_HOME"));
        assert_eq!(DRIVER.login_args, &["acp", "--login"]);
    }

    #[test]
    fn parses_real_agy_usage_json() {
        let sample = r#"{
          "status": "SUCCESS",
          "command": {
            "name": "usage",
            "data": {
              "groups": [
                {
                  "name": "Gemini Models",
                  "buckets": [
                    {
                      "id": "gemini-weekly",
                      "name": "Weekly Limit Remaining",
                      "window": "weekly",
                      "remaining_fraction": 0.56,
                      "reset_time": "2026-12-14T17:52:09Z"
                    },
                    {
                      "id": "gemini-5h",
                      "name": "Five Hour Limit Remaining",
                      "window": "5h",
                      "remaining_fraction": 0.61,
                      "reset_time": "2026-12-10T01:48:23Z"
                    },
                    {
                      "id": "gemini-untouched",
                      "name": "Extra",
                      "window": "other",
                      "remaining_fraction": 1.0,
                      "reset_time": "1970-01-01T00:00:00Z"
                    }
                  ]
                }
              ]
            }
          }
        }"#;
        let limits = parse_usage_output(sample);
        assert!(limits.unavailable.is_none());
        assert_eq!(limits.windows.len(), 3);
        assert!(matches!(limits.windows[0].kind, WindowKind::Session));
        assert_eq!(limits.windows[0].label, "Gemini · 5-hour");
        assert!((limits.windows[0].used_percent - 39.0).abs() < 1e-6);
        assert_eq!(
            limits.windows[0].resets_at.as_deref(),
            Some("2026-12-10T01:48:23Z")
        );
        assert!(matches!(limits.windows[1].kind, WindowKind::Weekly));
        assert!((limits.windows[1].used_percent - 44.0).abs() < 1e-6);
        assert!(matches!(limits.windows[2].kind, WindowKind::Other));
        assert_eq!(limits.windows[2].resets_at, None);
    }

    #[test]
    fn parses_usage_tsv_fallback() {
        let tsv = "Gemini Models\tFive Hour Limit Remaining\t75%\t2026-12-10T01:48:23Z\n\
                   Gemini Models\tWeekly Limit Remaining\t50%\t2026-12-14T17:52:09Z\n";
        let limits = parse_usage_output(tsv);
        assert_eq!(limits.windows.len(), 2);
        assert!(matches!(limits.windows[0].kind, WindowKind::Session));
        assert!((limits.windows[0].used_percent - 25.0).abs() < 1e-6);
        assert!(matches!(limits.windows[1].kind, WindowKind::Weekly));
        assert!((limits.windows[1].used_percent - 50.0).abs() < 1e-6);
    }

    #[test]
    fn parses_models_and_thinking_levels_from_session_setup() {
        let setup = json!({
            "sessionId": "s1",
            "models": {
                "availableModels": [
                    { "modelId": "gemini-4-hydrogen-high", "name": "Gemini 4 Hydrogen (High)" }
                ],
                "currentModelId": "gemini-4-hydrogen-high"
            },
            "configOptions": [
                {
                    "id": "model",
                    "category": "model",
                    "type": "select",
                    "currentValue": "gemini-4-hydrogen",
                    "options": [
                        { "value": "gemini-4-hydrogen", "name": "Gemini 4 Hydrogen" }
                    ]
                },
                {
                    "id": "thought_level",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": "high",
                    "options": [
                        { "value": "low", "name": "Low" },
                        { "value": "medium", "name": "Medium" },
                        { "value": "high", "name": "High" },
                        { "value": "xhigh", "name": "Extra" }
                    ]
                }
            ]
        });
        let models = parse_models_from_session_setup(&setup);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gemini-4-hydrogen");
        assert!(models[0].supports_effort);
        assert_eq!(
            models[0].effort_levels,
            vec!["low", "medium", "high", "xhigh"]
        );
    }

    #[test]
    fn collapses_thinking_level_variants_into_one_model() {
        let out = "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\ngemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\nsolo-high\tSolo\n";
        let models = collapse_level_variants(parse_models_tsv(out));
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gemini-4-hydrogen");
        assert_eq!(models[0].name, "Gemini 4 Hydrogen");
        assert!(models[0].supports_effort);
        assert_eq!(
            models[0].effort_levels,
            ["low", "medium", "high", "xhigh"].map(String::from)
        );
        assert_eq!(models[1].id, "solo-high");
        assert_eq!(
            level_variant_ids("gemini-4-hydrogen", Some(Effort::Max)),
            [
                "gemini-4-hydrogen-xhigh",
                "gemini-4-hydrogen-high",
                "gemini-4-hydrogen-medium",
                "gemini-4-hydrogen-low"
            ]
        );
        assert!(level_variant_ids("solo-high", None).is_empty());
    }

    #[test]
    fn parses_models_tsv_fallback() {
        let out = "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n";
        let models = parse_models_tsv(out);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gemini-4-hydrogen-high");
        assert_eq!(models[1].name, "Gemini 4 Hydrogen (Low)");
    }

    #[test]
    fn maps_acp_session_updates_to_events() {
        let (emit, log) = collect_emit();
        let state = Arc::new(Mutex::new(SharedState {
            emit,
            session_id: "s-1".into(),
            turn_seq: 1,
            text_seq: 0,
            active_turn: true,
            interrupted: false,
            closing: false,
            exited: false,
            mode: Mode::Chat,
            last_cost_usd: None,
            tools: HashMap::new(),
        }));

        handle_session_update(
            &state,
            &json!({ "update": { "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "thinking..." } } }),
        );
        handle_session_update(
            &state,
            &json!({ "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Hello" } } }),
        );
        handle_session_update(
            &state,
            &json!({
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "tc-1",
                    "kind": "execute",
                    "title": "Run run_command",
                    "status": "in_progress",
                    "rawInput": { "CommandLine": "dir" }
                }
            }),
        );
        handle_session_update(
            &state,
            &json!({
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "tc-1",
                    "status": "completed",
                    "content": [
                        { "type": "content", "content": { "type": "text", "text": "ok" } },
                        { "type": "diff", "path": "src/main.rs", "oldText": "old", "newText": "new" }
                    ]
                }
            }),
        );
        handle_session_update(
            &state,
            &json!({ "update": { "sessionUpdate": "usage_update", "used": 100, "size": 1000, "cost": { "amount": 0.02, "currency": "USD" } } }),
        );

        let events = log.lock().unwrap();
        assert_eq!(events.len(), 6);
        assert!(matches!(&events[0], Event::Thinking { message_id, delta }
            if message_id == "a-thinking-1" && delta == "thinking..."));
        let events = &events[1..];
        match &events[0] {
            Event::Text { message_id, delta } => {
                assert_eq!(message_id, "a1-0");
                assert_eq!(delta, "Hello");
            }
            _ => panic!("expected text event"),
        }
        match &events[1] {
            Event::Tool {
                tool_use_id,
                name,
                state,
                ..
            } => {
                assert_eq!(tool_use_id, "tc-1");
                assert_eq!(name, "Bash");
                assert_eq!(*state, ToolState::Started);
            }
            _ => panic!("expected tool started event"),
        }
        match &events[2] {
            Event::Tool {
                tool_use_id,
                state,
                output,
                ..
            } => {
                assert_eq!(tool_use_id, "tc-1");
                assert_eq!(*state, ToolState::Done);
                assert_eq!(output.as_deref(), Some("ok\ndiff src/main.rs\n-old\n+new"));
            }
            _ => panic!("expected tool done event"),
        }
        assert!(matches!(
            &events[3],
            Event::Context {
                used: 100,
                capacity: Some(1000)
            }
        ));
        assert!(matches!(&events[4], Event::Tokens { usage }
            if !usage.has_tokens() && usage.cost_usd == Some(0.02)));
        assert_eq!(lock(&state).last_cost_usd, Some(0.02));
    }

    #[test]
    fn builds_mcp_instructions_and_images_by_path() {
        let dir = tempfile::tempdir().unwrap();
        let img_path = dir.path().join("shot.png");
        fs::write(
            &img_path,
            [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3],
        )
        .unwrap();
        let svg_path = dir.path().join("vector.svg");
        fs::write(&svg_path, b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>").unwrap();

        let ep = McpEndpoint {
            name: "xim3k-agents",
            url: "http://127.0.0.1:9999/mcp".into(),
            token: "tok".into(),
        };
        let params = build_session_params(
            dir.path(),
            Some(&ep),
            Some("Use sub-agents"),
            true,
            Some("conv-1"),
        );
        assert_eq!(params["sessionId"], "conv-1");
        assert_eq!(params["mcpServers"][0]["type"], "http");
        assert_eq!(params["mcpServers"][0]["headers"][0]["value"], "Bearer tok");
        assert_eq!(
            params["_meta"]["antigravity"]["systemPrompt"]["append"],
            "Use sub-agents"
        );

        let blocks = build_prompt_blocks(
            "inspect",
            &[OwnedImage {
                mime: "image/png".into(),
                path: img_path.clone(),
            }],
            true,
            None,
            true,
        )
        .unwrap();
        assert_eq!(blocks.len(), 2);
        assert!(blocks[0]["text"].as_str().unwrap().contains("Plan mode"));
        assert_eq!(blocks[1]["type"], "image");
        assert_eq!(blocks[1]["mimeType"], "image/png");
        assert!(!blocks[1]["data"].as_str().unwrap().is_empty());

        let fallback = build_prompt_blocks(
            "inspect",
            &[OwnedImage {
                mime: "image/png".into(),
                path: img_path.clone(),
            }],
            false,
            None,
            false,
        )
        .unwrap_err();
        assert!(fallback.contains("Image unsupported"));

        let unsupported = build_prompt_blocks(
            "inspect",
            &[OwnedImage {
                mime: "image/svg+xml".into(),
                path: svg_path.clone(),
            }],
            true,
            None,
            false,
        )
        .unwrap_err();
        assert!(unsupported.contains("Image unsupported"));
    }

    #[test]
    fn parses_session_config_ids_and_effort_fallbacks() {
        let setup = json!({
            "configOptions": [
                {
                    "id": "model_select",
                    "category": "model",
                    "type": "select",
                    "currentValue": "gemini-4-hydrogen",
                    "options": [{ "value": "gemini-4-hydrogen", "name": "Hydrogen" }]
                },
                {
                    "id": "thinking_level",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": "medium",
                    "options": [
                        { "value": "low", "name": "Low" },
                        { "value": "medium", "name": "Medium" },
                        { "value": "high", "name": "High" }
                    ]
                },
                {
                    "id": "session_mode",
                    "category": "mode",
                    "type": "select",
                    "currentValue": "auto",
                    "options": [
                        { "value": "auto", "name": "Auto" },
                        { "value": "plan", "name": "Plan" }
                    ]
                }
            ]
        });
        let cfg = parse_session_config(&setup);
        assert_eq!(cfg.model_config_id.as_deref(), Some("model_select"));
        assert_eq!(cfg.thought_config_id.as_deref(), Some("thinking_level"));
        assert_eq!(cfg.mode_config_id.as_deref(), Some("session_mode"));
        assert!(!cfg.has_modes_object);
        assert_eq!(cfg.available_modes, vec!["auto", "plan"]);
        assert_eq!(cfg.current_mode.as_deref(), Some("auto"));
        assert_eq!(
            effort_to_value(Effort::Xhigh, &cfg.thought_levels),
            Some("high")
        );
        assert_eq!(
            effort_to_value(Effort::Max, &cfg.thought_levels),
            Some("high")
        );
        assert_eq!(
            effort_to_value(Effort::Low, &cfg.thought_levels),
            Some("low")
        );
    }

    #[test]
    fn parses_acp_token_usage_variants() {
        let usage = parse_turn_token_usage(&json!({
            "inputTokens": 120,
            "outputTokens": 45,
            "cachedReadTokens": 80,
            "cachedWriteTokens": 15,
            "costUsd": 0.0125
        }))
        .expect("token usage");
        assert_eq!(usage.input_tokens, 120);
        assert_eq!(usage.output_tokens, 45);
        assert_eq!(usage.cache_read_tokens, 80);
        assert_eq!(usage.cache_write_tokens, 15);
        assert_eq!(usage.cost_usd, Some(0.0125));
    }

    #[test]
    fn sanitizes_env_and_detects_api_auth() {
        let env = build_env(&[
            (
                "chrome_crashpad_pipe_name".into(),
                "\\\\.\\pipe\\crash".into(),
            ),
            ("GEMINI_HOME".into(), "   ".into()),
            ("GOOGLE_API_KEY".into(), "gk-123".into()),
        ]);
        assert!(!env
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("CHROME_CRASHPAD_PIPE_NAME")));
        assert!(!env.iter().any(|(k, _)| k == "AGY_ACP_FORCE_FILE_STORAGE"));

        let env_gemini = build_env(&[
            ("GEMINI_HOME".into(), "C:\\profile".into()),
            ("GEMINI_API_KEY".into(), "gem-123".into()),
        ]);
        assert!(env_gemini
            .iter()
            .any(|(k, v)| k == "AGY_ACP_FORCE_FILE_STORAGE" && v == "1"));
    }

    #[test]
    fn process_closed_emits_expected_lifecycle_events() {
        let make_state = |active_turn: bool, interrupted: bool, closing: bool| {
            let (emit, log) = collect_emit();
            let state = Arc::new(Mutex::new(SharedState {
                emit,
                session_id: "s-1".into(),
                turn_seq: 1,
                text_seq: 0,
                active_turn,
                interrupted,
                closing,
                exited: false,
                mode: Mode::Chat,
                last_cost_usd: Some(0.05),
                tools: HashMap::new(),
            }));
            (state, log)
        };

        // Unexpected exit during active turn emits Error, Status::Error, Exited.
        let (st1, log1) = make_state(true, false, false);
        handle_process_closed(&st1, "fatal crash");
        let ev1 = log1.lock().unwrap();
        assert_eq!(ev1.len(), 3);
        assert!(matches!(&ev1[0], Event::Error { message } if message.contains("fatal crash")));
        assert!(matches!(
            ev1[1],
            Event::Status {
                status: Status::Error
            }
        ));
        assert!(matches!(ev1[2], Event::Exited));

        // Process exit alone cannot confirm a cancellation.
        let (st2, log2) = make_state(true, true, false);
        handle_process_closed(&st2, "");
        let ev2 = log2.lock().unwrap();
        assert_eq!(ev2.len(), 3);
        assert!(
            matches!(&ev2[0], Event::Error { message } if message.contains("before confirming"))
        );
        assert!(matches!(
            ev2[1],
            Event::Status {
                status: Status::Error
            }
        ));
        assert!(matches!(ev2[2], Event::Exited));

        // Idle exit emits Exited only.
        let (st3, log3) = make_state(false, false, false);
        handle_process_closed(&st3, "");
        let ev3 = log3.lock().unwrap();
        assert_eq!(ev3.len(), 1);
        assert!(matches!(ev3[0], Event::Exited));

        // Closing (Drop) emits nothing.
        let (st4, log4) = make_state(true, false, true);
        handle_process_closed(&st4, "ignored");
        assert!(log4.lock().unwrap().is_empty());
    }

    #[test]
    fn permission_response_respects_plan_mode_for_edits() {
        let req = json!({
            "toolCall": { "kind": "edit" },
            "options": [
                { "optionId": "allow-1", "kind": "allow_once" },
                { "optionId": "deny-1", "kind": "reject_once" }
            ]
        });
        assert_eq!(
            permission_response(&req, Mode::Chat)["outcome"]["optionId"],
            "allow-1"
        );
        assert_eq!(
            permission_response(&req, Mode::Plan)["outcome"]["optionId"],
            "deny-1"
        );
    }

    #[test]
    fn smoke_real_agy_probe_when_installed() {
        let cli = PathBuf::from(std::env::var("LOCALAPPDATA").unwrap_or_default())
            .join("agy")
            .join("bin")
            .join("agy.exe");
        if !cli.is_file() {
            return;
        }
        let probe = Probe {
            cli,
            env: Vec::new(),
        };
        let list = models(&probe).expect("agy models should succeed");
        assert!(!list.is_empty());
        let lim = usage(&probe).expect("agy usage should succeed");
        assert!(
            lim.unavailable.is_none()
                || !lim.windows.is_empty()
                || lim.unavailable.as_deref()
                    == Some("Update Antigravity to 1.5.22 or newer to see limits.")
        );
    }
}
