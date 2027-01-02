//! OpenCode driver, ported from T3 Code's `packages/provider-opencode` (MIT).
use crate::{
    agent::{
        adapter::{
            Adapter, Driver, Event, Image, Launch, McpEndpoint, Probe, TokenUsage, ToolState, Turn,
        },
        process::Process,
        Effort, Mode, ModelInfo, Status,
    },
    usage::{Limits, UsageWindow, WindowKind},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::blocking::Client;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, BufReader},
    net::{Ipv4Addr, TcpListener},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, PoisonError,
    },
    time::{Duration, Instant},
};
use uuid::Uuid;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const MODELS_STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const OPENCODE_USERNAME: &str = "opencode";
const GO_USAGE_URL: &str = "https://opencode.ai/zen/go/v1/usage";

pub const DRIVER: Driver = Driver {
    kind: "opencode",
    label: "OpenCode",
    binaries: &["opencode"],
    home_env: None,
    login_args: &["auth", "login"],
    open,
    models,
    usage,
};

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn env_key_eq(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn env_var(env: &[(String, String)], key: &str) -> Option<String> {
    env.iter()
        .rev()
        .find(|(k, _)| env_key_eq(k, key))
        .map(|(_, v)| v.clone())
        .or_else(|| std::env::var(key).ok())
}

fn build_http_client(timeout: Option<Duration>) -> Result<Client, String> {
    let mut builder = Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(10));
    if let Some(t) = timeout {
        builder = builder.timeout(t);
    }
    builder
        .build()
        .map_err(|e| format!("Could not build OpenCode HTTP client: {e}"))
}

fn basic_auth_header(password: &str) -> String {
    let raw = format!("{OPENCODE_USERNAME}:{password}");
    format!("Basic {}", STANDARD.encode(raw.as_bytes()))
}

fn pick_loopback_port() -> Result<u16, String> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .map_err(|e| format!("Could not bind loopback port for OpenCode: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Could not read loopback port for OpenCode: {e}"))?
        .port();
    Ok(port)
}

fn parse_server_url_line(line: &str) -> Option<String> {
    let lower = line.to_ascii_lowercase();
    let idx = lower.find("server listening on")?;
    let rest = line[idx + "server listening on".len()..].trim_start();
    let token = rest.split_whitespace().next()?;
    if token.starts_with("http://") || token.starts_with("https://") {
        Some(token.trim_end_matches('/').to_string())
    } else {
        None
    }
}

#[cfg(test)]
fn parse_server_url_from_output(output: &str) -> Option<String> {
    // Only newline-terminated lines are complete; a trailing fragment may cut mid-URL.
    let mut lines = output.split('\n').peekable();
    while let Some(line) = lines.next() {
        if lines.peek().is_none() {
            break;
        }
        if let Some(url) = parse_server_url_line(line.trim_end_matches('\r')) {
            return Some(url);
        }
    }
    None
}

struct ServerHandle {
    base_url: String,
    auth: String,
    _process: Process,
}

fn start_server(
    cli: &Path,
    cwd: Option<&Path>,
    env: &[(String, String)],
    timeout: Duration,
    on_unexpected_exit: impl FnOnce(String) + Send + 'static,
) -> Result<ServerHandle, String> {
    let port = pick_loopback_port()?;
    let password = env_var(env, "OPENCODE_PASSWORD")
        .or_else(|| env_var(env, "OPENCODE_SERVER_PASSWORD"))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let auth = basic_auth_header(&password);

    let mut child_env: Vec<(String, String)> = env
        .iter()
        .filter(|(k, _)| {
            !env_key_eq(k, "OPENCODE_SERVER_PASSWORD") && !env_key_eq(k, "OPENCODE_PASSWORD")
        })
        .cloned()
        .collect();
    child_env.push(("OPENCODE_SERVER_PASSWORD".into(), password.clone()));
    child_env.push(("OPENCODE_PASSWORD".into(), password));
    if env_var(env, "OPENCODE_CONFIG_CONTENT").is_none() {
        child_env.push(("OPENCODE_CONFIG_CONTENT".into(), "{}".into()));
    }

    let port_arg = format!("--port={port}");
    let args = ["serve", "--hostname=127.0.0.1", &port_arg];
    let (ready_tx, ready_rx) = mpsc::channel::<Result<String, String>>();
    let exit_tx = ready_tx.clone();
    let started = Arc::new(AtomicBool::new(false));
    let started_exit = Arc::clone(&started);

    let process = Process::spawn(
        cli,
        &args,
        cwd,
        &child_env,
        move |line, _| {
            if !started.load(Ordering::Acquire) {
                if let Some(url) = parse_server_url_line(line) {
                    started.store(true, Ordering::Release);
                    let _ = ready_tx.send(Ok(url));
                }
            }
        },
        move |stderr| {
            if !started_exit.load(Ordering::Acquire) {
                let tail = stderr.trim();
                let msg = if tail.is_empty() {
                    "OpenCode server exited before startup completed.".into()
                } else {
                    format!("OpenCode server exited before startup completed: {tail}")
                };
                let _ = exit_tx.send(Err(msg));
            } else {
                on_unexpected_exit(stderr);
            }
        },
    )?;

    let base_url = match ready_rx.recv_timeout(timeout) {
        Ok(Ok(url)) => url,
        Ok(Err(err)) => return Err(err),
        Err(_) => {
            return Err(format!(
                "Timed out waiting for OpenCode server after {}s.",
                timeout.as_secs()
            ))
        }
    };

    let client = build_http_client(Some(PROBE_TIMEOUT))?;
    verify_health(&client, &base_url, &auth)?;

    Ok(ServerHandle {
        base_url,
        auth,
        _process: process,
    })
}

fn verify_health(client: &Client, base_url: &str, auth: &str) -> Result<(), String> {
    let url = format!("{base_url}/global/health");
    let resp = client
        .get(&url)
        .header("Authorization", auth)
        .send()
        .map_err(|e| format!("Could not reach OpenCode server health endpoint: {e}"))?;
    let status = resp.status();
    if status.as_u16() == 401 {
        return Err("OpenCode server rejected authentication.".into());
    }
    if !status.is_success() {
        return Err(format!(
            "OpenCode server health check returned HTTP {status}."
        ));
    }
    let body: Value = resp
        .json()
        .map_err(|e| format!("OpenCode server returned invalid health JSON: {e}"))?;
    if body["healthy"].as_bool() != Some(true) {
        return Err("OpenCode server reported unhealthy status.".into());
    }
    Ok(())
}

fn send_json(
    client: &Client,
    method: reqwest::Method,
    url: &str,
    auth: &str,
    directory: Option<&str>,
    body: Option<&Value>,
) -> Result<Value, String> {
    let mut req = client.request(method, url).header("Authorization", auth);
    if let Some(dir) = directory {
        req = req.query(&[("directory", dir)]);
    }
    if let Some(payload) = body {
        req = req.json(payload);
    }
    let resp = req
        .send()
        .map_err(|e| format!("OpenCode HTTP request failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().unwrap_or_default();
        let detail = text.trim();
        return Err(if detail.is_empty() {
            format!("OpenCode returned HTTP {status}.")
        } else {
            format!("OpenCode returned HTTP {status}: {detail}")
        });
    }
    let text = resp.text().unwrap_or_default();
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&text).map_err(|e| format!("Invalid JSON from OpenCode: {e}"))
}

fn session_permissions(mode: Mode) -> Value {
    match mode {
        Mode::Chat => json!([
            { "permission": "*", "pattern": "*", "action": "allow" },
            { "permission": "external_directory", "pattern": "*", "action": "allow" }
        ]),
        Mode::Plan => json!([
            { "permission": "*", "pattern": "*", "action": "allow" },
            { "permission": "external_directory", "pattern": "*", "action": "allow" },
            { "permission": "edit", "pattern": "*", "action": "deny" },
            { "permission": "write", "pattern": "*", "action": "deny" },
            { "permission": "patch", "pattern": "*", "action": "deny" },
            { "permission": "multiedit", "pattern": "*", "action": "deny" },
            { "permission": "bash", "pattern": "*", "action": "deny" }
        ]),
    }
}

fn sync_session_permissions(
    client: &Client,
    base_url: &str,
    auth: &str,
    directory: &str,
    session_id: &str,
    mode: Mode,
) -> Result<(), String> {
    let url = format!("{base_url}/session/{session_id}");
    send_json(
        client,
        reqwest::Method::PATCH,
        &url,
        auth,
        Some(directory),
        Some(&json!({ "permission": session_permissions(mode) })),
    )?;
    Ok(())
}

fn register_mcp(
    client: &Client,
    base_url: &str,
    auth: &str,
    directory: &str,
    mcp: &McpEndpoint,
) -> Result<(), String> {
    let url = format!("{base_url}/mcp");
    let body = json!({
        "name": mcp.name,
        "config": {
            "type": "remote",
            "url": mcp.url,
            "headers": {
                "Authorization": format!("Bearer {}", mcp.token)
            },
            "oauth": false
        }
    });
    send_json(
        client,
        reqwest::Method::POST,
        &url,
        auth,
        Some(directory),
        Some(&body),
    )?;
    Ok(())
}

fn create_or_resume_session(
    client: &Client,
    base_url: &str,
    auth: &str,
    directory: &str,
    resume: Option<&str>,
) -> Result<String, String> {
    let permission = session_permissions(Mode::Chat);
    if let Some(session_id) = resume.map(str::trim).filter(|s| !s.is_empty()) {
        let url = format!("{base_url}/session/{session_id}");
        let info = send_json(
            client,
            reqwest::Method::GET,
            &url,
            auth,
            Some(directory),
            None,
        )?;
        let resolved_id = info["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(session_id)
            .to_string();
        // Best-effort policy sync so resumed sessions auto-allow permissions.
        let _ = send_json(
            client,
            reqwest::Method::PATCH,
            &url,
            auth,
            Some(directory),
            Some(&json!({ "permission": permission })),
        );
        return Ok(resolved_id);
    }

    let url = format!("{base_url}/session");
    let created = send_json(
        client,
        reqwest::Method::POST,
        &url,
        auth,
        Some(directory),
        Some(&json!({ "permission": permission })),
    )?;
    created["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "OpenCode session.create returned no session id.".into())
}

#[derive(Clone, Copy, PartialEq)]
enum PartKind {
    Text,
    Reasoning,
    Other,
}

#[derive(Default)]
struct ToolTracking {
    started: bool,
    finished: bool,
}

struct TurnState {
    active: bool,
    aborted: bool,
    mode: Mode,
    started_at: Option<Instant>,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
    cost_usd: Option<f64>,
    has_usage: bool,
    counted_steps: HashSet<String>,
    context_overflow: Option<String>,
    last_reported_model: Option<String>,
    message_roles: HashMap<String, String>,
    part_kinds: HashMap<String, PartKind>,
    part_texts: HashMap<String, String>,
    tools: HashMap<String, ToolTracking>,
}

impl Default for TurnState {
    fn default() -> Self {
        Self {
            active: false,
            aborted: false,
            mode: Mode::Chat,
            started_at: None,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            cost_usd: None,
            has_usage: false,
            counted_steps: HashSet::new(),
            context_overflow: None,
            last_reported_model: None,
            message_roles: HashMap::new(),
            part_kinds: HashMap::new(),
            part_texts: HashMap::new(),
            tools: HashMap::new(),
        }
    }
}

impl TurnState {
    fn begin_turn(&mut self, mode: Mode) {
        self.active = true;
        self.aborted = false;
        self.mode = mode;
        self.started_at = Some(Instant::now());
        self.input_tokens = 0;
        self.output_tokens = 0;
        self.cache_read_tokens = 0;
        self.cache_write_tokens = 0;
        self.cost_usd = None;
        self.has_usage = false;
        self.context_overflow = None;
        self.tools.clear();
    }

    fn token_usage(&self) -> Option<TokenUsage> {
        self.has_usage.then_some(TokenUsage {
            reasoning_tokens: None,
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            cache_read_tokens: self.cache_read_tokens,
            cache_write_tokens: self.cache_write_tokens,
            cost_usd: self.cost_usd,
        })
    }

    fn take_done(&mut self) -> Option<Event> {
        if !self.active {
            return None;
        }
        self.active = false;
        let duration_ms = self
            .started_at
            .take()
            .map_or(0, |t| t.elapsed().as_millis() as u64);
        let usage = self.token_usage();
        Some(Event::Done {
            duration_ms,
            cost_usd: self.cost_usd,
            usage,
        })
    }
}

struct StreamContext {
    session_id: String,
    base_url: String,
    auth: String,
    directory: String,
    client: Client,
    emit: crate::agent::adapter::Emit,
    state: Arc<Mutex<TurnState>>,
    closed: Arc<AtomicBool>,
    exited: Arc<AtomicBool>,
}

fn open_code_command_failed(tool_name: &str, metadata: &Value) -> bool {
    let lower = tool_name.to_ascii_lowercase();
    if !lower.contains("bash") && !lower.contains("shell") {
        return false;
    }
    let exit = metadata
        .get("exit")
        .or_else(|| metadata.get("exitCode"))
        .and_then(Value::as_i64);
    matches!(exit, Some(code) if code != 0)
}

fn readable_error_message(error: &Value) -> String {
    if error.is_null() {
        return "OpenCode session failed without an error payload.".into();
    }
    let data = &error["data"];
    let message = data["message"].as_str().map(str::trim).unwrap_or("");
    if !message.is_empty() && !message.eq_ignore_ascii_case("<none>") {
        return message.into();
    }
    let status_code = data["statusCode"].as_u64();
    if let Some(body) = data["responseBody"].as_str() {
        if let Some(title) = extract_html_title(body) {
            return match status_code {
                Some(code) => format!("{title} (HTTP {code})."),
                None => title,
            };
        }
    }
    if let Some(code) = status_code {
        return format!("The model provider failed the request (HTTP {code}).");
    }
    error["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("OpenCode session failed.")
        .into()
}

fn extract_html_title(body: &str) -> Option<String> {
    let lower = body.to_ascii_lowercase();
    let start_tag = lower.find("<title")?;
    let after_open = &body[start_tag..];
    let gt = after_open.find('>')?;
    let rest = &after_open[gt + 1..];
    let end = rest.to_ascii_lowercase().find("</title>")?;
    let title: String = rest[..end].split_whitespace().collect::<Vec<_>>().join(" ");
    (!title.is_empty()).then_some(title)
}

fn accumulate_tokens(st: &mut TurnState, step_id: Option<&str>, tokens: &Value, cost: Option<f64>) {
    if let Some(id) = step_id {
        if !st.counted_steps.insert(id.into()) {
            return;
        }
    }
    let input = tokens["input"].as_u64().unwrap_or(0);
    let output = tokens["output"].as_u64().unwrap_or(0);
    let reasoning = tokens["reasoning"].as_u64().unwrap_or(0);
    let cache_read = tokens["cache"]["read"].as_u64().unwrap_or(0);
    let cache_write = tokens["cache"]["write"].as_u64().unwrap_or(0);
    if input > 0 || output > 0 || reasoning > 0 || cache_read > 0 || cache_write > 0 {
        st.has_usage = true;
        st.input_tokens += input;
        st.output_tokens += output + reasoning;
        st.cache_read_tokens += cache_read;
        st.cache_write_tokens += cache_write;
    }
    if let Some(c) = cost.filter(|c| *c >= 0.0 && c.is_finite()) {
        st.cost_usd = Some(st.cost_usd.unwrap_or(0.0) + c);
    }
}

fn is_write_permission(permission: &str) -> bool {
    let p = permission.trim();
    p.eq_ignore_ascii_case("edit")
        || p.eq_ignore_ascii_case("write")
        || p.eq_ignore_ascii_case("patch")
        || p.eq_ignore_ascii_case("multiedit")
        || p.eq_ignore_ascii_case("notebookedit")
        || p.eq_ignore_ascii_case("delete")
        || p.eq_ignore_ascii_case("move")
        || p.eq_ignore_ascii_case("bash")
        || p.eq_ignore_ascii_case("shell")
}

fn permission_reply_for(mode: Mode, permission: &str) -> &'static str {
    if mode == Mode::Plan {
        if is_write_permission(permission) {
            "reject"
        } else {
            "once"
        }
    } else {
        "always"
    }
}

fn reply_permission(ctx: &StreamContext, request_id: &str, reply: &str) {
    let url = format!("{}/permission/{request_id}/reply", ctx.base_url);
    let body = json!({ "reply": reply });
    let _ = send_json(
        &ctx.client,
        reqwest::Method::POST,
        &url,
        &ctx.auth,
        Some(&ctx.directory),
        Some(&body),
    );
}

fn reject_question(ctx: &StreamContext, request_id: &str) {
    let url = format!("{}/question/{request_id}/reject", ctx.base_url);
    let _ = send_json(
        &ctx.client,
        reqwest::Method::POST,
        &url,
        &ctx.auth,
        Some(&ctx.directory),
        None,
    );
}

fn emit_part_text(ctx: &StreamContext, part_id: &str, delta: String, reasoning: bool) {
    let message_id = part_id.into();
    (ctx.emit)(if reasoning {
        Event::Thinking { message_id, delta }
    } else {
        Event::Text { message_id, delta }
    });
}

fn handle_sse_payload(ctx: &StreamContext, raw: &str) {
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return;
    };
    let event = parsed.get("payload").unwrap_or(&parsed);
    let Some(kind) = event["type"].as_str() else {
        return;
    };
    let props = &event["properties"];

    match kind {
        "permission.asked" => {
            if let Some(req_id) = props["id"].as_str().filter(|s| !s.is_empty()) {
                let perm = props["permission"]
                    .as_str()
                    .or_else(|| props["action"].as_str())
                    .or_else(|| props["metadata"]["tool"].as_str())
                    .unwrap_or("");
                let mode = lock(&ctx.state).mode;
                let reply = permission_reply_for(mode, perm);
                reply_permission(ctx, req_id, reply);
            }
        }
        "question.asked" => {
            if let Some(req_id) = props["id"].as_str().filter(|s| !s.is_empty()) {
                reject_question(ctx, req_id);
            }
        }
        "message.updated" => {
            let info = &props["info"];
            let sid = props["sessionID"]
                .as_str()
                .or_else(|| info["sessionID"].as_str());
            if sid != Some(ctx.session_id.as_str()) {
                return;
            }
            let Some(msg_id) = info["id"].as_str() else {
                return;
            };
            let role = info["role"].as_str().unwrap_or("");
            let mut session_event = None;
            {
                let mut st = lock(&ctx.state);
                if !role.is_empty() {
                    st.message_roles.insert(msg_id.into(), role.into());
                }
                if role == "assistant" {
                    let model = info["providerID"]
                        .as_str()
                        .zip(info["modelID"].as_str())
                        .map(|(p, m)| format!("{p}/{m}"));
                    if let Some(slug) = model {
                        if st.last_reported_model.as_deref() != Some(slug.as_str()) {
                            st.last_reported_model = Some(slug.clone());
                            session_event = Some(Event::Session {
                                provider_session_id: ctx.session_id.clone(),
                                model: Some(slug),
                            });
                        }
                    }
                    if !st.has_usage && info["tokens"].is_object() {
                        accumulate_tokens(&mut st, None, &info["tokens"], info["cost"].as_f64());
                    }
                }
            }
            if let Some(ev) = session_event {
                (ctx.emit)(ev);
            }
        }
        "message.part.updated" => {
            let part = &props["part"];
            if part["sessionID"].as_str() != Some(ctx.session_id.as_str()) {
                return;
            }
            let Some(part_id) = part["id"].as_str() else {
                return;
            };
            let Some(part_type) = part["type"].as_str() else {
                return;
            };
            match part_type {
                "step-finish" => {
                    let usage = {
                        let mut st = lock(&ctx.state);
                        if !st.active {
                            return;
                        }
                        if st.counted_steps.contains(part_id) {
                            return;
                        }
                        accumulate_tokens(
                            &mut st,
                            Some(part_id),
                            &part["tokens"],
                            part["cost"].as_f64(),
                        );
                        st.token_usage()
                    };
                    let tokens = &part["tokens"];
                    if let Some(input) = tokens["input"].as_u64() {
                        let used = input
                            .saturating_add(tokens["cache"]["read"].as_u64().unwrap_or_default())
                            .saturating_add(tokens["cache"]["write"].as_u64().unwrap_or_default());
                        (ctx.emit)(Event::Context {
                            used,
                            capacity: None,
                        });
                    }
                    if let Some(usage) = usage {
                        (ctx.emit)(Event::Tokens { usage });
                    }
                }
                "text" | "reasoning" => {
                    if part["ignored"].as_bool() == Some(true)
                        || part["synthetic"].as_bool() == Some(true)
                    {
                        return;
                    }
                    let msg_id = part["messageID"].as_str().unwrap_or("");
                    let text = part["text"].as_str().unwrap_or("");
                    let mut emit_delta = None;
                    {
                        let mut st = lock(&ctx.state);
                        if st.message_roles.get(msg_id).map(String::as_str) == Some("user") {
                            st.part_kinds.insert(part_id.into(), PartKind::Other);
                            return;
                        }
                        let kind = if part_type == "reasoning" {
                            PartKind::Reasoning
                        } else {
                            PartKind::Text
                        };
                        st.part_kinds.insert(part_id.into(), kind);
                        if !text.is_empty() {
                            let prev = st.part_texts.get(part_id).map(String::as_str).unwrap_or("");
                            let delta = text.strip_prefix(prev).unwrap_or(text);
                            if !delta.is_empty() {
                                emit_delta = Some(delta.to_string());
                            }
                            if text != prev {
                                st.part_texts.insert(part_id.into(), text.to_string());
                            }
                        }
                    }
                    if let Some(delta) = emit_delta {
                        emit_part_text(ctx, part_id, delta, part_type == "reasoning");
                    }
                }
                "tool" => {
                    let tool_use_id = part["callID"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(part_id);
                    let name = part["tool"].as_str().unwrap_or("tool");
                    let state = &part["state"];
                    let status = state["status"].as_str().unwrap_or("");
                    let input = state.get("input").cloned().unwrap_or_else(|| json!({}));

                    let events = {
                        let mut st = lock(&ctx.state);
                        let entry = st.tools.entry(tool_use_id.into()).or_default();
                        let mut out = Vec::new();
                        match status {
                            "pending" => {
                                let has_input = input.as_object().is_some_and(|m| !m.is_empty());
                                if has_input && !entry.started {
                                    entry.started = true;
                                    out.push(Event::Tool {
                                        tool_use_id: tool_use_id.into(),
                                        name: name.into(),
                                        input,
                                        state: ToolState::Started,
                                        output: None,
                                    });
                                }
                            }
                            "running" => {
                                let output = state["metadata"]["output"]
                                    .as_str()
                                    .map(|s| super::tool_output_tail(s).to_owned());
                                if !entry.finished && (!entry.started || output.is_some()) {
                                    entry.started = true;
                                    out.push(Event::Tool {
                                        tool_use_id: tool_use_id.into(),
                                        name: name.into(),
                                        input,
                                        state: ToolState::Started,
                                        output,
                                    });
                                }
                            }
                            "completed" => {
                                if !entry.finished {
                                    if !entry.started {
                                        entry.started = true;
                                        out.push(Event::Tool {
                                            tool_use_id: tool_use_id.into(),
                                            name: name.into(),
                                            input: input.clone(),
                                            state: ToolState::Started,
                                            output: None,
                                        });
                                    }
                                    entry.finished = true;
                                    let failed = open_code_command_failed(name, &state["metadata"]);
                                    let output = state["metadata"]["diff"]
                                        .as_str()
                                        .or_else(|| state["metadata"]["filediff"]["diff"].as_str())
                                        .or_else(|| state["output"].as_str())
                                        .map(|s| {
                                            if name == "bash" {
                                                super::tool_output_tail(s)
                                            } else {
                                                s
                                            }
                                            .to_owned()
                                        });
                                    out.push(Event::Tool {
                                        tool_use_id: tool_use_id.into(),
                                        name: name.into(),
                                        input,
                                        state: if failed {
                                            ToolState::Error
                                        } else {
                                            ToolState::Done
                                        },
                                        output,
                                    });
                                }
                            }
                            "error" if !entry.finished => {
                                if !entry.started {
                                    entry.started = true;
                                    out.push(Event::Tool {
                                        tool_use_id: tool_use_id.into(),
                                        name: name.into(),
                                        input: input.clone(),
                                        state: ToolState::Started,
                                        output: None,
                                    });
                                }
                                entry.finished = true;
                                let output = state["error"].as_str().map(str::to_string);
                                out.push(Event::Tool {
                                    tool_use_id: tool_use_id.into(),
                                    name: name.into(),
                                    input,
                                    state: ToolState::Error,
                                    output,
                                });
                            }
                            _ => {}
                        }
                        out
                    };
                    for ev in events {
                        (ctx.emit)(ev);
                    }
                }
                _ => {}
            }
        }
        "message.part.delta" => {
            if props["sessionID"].as_str() != Some(ctx.session_id.as_str()) {
                return;
            }
            if props["field"].as_str() != Some("text") {
                return;
            }
            let Some(part_id) = props["partID"].as_str() else {
                return;
            };
            let Some(delta) = props["delta"].as_str() else {
                return;
            };
            if delta.is_empty() {
                return;
            }
            let part_kind = {
                let mut st = lock(&ctx.state);
                let msg_id = props["messageID"].as_str().unwrap_or("");
                if st.message_roles.get(msg_id).map(String::as_str) == Some("user") {
                    return;
                }
                let kind = st
                    .part_kinds
                    .get(part_id)
                    .copied()
                    .unwrap_or(PartKind::Text);
                if matches!(kind, PartKind::Other) {
                    return;
                }
                st.part_texts
                    .entry(part_id.into())
                    .or_default()
                    .push_str(delta);
                kind
            };
            emit_part_text(
                ctx,
                part_id,
                delta.into(),
                matches!(part_kind, PartKind::Reasoning),
            );
        }
        "session.status" => {
            if props["sessionID"].as_str() != Some(ctx.session_id.as_str()) {
                return;
            }
            if props["status"]["type"].as_str() == Some("idle") {
                finish_on_idle(ctx);
            }
        }
        "session.idle" => {
            if props["sessionID"].as_str() == Some(ctx.session_id.as_str()) {
                finish_on_idle(ctx);
            }
        }
        "session.error" => {
            if let Some(sid) = props["sessionID"].as_str() {
                if sid != ctx.session_id {
                    return;
                }
            }
            let error = &props["error"];
            let error_name = error["name"].as_str().unwrap_or("");
            if error_name == "ContextOverflowError" {
                let mut st = lock(&ctx.state);
                if st.active {
                    st.context_overflow = Some(readable_error_message(error));
                }
                return;
            }
            let message_aborted = error_name == "MessageAbortedError";
            let (done_ev, aborted) = {
                let mut st = lock(&ctx.state);
                let aborted = st.aborted || message_aborted;
                (st.take_done(), aborted)
            };
            if aborted {
                if let Some(ev) = done_ev {
                    (ctx.emit)(ev);
                    (ctx.emit)(Event::Status {
                        status: Status::Idle,
                    });
                }
            } else {
                let message = readable_error_message(error);
                (ctx.emit)(Event::Error { message });
                (ctx.emit)(Event::Status {
                    status: Status::Error,
                });
            }
        }
        _ => {}
    }
}

fn finish_on_idle(ctx: &StreamContext) {
    let (overflow, done_ev) = {
        let mut st = lock(&ctx.state);
        if !st.active {
            return;
        }
        let overflow = st.context_overflow.take();
        (overflow, st.take_done())
    };
    if let Some(message) = overflow {
        (ctx.emit)(Event::Error { message });
        (ctx.emit)(Event::Status {
            status: Status::Error,
        });
    } else if let Some(ev) = done_ev {
        (ctx.emit)(ev);
        (ctx.emit)(Event::Status {
            status: Status::Idle,
        });
    }
}

fn read_sse_stream(reader: impl BufRead, ctx: &StreamContext) {
    let mut reader = reader;
    let mut line = String::new();
    let mut data_buf = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => {
                if !data_buf.is_empty() {
                    handle_sse_payload(ctx, &data_buf);
                }
                break;
            }
            Ok(_) => {
                if ctx.closed.load(Ordering::Acquire) {
                    break;
                }
                let trimmed = line.trim_end_matches(['\r', '\n']);
                if trimmed.is_empty() {
                    if !data_buf.is_empty() {
                        handle_sse_payload(ctx, &data_buf);
                        data_buf.clear();
                    }
                    continue;
                }
                if trimmed.starts_with(':') {
                    continue;
                }
                if let Some(rest) = trimmed.strip_prefix("data:") {
                    let payload = rest.strip_prefix(' ').unwrap_or(rest);
                    if !data_buf.is_empty() {
                        data_buf.push('\n');
                    }
                    data_buf.push_str(payload);
                }
            }
            Err(_) => break,
        }
    }
}

fn subscribe_sse(ctx: Arc<StreamContext>) -> Result<(), String> {
    let sse_client = build_http_client(None)?;
    let url = format!("{}/event", ctx.base_url);
    let resp = sse_client
        .get(&url)
        .header("Authorization", &ctx.auth)
        .header("Accept", "text/event-stream")
        .query(&[("directory", ctx.directory.as_str())])
        .send()
        .map_err(|e| format!("Could not subscribe to OpenCode event stream: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!(
            "OpenCode event stream subscription returned HTTP {status}."
        ));
    }
    std::thread::Builder::new()
        .name("opencode-sse".into())
        .spawn(move || {
            read_sse_stream(BufReader::new(resp), &ctx);
            if !ctx.closed.load(Ordering::Acquire) {
                let was_active = {
                    let mut st = lock(&ctx.state);
                    let active = st.active;
                    st.active = false;
                    active
                };
                if was_active {
                    (ctx.emit)(Event::Error {
                        message: "OpenCode event stream ended unexpectedly.".into(),
                    });
                    (ctx.emit)(Event::Status {
                        status: Status::Error,
                    });
                }
                if !ctx.exited.swap(true, Ordering::AcqRel) {
                    (ctx.emit)(Event::Exited);
                }
            }
        })
        .map_err(|e| format!("Could not spawn OpenCode SSE thread: {e}"))?;
    Ok(())
}

pub struct OpenCodeAdapter {
    session_id: String,
    base_url: String,
    auth: String,
    directory: String,
    instructions: Option<String>,
    applied_permission_mode: Option<Mode>,
    client: Client,
    emit: crate::agent::adapter::Emit,
    state: Arc<Mutex<TurnState>>,
    closed: Arc<AtomicBool>,
    _process: Process,
}

impl Drop for OpenCodeAdapter {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
    }
}

fn open(launch: Launch) -> Result<Box<dyn Adapter>, String> {
    let directory = launch.cwd.to_string_lossy().into_owned();
    let closed = Arc::new(AtomicBool::new(false));
    let exited = Arc::new(AtomicBool::new(false));
    let state = Arc::new(Mutex::new(TurnState::default()));

    let emit_exit = Arc::clone(&launch.emit);
    let closed_exit = Arc::clone(&closed);
    let exited_exit = Arc::clone(&exited);
    let state_exit = Arc::clone(&state);

    let server = start_server(
        &launch.cli,
        Some(&launch.cwd),
        &launch.env,
        STARTUP_TIMEOUT,
        move |stderr| {
            if closed_exit.load(Ordering::Acquire) {
                return;
            }
            let was_active = {
                let mut st = lock(&state_exit);
                let active = st.active;
                st.active = false;
                active
            };
            if was_active {
                let tail = stderr.trim();
                let message = if tail.is_empty() {
                    "OpenCode server exited unexpectedly.".into()
                } else {
                    format!("OpenCode server exited unexpectedly: {tail}")
                };
                emit_exit(Event::Error { message });
                emit_exit(Event::Status {
                    status: Status::Error,
                });
            }
            if !exited_exit.swap(true, Ordering::AcqRel) {
                emit_exit(Event::Exited);
            }
        },
    )?;

    let client = build_http_client(Some(RPC_TIMEOUT))?;
    if let Some(mcp) = &launch.mcp {
        register_mcp(&client, &server.base_url, &server.auth, &directory, mcp)?;
    }

    let session_id = create_or_resume_session(
        &client,
        &server.base_url,
        &server.auth,
        &directory,
        launch.resume.as_deref(),
    )?;

    (launch.emit)(Event::Session {
        provider_session_id: session_id.clone(),
        model: None,
    });

    let ctx = Arc::new(StreamContext {
        session_id: session_id.clone(),
        base_url: server.base_url.clone(),
        auth: server.auth.clone(),
        directory: directory.clone(),
        client: client.clone(),
        emit: Arc::clone(&launch.emit),
        state: Arc::clone(&state),
        closed: Arc::clone(&closed),
        exited,
    });
    subscribe_sse(ctx)?;

    Ok(Box::new(OpenCodeAdapter {
        session_id,
        base_url: server.base_url,
        auth: server.auth,
        directory,
        instructions: launch
            .instructions
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        applied_permission_mode: Some(Mode::Chat),
        client,
        emit: launch.emit,
        state,
        closed,
        _process: server._process,
    }))
}

fn parse_model_slug(slug: &str) -> Result<(&str, &str), String> {
    let trimmed = slug.trim();
    let (provider_id, model_id) = trimmed
        .split_once('/')
        .ok_or_else(|| format!("OpenCode model '{trimmed}' must use provider/model format."))?;
    if provider_id.is_empty() || model_id.is_empty() {
        return Err(format!(
            "OpenCode model '{trimmed}' must use provider/model format."
        ));
    }
    Ok((provider_id, model_id))
}

fn effort_variant(effort: Effort) -> &'static str {
    match effort {
        Effort::Minimal => "minimal",
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::Xhigh => "xhigh",
        Effort::Max => "max",
    }
}

fn path_to_file_url(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let normalized = if let Some(unc) = stripped.strip_prefix(r"UNC\") {
        format!("//{}", unc.replace('\\', "/"))
    } else {
        stripped.replace('\\', "/")
    };

    let mut out = String::from("file://");
    if !normalized.starts_with('/') {
        out.push('/');
    }

    let bytes = normalized.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        let drive_colon = i == 1 && b == b':' && bytes[0].is_ascii_alphabetic();
        if b.is_ascii_alphanumeric() || b"-._~/".contains(&b) || drive_colon {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(hex_digit(b >> 4));
            out.push(hex_digit(b & 0x0f));
        }
    }
    out
}

fn hex_digit(n: u8) -> char {
    match n {
        0..=9 => (b'0' + n) as char,
        _ => (b'A' + (n - 10)) as char,
    }
}

fn build_prompt_parts(prompt: &str, images: &[Image]) -> Result<Vec<Value>, String> {
    let mut parts = Vec::new();
    if !prompt.trim().is_empty() {
        parts.push(json!({ "type": "text", "text": prompt }));
    }
    for img in images {
        let filename = img
            .path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "image".into());
        parts.push(json!({
            "type": "file",
            "mime": img.mime,
            "filename": filename,
            "url": path_to_file_url(&img.path),
        }));
    }
    if parts.is_empty() {
        return Err("OpenCode turns require a prompt or at least one image.".into());
    }
    Ok(parts)
}

impl Adapter for OpenCodeAdapter {
    fn send(&mut self, turn: &Turn) -> Result<(), String> {
        let parts = build_prompt_parts(turn.prompt, turn.images)?;
        let mut body = serde_json::Map::new();
        body.insert("parts".into(), Value::Array(parts));

        if let Some(slug) = turn.model {
            let (provider_id, model_id) = parse_model_slug(slug)?;
            body.insert(
                "model".into(),
                json!({ "providerID": provider_id, "modelID": model_id }),
            );
        }
        if let Some(effort) = turn.effort {
            body.insert("variant".into(), json!(effort_variant(effort)));
        }
        if turn.mode == Mode::Plan {
            body.insert("agent".into(), json!("plan"));
        }
        if let Some(system) = &self.instructions {
            body.insert("system".into(), json!(system));
        }

        if lock(&self.state).active {
            return Err("An OpenCode turn is already in progress.".into());
        }
        if self.applied_permission_mode != Some(turn.mode) {
            sync_session_permissions(
                &self.client,
                &self.base_url,
                &self.auth,
                &self.directory,
                &self.session_id,
                turn.mode,
            )?;
            self.applied_permission_mode = Some(turn.mode);
        }
        {
            let mut st = lock(&self.state);
            if st.active {
                return Err("An OpenCode turn is already in progress.".into());
            }
            st.begin_turn(turn.mode);
        }
        (self.emit)(Event::Status {
            status: Status::Running,
        });

        let url = format!("{}/session/{}/prompt_async", self.base_url, self.session_id);
        let payload = Value::Object(body);
        if let Err(err) = send_json(
            &self.client,
            reqwest::Method::POST,
            &url,
            &self.auth,
            Some(&self.directory),
            Some(&payload),
        ) {
            lock(&self.state).active = false;
            (self.emit)(Event::Status {
                status: Status::Idle,
            });
            return Err(err);
        }
        Ok(())
    }

    fn interrupt(&mut self) -> Result<(), String> {
        lock(&self.state).aborted = true;
        let url = format!("{}/session/{}/abort", self.base_url, self.session_id);
        if let Err(err) = send_json(
            &self.client,
            reqwest::Method::POST,
            &url,
            &self.auth,
            Some(&self.directory),
            None,
        ) {
            lock(&self.state).aborted = false;
            return Err(err);
        }
        Ok(())
    }
}

fn parse_models_response(value: &Value) -> Vec<ModelInfo> {
    let connected: HashSet<&str> = value["connected"]
        .as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();

    let Some(providers) = value["all"].as_array() else {
        return Vec::new();
    };

    let mut models = Vec::new();
    for provider in providers {
        let Some(provider_id) = provider["id"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if !connected.contains(provider_id) {
            continue;
        }
        let provider_name = provider["name"].as_str().map(str::trim).unwrap_or("");
        let Some(model_map) = provider["models"].as_object() else {
            continue;
        };
        for (key, model) in model_map {
            let model_id = model["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(key);
            let name = model["name"].as_str().map(str::trim).unwrap_or("");
            if name.is_empty() {
                continue;
            }
            let mut effort_levels: Vec<String> = model["variants"]
                .as_object()
                .map(|v| v.keys().cloned().collect())
                .unwrap_or_default();
            effort_levels.sort();
            models.push(ModelInfo {
                supports_images: model["capabilities"]["input"]["image"].as_bool(),
                id: format!("{provider_id}/{model_id}"),
                name: name.to_string(),
                description: provider_name.to_string(),
                supports_effort: !effort_levels.is_empty(),
                effort_levels,
            });
        }
    }
    models.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    models
}

fn models(probe: &Probe) -> Result<Vec<ModelInfo>, String> {
    let server = start_server(&probe.cli, None, &probe.env, MODELS_STARTUP_TIMEOUT, |_| {})?;
    let client = build_http_client(Some(RPC_TIMEOUT))?;
    let url = format!("{}/provider", server.base_url);
    let list = send_json(
        &client,
        reqwest::Method::GET,
        &url,
        &server.auth,
        None,
        None,
    )?;
    Ok(parse_models_response(&list))
}

fn read_go_api_key(env: &[(String, String)]) -> Option<String> {
    let content = env_var(env, "OPENCODE_AUTH_CONTENT")
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            let data_home = env_var(env, "XDG_DATA_HOME")
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .or_else(|| {
                    env_var(env, "HOME")
                        .or_else(|| env_var(env, "USERPROFILE"))
                        .filter(|s| !s.is_empty())
                        .map(|h| PathBuf::from(h).join(".local").join("share"))
                })?;
            std::fs::read_to_string(data_home.join("opencode").join("auth.json")).ok()
        });

    if let Some(raw) = content {
        if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
            let go = &parsed["opencode-go"];
            if go["type"].as_str() == Some("api") {
                if let Some(key) = go["key"].as_str().map(str::trim).filter(|k| !k.is_empty()) {
                    return Some(key.to_string());
                }
            }
        }
    }

    env_var(env, "OPENCODE_API_KEY")
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
}

fn parse_go_usage_limits(body: &Value) -> Result<Limits, String> {
    let usage = &body["usage"];
    let defs = [
        ("rolling", "go_rolling", WindowKind::Session, "Go · Session"),
        ("weekly", "go_weekly", WindowKind::Weekly, "Go · Weekly"),
        ("monthly", "go_monthly", WindowKind::Other, "Go · Monthly"),
    ];
    let mut windows = Vec::with_capacity(defs.len());
    for (field, id, kind, label) in defs {
        let entry = &usage[field];
        let percent = entry["percent"]
            .as_f64()
            .filter(|p| p.is_finite())
            .ok_or_else(|| format!("OpenCode Go usage missing {field}.percent."))?;
        let resets_at = entry["resetsAt"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        windows.push(UsageWindow {
            scope: Default::default(),
            duration_minutes: None,
            id: id.into(),
            kind,
            label: label.into(),
            used_percent: percent.clamp(0.0, 100.0),
            resets_at,
        });
    }
    Ok(Limits {
        plan: None,
        windows,
        unavailable: None,
        ..Default::default()
    })
}

fn unavailable_limits(reason: &str) -> Limits {
    Limits {
        plan: None,
        windows: Vec::new(),
        unavailable: Some(reason.into()),
        ..Default::default()
    }
}

fn fetch_go_usage(client: &Client, url: &str, api_key: &str) -> Result<Limits, String> {
    let resp = client
        .get(url)
        .bearer_auth(api_key)
        .send()
        .map_err(|_| "OpenCode Go could not read usage.".to_string())?;
    let status = resp.status().as_u16();
    if status == 403 {
        return Ok(unavailable_limits(
            "OpenCode Go subscription is unavailable.",
        ));
    }
    if !(200..300).contains(&status) {
        return Err(format!("OpenCode Go usage returned HTTP {status}."));
    }
    let body: Value = resp
        .json()
        .map_err(|_| "OpenCode Go returned invalid usage JSON.".to_string())?;
    parse_go_usage_limits(&body)
}

fn usage(probe: &Probe) -> Result<Limits, String> {
    let Some(api_key) = read_go_api_key(&probe.env) else {
        return Ok(unavailable_limits("OpenCode usage limits are unavailable."));
    };
    let client = build_http_client(Some(PROBE_TIMEOUT))?;
    fetch_go_usage(&client, GO_USAGE_URL, &api_key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Read, Write};
    use std::thread;

    #[test]
    fn parses_loopback_listening_url_from_stdout() {
        assert_eq!(
            parse_server_url_from_output("opencode server listening on http://127.0.0.1:4096"),
            None
        );
        assert_eq!(
            parse_server_url_from_output(
                "booting...\nopencode server listening on http://127.0.0.1:40961\n"
            ),
            Some("http://127.0.0.1:40961".into())
        );
        assert_eq!(
            parse_server_url_line(
                "Warning: something\nopencode server listening on http://localhost:5000/"
            ),
            Some("http://localhost:5000".into())
        );
    }

    #[test]
    fn converts_paths_to_file_urls() {
        assert_eq!(
            path_to_file_url(Path::new("/tmp/shot 1#a.png")),
            "file:///tmp/shot%201%23a.png"
        );
        assert_eq!(
            path_to_file_url(Path::new(r"C:\Users\example\shot 1.png")),
            "file:///C:/Users/example/shot%201.png"
        );
        assert_eq!(
            path_to_file_url(Path::new(r"\\?\D:\work\img.webp")),
            "file:///D:/work/img.webp"
        );
    }

    #[test]
    fn parses_connected_models_and_variants() {
        let payload = json!({
            "connected": ["anthropic", "openai"],
            "all": [
                {
                    "id": "anthropic",
                    "name": "Anthropic",
                    "models": {
                        "claude-sonnet": {
                            "id": "claude-sonnet",
                            "name": "Claude Sonnet",
                            "variants": { "high": {}, "low": {} }
                        },
                        "unnamed": { "id": "unnamed", "name": "   " }
                    }
                },
                {
                    "id": "disconnected",
                    "name": "Hidden",
                    "models": {
                        "foo": { "id": "foo", "name": "Foo" }
                    }
                },
                {
                    "id": "openai",
                    "name": "OpenAI",
                    "models": {
                        "gpt-5": { "id": "gpt-5", "name": "GPT-5" }
                    }
                }
            ]
        });
        let list = parse_models_response(&payload);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, "anthropic/claude-sonnet");
        assert_eq!(list[0].name, "Claude Sonnet");
        assert_eq!(list[0].description, "Anthropic");
        assert!(list[0].supports_effort);
        assert_eq!(list[0].effort_levels, vec!["high", "low"]);
        assert_eq!(list[1].id, "openai/gpt-5");
        assert!(!list[1].supports_effort);
        assert!(list[1].effort_levels.is_empty());
    }

    #[test]
    fn usage_returns_unavailable_without_key_and_reads_go_limits_with_key() {
        let probe = Probe {
            cli: PathBuf::from("opencode"),
            env: vec![("OPENCODE_AUTH_CONTENT".into(), "{}".into())],
        };
        let empty = usage(&probe).unwrap();
        assert!(empty.windows.is_empty());
        assert!(empty.unavailable.is_some());

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req
                .to_ascii_lowercase()
                .contains("authorization: bearer go-secret"));
            let body = json!({
                "usage": {
                    "rolling": { "percent": 12.5, "resetsAt": "2026-12-09T23:00:00.000Z" },
                    "weekly": { "percent": 40.0, "resetsAt": "2026-12-16T00:00:00.000Z" },
                    "monthly": { "percent": 125.0, "resetsAt": "2027-01-01T00:00:00.000Z" }
                }
            })
            .to_string();
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(reply.as_bytes()).unwrap();
        });

        let client = build_http_client(Some(PROBE_TIMEOUT)).unwrap();
        let limits = fetch_go_usage(
            &client,
            &format!("http://{addr}/zen/go/v1/usage"),
            "go-secret",
        )
        .unwrap();
        server.join().unwrap();
        assert!(limits.unavailable.is_none());
        assert_eq!(limits.windows.len(), 3);
        assert_eq!(limits.windows[0].used_percent, 12.5);
        assert_eq!(limits.windows[1].used_percent, 40.0);
        assert_eq!(limits.windows[2].used_percent, 100.0);

        let key_env = vec![(
            "OPENCODE_AUTH_CONTENT".into(),
            r#"{"opencode-go":{"type":"api","key":"abc-123"}}"#.into(),
        )];
        assert_eq!(read_go_api_key(&key_env).as_deref(), Some("abc-123"));
    }

    #[test]
    fn sse_stream_emits_text_tool_done_error_status_and_auto_allows_permissions() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let (perm_tx, perm_rx) = mpsc::channel::<String>();

        let perm_server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let _ = perm_tx.send(req);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\ntrue")
                .unwrap();
        });

        let events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&events);
        let emit: crate::agent::adapter::Emit = Arc::new(move |ev| {
            lock(&captured).push(serde_json::to_value(ev).unwrap());
        });

        let state = Arc::new(Mutex::new(TurnState::default()));
        lock(&state).begin_turn(Mode::Chat);
        let ctx = StreamContext {
            session_id: "ses_1".into(),
            base_url: format!("http://{addr}"),
            auth: basic_auth_header("pw"),
            directory: "/work".into(),
            client: build_http_client(Some(PROBE_TIMEOUT)).unwrap(),
            emit,
            state,
            closed: Arc::new(AtomicBool::new(false)),
            exited: Arc::new(AtomicBool::new(false)),
        };

        let sse = [
            ": heartbeat\n\n",
            "data: {\"type\":\"message.updated\",\"properties\":{\"sessionID\":\"ses_1\",\"info\":{\"id\":\"msg_u\",\"sessionID\":\"ses_1\",\"role\":\"user\"}}}\n\n",
            "data: {\"type\":\"message.part.updated\",\"properties\":{\"part\":{\"id\":\"prt_u\",\"sessionID\":\"ses_1\",\"messageID\":\"msg_u\",\"type\":\"text\",\"text\":\"user prompt\"}}}\n\n",
            "data: {\"type\":\"message.updated\",\"properties\":{\"sessionID\":\"ses_1\",\"info\":{\"id\":\"msg_a\",\"sessionID\":\"ses_1\",\"role\":\"assistant\",\"providerID\":\"anthropic\",\"modelID\":\"claude-sonnet\"}}}\n\n",
            "data: {\"type\":\"message.part.updated\",\"properties\":{\"part\":{\"id\":\"prt_r\",\"sessionID\":\"ses_1\",\"messageID\":\"msg_a\",\"type\":\"reasoning\",\"text\":\"thinking\"}}}\n\n",
            "data: {\"type\":\"message.part.delta\",\"properties\":{\"sessionID\":\"ses_1\",\"messageID\":\"msg_a\",\"partID\":\"prt_r\",\"field\":\"text\",\"delta\":\" more\"}}\n\n",
            "data: {\"type\":\"message.part.updated\",\"properties\":{\"part\":{\"id\":\"prt_t\",\"sessionID\":\"ses_1\",\"messageID\":\"msg_a\",\"type\":\"text\",\"text\":\"Hello\"}}}\n\n",
            "data: {\"type\":\"message.part.delta\",\"properties\":{\"sessionID\":\"ses_1\",\"messageID\":\"msg_a\",\"partID\":\"prt_t\",\"field\":\"text\",\"delta\":\" world\"}}\n\n",
            "data: {\"type\":\"message.part.updated\",\"properties\":{\"part\":{\"id\":\"prt_t\",\"sessionID\":\"ses_1\",\"messageID\":\"msg_a\",\"type\":\"text\",\"text\":\"Hello world!\"}}}\n\n",
            "data: {\"type\":\"permission.asked\",\"properties\":{\"id\":\"perm_1\",\"sessionID\":\"ses_1\",\"permission\":\"bash\"}}\n\n",
            "data: {\"type\":\"message.part.updated\",\"properties\":{\"part\":{\"id\":\"prt_tool\",\"sessionID\":\"ses_1\",\"messageID\":\"msg_a\",\"type\":\"tool\",\"callID\":\"call_1\",\"tool\":\"bash\",\"state\":{\"status\":\"running\",\"input\":{\"command\":\"ls\"},\"metadata\":{\"output\":\"running tests\"}}}}}\n\n",
            "data: {\"type\":\"message.part.updated\",\"properties\":{\"part\":{\"id\":\"prt_tool\",\"sessionID\":\"ses_1\",\"messageID\":\"msg_a\",\"type\":\"tool\",\"callID\":\"call_1\",\"tool\":\"bash\",\"state\":{\"status\":\"completed\",\"input\":{\"command\":\"ls\"},\"output\":\"ok\",\"metadata\":{\"exit\":0}}}}}\n\n",
            "data: {\"type\":\"message.part.updated\",\"properties\":{\"part\":{\"id\":\"prt_step\",\"sessionID\":\"ses_1\",\"messageID\":\"msg_a\",\"type\":\"step-finish\",\"cost\":0.02,\"tokens\":{\"input\":10,\"output\":5,\"reasoning\":2,\"cache\":{\"read\":3,\"write\":1}}}}}\n\n",
            "data: {\"type\":\"session.status\",\"properties\":{\"sessionID\":\"ses_1\",\"status\":{\"type\":\"idle\"}}}\n\n",
            "data: {\"type\":\"session.idle\",\"properties\":{\"sessionID\":\"ses_1\"}}\n\n",
        ]
        .concat();

        read_sse_stream(Cursor::new(sse.as_bytes()), &ctx);
        perm_server.join().unwrap();

        let perm_req = perm_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(perm_req.starts_with("POST /permission/perm_1/reply"));
        assert!(perm_req.contains(r#""reply":"always""#));

        let emitted = lock(&events).clone();
        assert_eq!(
            emitted[1],
            json!({"kind": "thinking", "messageId": "prt_r", "delta": "thinking"})
        );
        assert_eq!(
            emitted[2],
            json!({"kind": "thinking", "messageId": "prt_r", "delta": " more"})
        );
        let mut emitted = emitted;
        emitted.drain(1..3);
        assert_eq!(
            emitted.remove(6),
            json!({"kind":"context","used":14,"capacity":null})
        );
        let kinds: Vec<_> = emitted
            .iter()
            .map(|e| e["kind"].as_str().unwrap())
            .collect();
        assert_eq!(
            kinds,
            ["session", "text", "text", "text", "tool", "tool", "tokens", "done", "status"]
        );
        assert_eq!(emitted[0]["model"], "anthropic/claude-sonnet");
        assert_eq!(emitted[1]["delta"], "Hello");
        assert_eq!(emitted[2]["delta"], " world");
        assert_eq!(emitted[3]["delta"], "!");
        assert_eq!(emitted[4]["state"], "started");
        assert_eq!(emitted[4]["output"], "running tests");
        assert_eq!(emitted[5]["state"], "done");
        assert_eq!(emitted[5]["output"], "ok");
        assert_eq!(emitted[6]["usage"]["inputTokens"], 10);
        assert_eq!(emitted[6]["usage"]["outputTokens"], 7);
        assert_eq!(emitted[6]["usage"]["cacheReadTokens"], 3);
        assert_eq!(emitted[6]["usage"]["cacheWriteTokens"], 1);
        assert_eq!(emitted[6]["usage"], emitted[7]["usage"]);
        assert_eq!(emitted[7]["costUsd"], 0.02);
        assert_eq!(emitted[8]["status"], "idle");
    }

    #[test]
    fn sse_error_and_aborted_error_map_correctly() {
        let events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&events);
        let emit: crate::agent::adapter::Emit = Arc::new(move |ev| {
            lock(&captured).push(serde_json::to_value(ev).unwrap());
        });
        let state = Arc::new(Mutex::new(TurnState::default()));
        let ctx = StreamContext {
            session_id: "ses_1".into(),
            base_url: "http://127.0.0.1:1".into(),
            auth: String::new(),
            directory: "/work".into(),
            client: build_http_client(Some(PROBE_TIMEOUT)).unwrap(),
            emit,
            state: Arc::clone(&state),
            closed: Arc::new(AtomicBool::new(false)),
            exited: Arc::new(AtomicBool::new(false)),
        };

        lock(&state).begin_turn(Mode::Chat);
        handle_sse_payload(
            &ctx,
            r#"{"type":"session.error","properties":{"sessionID":"ses_1","error":{"name":"APIError","data":{"message":"rate limited","statusCode":429}}}}"#,
        );
        let first = lock(&events).clone();
        assert_eq!(first[0]["kind"], "error");
        assert_eq!(first[0]["message"], "rate limited");
        assert_eq!(first[1]["kind"], "status");
        assert_eq!(first[1]["status"], "error");

        lock(&events).clear();
        lock(&state).begin_turn(Mode::Chat);
        handle_sse_payload(
            &ctx,
            r#"{"type":"session.error","properties":{"sessionID":"ses_1","error":{"name":"MessageAbortedError","data":{"message":"Aborted"}}}}"#,
        );
        let second = lock(&events).clone();
        assert_eq!(second[0]["kind"], "done");
        assert_eq!(second[1]["kind"], "status");
        assert_eq!(second[1]["status"], "idle");
    }

    #[test]
    fn mock_http_registers_mcp_creates_session_sends_prompt_and_aborts() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");
        let recorded: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded_srv = Arc::clone(&recorded);

        let server = thread::spawn(move || {
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let header_end;
                loop {
                    let n = stream.read(&mut buf).unwrap();
                    assert!(n > 0);
                    raw.extend_from_slice(&buf[..n]);
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = pos + 4;
                        break;
                    }
                }
                let headers = String::from_utf8_lossy(&raw[..header_end]).into_owned();
                let content_len = headers
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while raw.len() < header_end + content_len {
                    let n = stream.read(&mut buf).unwrap();
                    assert!(n > 0);
                    raw.extend_from_slice(&buf[..n]);
                }
                let body = String::from_utf8_lossy(&raw[header_end..header_end + content_len])
                    .into_owned();
                let first_line = headers.lines().next().unwrap_or("").to_string();
                let resp_body = if first_line.starts_with("POST /session?") {
                    r#"{"id":"ses_new"}"#
                } else {
                    "{}"
                };
                lock(&recorded_srv).push((first_line, body));
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                stream.write_all(resp.as_bytes()).unwrap();
            }
        });

        let client = build_http_client(Some(PROBE_TIMEOUT)).unwrap();
        let auth = basic_auth_header("secret");
        let mcp = McpEndpoint {
            name: "xim3k-agents",
            url: "http://127.0.0.1:9999/mcp".into(),
            token: "tok123".into(),
        };
        register_mcp(&client, &base_url, &auth, "/repo", &mcp).unwrap();
        let sid = create_or_resume_session(&client, &base_url, &auth, "/repo", None).unwrap();
        assert_eq!(sid, "ses_new");

        let img = Image {
            mime: "image/png".into(),
            path: PathBuf::from("/repo/pic.png"),
        };
        let parts = build_prompt_parts("plan this", &[img]).unwrap();
        let mut body = serde_json::Map::new();
        body.insert("parts".into(), Value::Array(parts));
        body.insert(
            "model".into(),
            json!({ "providerID": "anthropic", "modelID": "claude-sonnet" }),
        );
        body.insert("variant".into(), json!("high"));
        body.insert("agent".into(), json!("plan"));
        body.insert("system".into(), json!("Use sub-agents."));
        send_json(
            &client,
            reqwest::Method::POST,
            &format!("{base_url}/session/{sid}/prompt_async"),
            &auth,
            Some("/repo"),
            Some(&Value::Object(body)),
        )
        .unwrap();
        send_json(
            &client,
            reqwest::Method::POST,
            &format!("{base_url}/session/{sid}/abort"),
            &auth,
            Some("/repo"),
            None,
        )
        .unwrap();

        server.join().unwrap();
        let calls = lock(&recorded);
        assert_eq!(calls.len(), 4);
        assert!(calls[0].0.starts_with("POST /mcp?directory="));
        let mcp_json: Value = serde_json::from_str(&calls[0].1).unwrap();
        assert_eq!(mcp_json["name"], "xim3k-agents");
        assert_eq!(mcp_json["config"]["type"], "remote");
        assert_eq!(
            mcp_json["config"]["headers"]["Authorization"],
            "Bearer tok123"
        );

        assert!(calls[1].0.starts_with("POST /session?directory="));
        assert!(calls[2]
            .0
            .starts_with("POST /session/ses_new/prompt_async?directory="));
        let prompt_json: Value = serde_json::from_str(&calls[2].1).unwrap();
        assert_eq!(prompt_json["agent"], "plan");
        assert_eq!(prompt_json["variant"], "high");
        assert_eq!(prompt_json["system"], "Use sub-agents.");
        assert_eq!(prompt_json["model"]["providerID"], "anthropic");
        assert_eq!(prompt_json["parts"][1]["type"], "file");
        assert_eq!(prompt_json["parts"][1]["url"], "file:///repo/pic.png");

        assert!(calls[3]
            .0
            .starts_with("POST /session/ses_new/abort?directory="));
    }

    #[test]
    fn plan_mode_denies_writes_in_session_rules_and_permission_replies() {
        let plan_rules = session_permissions(Mode::Plan);
        let arr = plan_rules.as_array().unwrap();
        for denied in ["edit", "write", "patch", "multiedit", "bash"] {
            assert!(
                arr.iter()
                    .any(|r| r["permission"] == denied && r["action"] == "deny"),
                "expected {denied} to be denied in plan mode"
            );
        }
        assert_eq!(permission_reply_for(Mode::Plan, "edit"), "reject");
        assert_eq!(permission_reply_for(Mode::Plan, "bash"), "reject");
        assert_eq!(permission_reply_for(Mode::Plan, "read"), "once");
        assert_eq!(permission_reply_for(Mode::Chat, "edit"), "always");

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let recorded: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded_srv = Arc::clone(&recorded);

        let server = thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let header_end;
                loop {
                    let n = stream.read(&mut buf).unwrap();
                    assert!(n > 0);
                    raw.extend_from_slice(&buf[..n]);
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = pos + 4;
                        break;
                    }
                }
                let headers = String::from_utf8_lossy(&raw[..header_end]).into_owned();
                let content_len = headers
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while raw.len() < header_end + content_len {
                    let n = stream.read(&mut buf).unwrap();
                    assert!(n > 0);
                    raw.extend_from_slice(&buf[..n]);
                }
                let body = String::from_utf8_lossy(&raw[header_end..header_end + content_len])
                    .into_owned();
                let first_line = headers.lines().next().unwrap_or("").to_string();
                lock(&recorded_srv).push((first_line, body));
                stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\ntrue")
                    .unwrap();
            }
        });

        let client = build_http_client(Some(PROBE_TIMEOUT)).unwrap();
        let base_url = format!("http://{addr}");
        let auth = basic_auth_header("pw");
        sync_session_permissions(&client, &base_url, &auth, "/work", "ses_1", Mode::Plan).unwrap();

        let state = Arc::new(Mutex::new(TurnState::default()));
        lock(&state).begin_turn(Mode::Plan);
        let ctx = StreamContext {
            session_id: "ses_1".into(),
            base_url,
            auth,
            directory: "/work".into(),
            client,
            emit: Arc::new(|_| {}),
            state,
            closed: Arc::new(AtomicBool::new(false)),
            exited: Arc::new(AtomicBool::new(false)),
        };

        handle_sse_payload(
            &ctx,
            r#"{"type":"permission.asked","properties":{"id":"perm_w","sessionID":"ses_1","permission":"edit"}}"#,
        );
        handle_sse_payload(
            &ctx,
            r#"{"type":"permission.asked","properties":{"id":"perm_r","sessionID":"ses_1","permission":"read"}}"#,
        );
        server.join().unwrap();

        let calls = lock(&recorded);
        assert!(calls[0].0.starts_with("PATCH /session/ses_1?directory="));
        let patch: Value = serde_json::from_str(&calls[0].1).unwrap();
        assert!(patch["permission"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["permission"] == "edit" && r["action"] == "deny"));
        assert!(calls[1].0.starts_with("POST /permission/perm_w/reply"));
        assert!(calls[1].1.contains(r#""reply":"reject""#));
        assert!(calls[2].0.starts_with("POST /permission/perm_r/reply"));
        assert!(calls[2].1.contains(r#""reply":"once""#));
    }
}
