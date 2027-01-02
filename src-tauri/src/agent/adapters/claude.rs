//! Claude Code CLI driver over its `--output-format stream-json` / `--input-format stream-json`
//! bidirectional control protocol, ported from T3 Code (MIT) and `agent-host`.
use crate::agent::requests::Policy;
use crate::{
    agent::{
        adapter::{Adapter, Driver, Emit, Event, Launch, Probe, TokenUsage, ToolState, Turn},
        process::{Process, Writer},
        Effort, Mode, ModelInfo, Status,
    },
    usage::{Limits, UsageWindow, WindowKind},
};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex, MutexGuard, PoisonError,
    },
    time::Duration,
};

const HIDDEN_TOOL_PREFIX: &str = "mcp__xim3k-agents__";
const MAX_TOOL_INPUT_STR: usize = 500;
const MAX_TOOL_OUTPUT: usize = 4000;
const MAX_PLAN_TEXT: usize = 20_000;
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const INIT_TIMEOUT: Duration = Duration::from_secs(30);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(15);
const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);

pub const DRIVER: Driver = Driver {
    kind: "claude",
    label: "Claude",
    binaries: &["claude"],
    home_env: Some("CLAUDE_CONFIG_DIR"),
    login_args: &[],
    open,
    models,
    usage,
};

fn open(launch: Launch) -> Result<Box<dyn Adapter>, String> {
    Ok(Box::new(ClaudeAdapter::new(launch)))
}

fn models(probe: &Probe) -> Result<Vec<ModelInfo>, String> {
    let mut command = crate::io::command(&probe.cli);
    command
        .args(["auth", "status", "--json"])
        .envs(probe.env.iter().cloned());
    let output = crate::io::run_process(command, std::time::Duration::from_secs(8))?;
    if serde_json::from_str::<Value>(&output)
        .ok()
        .is_none_or(|v| v["loggedIn"] != true)
    {
        return Err("Connect Claude Code in Providers.".into());
    }
    let (init, _) = run_probe(probe, false)?;
    parse_models(&init)
}

fn usage(probe: &Probe) -> Result<Limits, String> {
    let (_, usage_resp) = run_probe(probe, true)?;
    let resp = usage_resp.ok_or("Claude CLI returned no usage response.")?;
    Ok(parse_limits(&resp))
}

struct ToolEntry {
    name: String,
    input: Value,
}

#[derive(Default)]
struct StreamState {
    message_id: String,
    streamed_thinking: HashSet<Option<u64>>,
    tools: HashMap<String, ToolEntry>,
    last_cost: f64,
    resumed: bool,
    turn_active: bool,
    turn_id: u64,
    previous_usage: TokenUsage,
    message_usage: TokenUsage,
}

struct Shared {
    emit: Emit,
    mcp_tool_prefix: Option<String>,
    dropped: AtomicBool,
    exited: AtomicBool,
    limits_busy: AtomicBool,
    interrupted: AtomicBool,
    next_req_id: AtomicU64,
    pending: Mutex<HashMap<String, mpsc::Sender<Value>>>,
    writer: Mutex<Option<Writer>>,
    stream: Mutex<StreamState>,
}

impl Shared {
    fn new(emit: Emit, mcp_name: Option<&str>, resumed: bool) -> Arc<Self> {
        Arc::new(Self {
            emit,
            mcp_tool_prefix: mcp_name.map(|n| format!("mcp__{n}__")),
            dropped: AtomicBool::new(false),
            exited: AtomicBool::new(false),
            limits_busy: AtomicBool::new(false),
            interrupted: AtomicBool::new(false),
            next_req_id: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
            writer: Mutex::new(None),
            stream: Mutex::new(StreamState {
                resumed,
                ..StreamState::default()
            }),
        })
    }

    fn next_id(&self) -> String {
        let n = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        format!("req-{n}")
    }

    fn is_hidden_tool(&self, name: &str) -> bool {
        name.starts_with(HIDDEN_TOOL_PREFIX)
            || self
                .mcp_tool_prefix
                .as_deref()
                .is_some_and(|p| name.starts_with(p))
    }
}

struct ClaudeAdapter {
    launch: Launch,
    process: Option<Process>,
    shared: Arc<Shared>,
    model: Option<String>,
    effort: Option<Effort>,
    mode: Mode,
}

impl ClaudeAdapter {
    fn new(launch: Launch) -> Self {
        let shared = Shared::new(
            Arc::clone(&launch.emit),
            launch.mcp.as_ref().map(|m| m.name),
            launch.resume.is_some(),
        );
        Self {
            launch,
            process: None,
            shared,
            model: None,
            effort: None,
            mode: Mode::Chat,
        }
    }

    fn spawn_and_init(&mut self, turn: &Turn) -> Result<(), String> {
        let args = build_session_args(&self.launch, turn);
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let shared = Arc::clone(&self.shared);
        let shared_exit = Arc::clone(&self.shared);
        let process = Process::spawn(
            &self.launch.cli,
            &arg_refs,
            Some(&self.launch.cwd),
            &self.launch.env,
            move |line, writer| handle_line(line, &|v| writer.json(v), &shared),
            move |stderr_tail| handle_exit(&shared_exit, &stderr_tail),
        )?;
        let writer = process.writer().clone();
        *lock(&self.shared.writer) = Some(writer.clone());
        self.process = Some(process);

        if let Err(err) = send_control(
            &writer,
            &self.shared,
            json!({"subtype": "initialize"}),
            INIT_TIMEOUT,
        ) {
            self.cleanup_dead_process();
            return Err(err);
        }

        self.model = turn.model.filter(|m| !m.is_empty()).map(str::to_owned);
        self.effort = turn.effort;
        self.mode = turn.mode;
        Ok(())
    }

    fn cleanup_dead_process(&mut self) {
        lock(&self.shared.writer).take();
        lock(&self.shared.pending).clear();
        self.process.take();
    }

    fn configure_live(&mut self, writer: &Writer, turn: &Turn) -> Result<(), String> {
        let wanted_model = turn.model.filter(|m| !m.is_empty());
        if wanted_model != self.model.as_deref() {
            let payload = match wanted_model {
                Some(m) => json!({"subtype": "set_model", "model": m}),
                None => json!({"subtype": "set_model", "model": Value::Null}),
            };
            send_control(writer, &self.shared, payload, CONTROL_TIMEOUT)?;
            self.model = wanted_model.map(str::to_owned);
        }

        if turn.mode != self.mode {
            send_control(
                writer,
                &self.shared,
                json!({"subtype": "set_permission_mode", "mode": mode_str(turn.mode, self.launch.policy)}),
                CONTROL_TIMEOUT,
            )?;
            self.mode = turn.mode;
        }

        if turn.effort != self.effort {
            let effort_val = turn.effort.map_or(Value::Null, |e| json!(effort_str(e)));
            let _ = send_control(
                writer,
                &self.shared,
                json!({"subtype": "apply_flag_settings", "settings": {"effortLevel": effort_val}}),
                CONTROL_TIMEOUT,
            );
            self.effort = turn.effort;
        }
        Ok(())
    }
}

impl Adapter for ClaudeAdapter {
    fn send(&mut self, turn: &Turn) -> Result<(), String> {
        if self.shared.exited.load(Ordering::Acquire) {
            return Err("The Claude process has exited.".into());
        }
        let user_msg = build_user_message(turn)?;
        let is_first = self.process.is_none();
        if is_first {
            self.spawn_and_init(turn)?;
        }
        let writer = self
            .process
            .as_ref()
            .map(|p| p.writer().clone())
            .ok_or("The Claude process is not running.")?;
        if !is_first {
            self.configure_live(&writer, turn)?;
        }

        self.shared.interrupted.store(false, Ordering::Release);
        {
            let mut stream = lock(&self.shared.stream);
            stream.turn_active = true;
            stream.turn_id += 1;
            stream.previous_usage = TokenUsage::default();
            stream.message_usage = TokenUsage::default();
        }
        (self.shared.emit)(Event::Status {
            status: Status::Running,
        });

        if let Err(err) = writer.json(&user_msg) {
            lock(&self.shared.stream).turn_active = false;
            (self.shared.emit)(Event::Error {
                message: err.clone(),
            });
            (self.shared.emit)(Event::Status {
                status: Status::Error,
            });
            return Err(err);
        }
        Ok(())
    }

    fn interrupt(&mut self) -> Result<(), String> {
        if self.shared.exited.load(Ordering::Acquire) || !lock(&self.shared.stream).turn_active {
            return Ok(());
        }
        let Some(writer) = self.process.as_ref().map(|p| p.writer().clone()) else {
            return Ok(());
        };
        self.shared.interrupted.store(true, Ordering::Release);
        let _ = send_control(
            &writer,
            &self.shared,
            json!({"subtype": "interrupt"}),
            INTERRUPT_TIMEOUT,
        );
        Ok(())
    }
}

impl Drop for ClaudeAdapter {
    fn drop(&mut self) {
        self.shared.dropped.store(true, Ordering::Release);
        lock(&self.shared.writer).take();
        lock(&self.shared.pending).clear();
        self.process.take();
    }
}

fn run_probe(probe: &Probe, fetch_usage: bool) -> Result<(Value, Option<Value>), String> {
    let args = [
        "--output-format",
        "stream-json",
        "--verbose",
        "--input-format",
        "stream-json",
        "--setting-sources",
        "user",
    ];
    let pending: Arc<Mutex<HashMap<String, mpsc::Sender<Value>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let stderr_buf: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let pending_line = Arc::clone(&pending);
    let pending_exit = Arc::clone(&pending);
    let stderr_exit = Arc::clone(&stderr_buf);

    let process = Process::spawn(
        &probe.cli,
        &args,
        None,
        &probe.env,
        move |line, _writer| {
            let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
                return;
            };
            if msg["type"].as_str() == Some("control_response") {
                if let Some(id) = msg["response"]["request_id"].as_str() {
                    if let Some(tx) = lock(&pending_line).remove(id) {
                        let _ = tx.send(msg["response"].clone());
                    }
                }
            }
        },
        move |tail| {
            *lock(&stderr_exit) = tail;
            lock(&pending_exit).clear();
        },
    )?;

    let writer = process.writer();
    let init = probe_control(
        writer,
        &pending,
        &stderr_buf,
        "probe-init",
        json!({"subtype": "initialize"}),
    )?;
    let usage = if fetch_usage {
        Some(probe_control(
            writer,
            &pending,
            &stderr_buf,
            "probe-usage",
            json!({"subtype": "get_usage", "skip_behaviors": true}),
        )?)
    } else {
        None
    };
    drop(process);
    Ok((init, usage))
}

fn probe_control(
    writer: &Writer,
    pending: &Mutex<HashMap<String, mpsc::Sender<Value>>>,
    stderr_buf: &Mutex<String>,
    req_id: &str,
    request: Value,
) -> Result<Value, String> {
    let (tx, rx) = mpsc::channel();
    lock(pending).insert(req_id.to_owned(), tx);
    let envelope = json!({
        "type": "control_request",
        "request_id": req_id,
        "request": request,
    });
    if let Err(err) = writer.json(&envelope) {
        lock(pending).remove(req_id);
        return Err(err);
    }
    match rx.recv_timeout(PROBE_TIMEOUT) {
        Ok(resp) => decode_control_response(resp),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            let tail = lock(stderr_buf).trim().to_owned();
            if tail.is_empty() {
                Err("Claude CLI exited before answering.".into())
            } else {
                Err(format!("Claude CLI exited before answering: {tail}"))
            }
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            lock(pending).remove(req_id);
            Err("Claude CLI request timed out.".into())
        }
    }
}

fn send_control(
    writer: &Writer,
    shared: &Shared,
    request: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let req_id = shared.next_id();
    let (tx, rx) = mpsc::channel();
    lock(&shared.pending).insert(req_id.clone(), tx);
    let envelope = json!({
        "type": "control_request",
        "request_id": req_id,
        "request": request,
    });
    if let Err(err) = writer.json(&envelope) {
        lock(&shared.pending).remove(&req_id);
        return Err(err);
    }
    match rx.recv_timeout(timeout) {
        Ok(resp) => decode_control_response(resp),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err("Claude CLI closed before answering control request.".into())
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            lock(&shared.pending).remove(&req_id);
            Err("Claude CLI control request timed out.".into())
        }
    }
}

fn decode_control_response(resp: Value) -> Result<Value, String> {
    if resp["subtype"].as_str() == Some("success") {
        Ok(resp.get("response").cloned().unwrap_or(Value::Null))
    } else {
        let msg = resp["error"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("Claude CLI control request failed.");
        Err(msg.to_owned())
    }
}

fn handle_exit(shared: &Arc<Shared>, stderr_tail: &str) {
    shared.exited.store(true, Ordering::Release);
    lock(&shared.writer).take();
    lock(&shared.pending).clear();
    if shared.dropped.load(Ordering::Acquire) {
        return;
    }
    let was_active = {
        let mut st = lock(&shared.stream);
        std::mem::take(&mut st.turn_active)
    };
    if was_active {
        let tail = stderr_tail.trim();
        let message = if tail.is_empty() {
            "Claude CLI exited unexpectedly.".to_owned()
        } else {
            format!("Claude CLI exited unexpectedly: {}", trunc(tail, 1000))
        };
        (shared.emit)(Event::Error { message });
        (shared.emit)(Event::Status {
            status: Status::Error,
        });
    }
    (shared.emit)(Event::Exited);
}

fn spawn_push_limits(shared: &Arc<Shared>) {
    if shared.dropped.load(Ordering::Acquire)
        || shared.exited.load(Ordering::Acquire)
        || shared
            .limits_busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
    {
        return;
    }
    let Some(writer) = lock(&shared.writer).clone() else {
        shared.limits_busy.store(false, Ordering::Release);
        return;
    };
    let shared = Arc::clone(shared);
    std::thread::spawn(move || {
        if let Ok(resp) = send_control(
            &writer,
            &shared,
            json!({"subtype": "get_usage", "skip_behaviors": true}),
            CONTROL_TIMEOUT,
        ) {
            if !shared.dropped.load(Ordering::Acquire) {
                (shared.emit)(Event::Usage(parse_limits(&resp)));
            }
        }
        shared.limits_busy.store(false, Ordering::Release);
    });
}

fn handle_line(
    line: &str,
    send_reply: &dyn Fn(&Value) -> Result<(), String>,
    shared: &Arc<Shared>,
) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
        return;
    };
    match msg["type"].as_str() {
        Some("control_response") => {
            if let Some(id) = msg["response"]["request_id"].as_str() {
                if let Some(tx) = lock(&shared.pending).remove(id) {
                    let _ = tx.send(msg["response"].clone());
                }
            }
        }
        Some("control_cancel_request") => (shared.emit)(Event::Resolved(msg["request_id"].clone())),
        Some("control_request") => {
            let Some(req_id) = msg["request_id"].as_str() else {
                return;
            };
            let req = &msg["request"];
            let reply = match req["subtype"].as_str() {
                Some("can_use_tool") => {
                    use crate::agent::requests::{Decision, Detail, Request};
                    let denied = json!({"type":"control_response","response":{"subtype":"success",
                        "request_id":req_id,"response":{"behavior":"deny","message":"Tool use denied"}}});
                    let stream = lock(&shared.stream);
                    let turn = stream.turn_id;
                    let active = stream.turn_active;
                    drop(stream);
                    let name = req["tool_name"]
                        .as_str()
                        .and_then(super::codex::review_text);
                    let ask = name.as_deref() == Some("AskUserQuestion");
                    let questions = if ask {
                        crate::agent::requests::questions(&req["input"]["questions"], true)
                    } else {
                        None
                    };
                    let input = if ask {
                        questions.as_ref().map(|_| String::new())
                    } else {
                        super::codex::review_text(&req["input"].to_string())
                    };
                    let writer = lock(&shared.writer).clone();
                    if let (true, Some(writer), Some(name), Some(input)) =
                        (active && req["input"].is_object(), writer, name, input)
                    {
                        let weak = Arc::downgrade(shared);
                        let mut allow = json!({"behavior":"allow","updatedInput":req["input"]});
                        if let Some(tid) = req["tool_use_id"].as_str() {
                            allow["toolUseID"] = json!(tid);
                        }
                        (shared.emit)(Event::Request(Request {
                            rpc_id: json!(req_id),
                            turn: turn.to_string(),
                            timeout_ms: None,
                            detail: if let Some(questions) = questions {
                                Detail::Input { questions }
                            } else {
                                Detail::Tool { name, input }
                            },
                            reply: Box::new(move |decision| {
                                let shared = weak.upgrade().ok_or("Connection closed")?;
                                let stream = lock(&shared.stream);
                                if !stream.turn_active
                                    || stream.turn_id != turn
                                    || shared.interrupted.load(Ordering::Acquire)
                                {
                                    return Err("Turn ended".into());
                                }
                                drop(stream);
                                let mut response = denied;
                                match decision {
                                    Decision::Answer { answers } if ask => {
                                        let questions = allow["updatedInput"]["questions"]
                                            .as_array()
                                            .ok_or("Missing questions")?;
                                        let mapped: serde_json::Map<String, Value> = questions
                                            .iter()
                                            .zip(answers)
                                            .map(|(q, values)| {
                                                (
                                                    q["question"]
                                                        .as_str()
                                                        .unwrap_or_default()
                                                        .into(),
                                                    json!(values.join(", ")),
                                                )
                                            })
                                            .collect();
                                        allow["updatedInput"]["answers"] = Value::Object(mapped);
                                        response["response"]["response"] = allow;
                                    }
                                    Decision::Approve if !ask => {
                                        response["response"]["response"] = allow
                                    }
                                    Decision::Cancel => {
                                        response["response"]["response"]["interrupt"] = json!(true)
                                    }
                                    _ => {}
                                }
                                writer.json(&response)
                            }),
                        }));
                        return;
                    }
                    denied
                }
                Some("elicitation") => json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": req_id,
                        "response": {"action": "decline"},
                    }
                }),
                _ => json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "error",
                        "request_id": req_id,
                        "error": "Unsupported control request",
                    }
                }),
            };
            let _ = send_reply(&reply);
        }
        Some("system") if msg["subtype"].as_str() == Some("init") => {
            if let Some(sid) = msg["session_id"].as_str() {
                (shared.emit)(Event::Session {
                    provider_session_id: sid.to_owned(),
                    model: msg["model"].as_str().map(str::to_owned),
                });
            }
        }
        Some("stream_event") => {
            if msg.get("parent_tool_use_id").is_some_and(|v| !v.is_null()) {
                return;
            }
            let ev = &msg["event"];
            let usage = stream_token_usage(&mut lock(&shared.stream), ev);
            if let Some(usage) = usage {
                (shared.emit)(Event::Tokens { usage });
            }
            match ev["type"].as_str() {
                Some("message_start") => {
                    let usage = &ev["message"]["usage"];
                    if let Some(input) = usage["input_tokens"].as_u64() {
                        let used = input
                            .saturating_add(usage["cache_read_input_tokens"].as_u64().unwrap_or(0))
                            .saturating_add(
                                usage["cache_creation_input_tokens"].as_u64().unwrap_or(0),
                            );
                        (shared.emit)(Event::Context {
                            used,
                            capacity: None,
                        });
                    }
                    if let Some(id) = ev["message"]["id"].as_str() {
                        let mut st = lock(&shared.stream);
                        st.message_id = id.to_owned();
                        st.streamed_thinking.clear();
                    }
                }
                Some("content_block_delta")
                    if ev["delta"]["type"].as_str() == Some("thinking_delta") =>
                {
                    if let Some(delta) = ev["delta"]["thinking"].as_str().filter(|s| !s.is_empty())
                    {
                        let message_id = {
                            let mut st = lock(&shared.stream);
                            st.streamed_thinking.insert(ev["index"].as_u64());
                            if st.message_id.is_empty() {
                                "msg".to_owned()
                            } else {
                                st.message_id.clone()
                            }
                        };
                        (shared.emit)(Event::Thinking {
                            message_id,
                            delta: delta.to_owned(),
                        });
                    }
                }
                Some("content_block_delta")
                    if ev["delta"]["type"].as_str() == Some("text_delta") =>
                {
                    if let Some(delta) = ev["delta"]["text"].as_str() {
                        if !delta.is_empty() {
                            let message_id = {
                                let st = lock(&shared.stream);
                                if st.message_id.is_empty() {
                                    "msg".to_owned()
                                } else {
                                    st.message_id.clone()
                                }
                            };
                            (shared.emit)(Event::Text {
                                message_id,
                                delta: delta.to_owned(),
                            });
                        }
                    }
                }
                _ => {}
            }
        }
        Some("assistant") => {
            let Some(blocks) = msg["message"]["content"].as_array() else {
                return;
            };
            for (index, b) in blocks.iter().enumerate() {
                if b["type"].as_str() == Some("thinking") && msg["parent_tool_use_id"].is_null() {
                    if let Some(delta) = b["thinking"].as_str().filter(|s| !s.is_empty()) {
                        let message_id = {
                            let st = lock(&shared.stream);
                            let id = msg["message"]["id"].as_str().unwrap_or(&st.message_id);
                            if id == st.message_id
                                && (st.streamed_thinking.contains(&Some(index as u64))
                                    || st.streamed_thinking.contains(&None))
                            {
                                continue;
                            }
                            if id.is_empty() {
                                "msg".to_owned()
                            } else {
                                id.to_owned()
                            }
                        };
                        (shared.emit)(Event::Thinking {
                            message_id,
                            delta: delta.to_owned(),
                        });
                    }
                }
                if b["type"].as_str() != Some("tool_use") {
                    continue;
                }
                let (Some(id), Some(name)) = (b["id"].as_str(), b["name"].as_str()) else {
                    continue;
                };
                let raw_input = b.get("input").unwrap_or(&Value::Null);
                if name == "ExitPlanMode" {
                    if let Some(plan) = raw_input["plan"].as_str() {
                        (shared.emit)(Event::Text {
                            message_id: format!("plan-{id}"),
                            delta: trunc(plan, MAX_PLAN_TEXT),
                        });
                    }
                }
                let hidden = shared.is_hidden_tool(name);
                let input = if hidden {
                    Value::Null
                } else {
                    trunc_value(raw_input)
                };
                lock(&shared.stream).tools.insert(
                    id.to_owned(),
                    ToolEntry {
                        name: name.to_owned(),
                        input: input.clone(),
                    },
                );
                if !hidden {
                    (shared.emit)(Event::Tool {
                        tool_use_id: id.to_owned(),
                        name: name.to_owned(),
                        input,
                        state: ToolState::Started,
                        output: None,
                    });
                }
            }
        }
        Some("user") => {
            let Some(blocks) = msg["message"]["content"].as_array() else {
                return;
            };
            for b in blocks {
                if b["type"].as_str() != Some("tool_result") {
                    continue;
                }
                let Some(id) = b["tool_use_id"].as_str() else {
                    continue;
                };
                let is_error = b["is_error"].as_bool().unwrap_or(false);
                let prev = lock(&shared.stream).tools.remove(id);
                if prev
                    .as_ref()
                    .is_some_and(|t| shared.is_hidden_tool(&t.name))
                {
                    continue;
                }
                let out = extract_tool_result_text(&b["content"]);
                let (name, input) = prev.map_or_else(
                    || (String::new(), Value::Object(Map::new())),
                    |t| (t.name, t.input),
                );
                let output = if matches!(name.as_str(), "Bash" | "BashOutput") {
                    let stdout = msg["tool_use_result"]["stdout"]
                        .as_str()
                        .filter(|s| !s.is_empty());
                    super::tool_output_tail(if is_error {
                        &out
                    } else {
                        stdout.unwrap_or(&out)
                    })
                    .to_owned()
                } else if blocks.len() == 1
                    && matches!(name.as_str(), "Edit" | "MultiEdit" | "Write")
                {
                    file_edit_patch(&msg["tool_use_result"])
                        .unwrap_or_else(|| trunc(&out, MAX_TOOL_OUTPUT))
                } else {
                    trunc(&out, MAX_TOOL_OUTPUT)
                };
                (shared.emit)(Event::Tool {
                    tool_use_id: id.to_owned(),
                    name,
                    input,
                    state: if is_error {
                        ToolState::Error
                    } else {
                        ToolState::Done
                    },
                    output: Some(output),
                });
            }
        }
        Some("rate_limit_event") => spawn_push_limits(shared),
        Some("result") => {
            let total_cost = msg["total_cost_usd"].as_f64();
            let duration_ms = msg["duration_ms"].as_u64().unwrap_or(0);
            let (turn_cost, resumed) = {
                let mut st = lock(&shared.stream);
                st.turn_active = false;
                st.tools.clear();
                st.message_id.clear();
                st.streamed_thinking.clear();
                let turn_cost = total_cost.map(|c| c - st.last_cost);
                if let Some(c) = total_cost {
                    st.last_cost = c;
                }
                let resumed = st.resumed;
                st.resumed = false;
                (turn_cost, resumed)
            };
            let usage = parse_token_usage(msg.get("usage"), if resumed { None } else { turn_cost });
            let subtype = msg["subtype"].as_str().unwrap_or("error");
            let is_error = msg["is_error"].as_bool().unwrap_or(false);
            let interrupted = shared.interrupted.swap(false, Ordering::AcqRel);
            if (subtype == "success" && !is_error) || interrupted {
                (shared.emit)(Event::Done {
                    duration_ms,
                    cost_usd: turn_cost,
                    usage,
                });
                (shared.emit)(Event::Status {
                    status: Status::Idle,
                });
                spawn_push_limits(shared);
            } else {
                let detail = msg["errors"]
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join("; ")
                    })
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| subtype.to_owned());
                (shared.emit)(Event::Error {
                    message: format!("Claude run failed: {detail}"),
                });
                (shared.emit)(Event::Status {
                    status: Status::Error,
                });
            }
        }
        _ => {}
    }
}

fn build_session_args(launch: &Launch, turn: &Turn) -> Vec<String> {
    let mut args = vec![
        "--output-format".into(),
        "stream-json".into(),
        "--input-format".into(),
        "stream-json".into(),
        "--verbose".into(),
        "--include-partial-messages".into(),
        "--permission-mode".into(),
        mode_str(turn.mode, launch.policy).into(),
        "--permission-prompt-tool=stdio".into(),
        "--setting-sources".into(),
        if launch.ephemeral {
            String::new()
        } else {
            "user,project,local".into()
        },
    ];
    if launch.policy == Policy::Full && !launch.ephemeral {
        args.push("--allow-dangerously-skip-permissions".into());
    }
    if launch.ephemeral {
        args.extend(
            [
                "--no-session-persistence",
                "--tools=",
                "--disallowedTools",
                "*",
                "--disable-slash-commands",
                "--safe-mode",
                "--strict-mcp-config",
                "--mcp-config",
                r#"{"mcpServers":{}}"#,
            ]
            .map(str::to_owned),
        );
    }
    if let Some(resume) = launch.resume.as_deref().filter(|s| !s.is_empty()) {
        push_arg(&mut args, "--resume", resume);
    }
    if let Some(model) = turn.model.filter(|s| !s.is_empty()) {
        push_arg(&mut args, "--model", model);
    }
    if let Some(effort) = turn.effort {
        push_arg(&mut args, "--effort", effort_str(effort));
    }
    if let Some(mcp) = &launch.mcp {
        let cfg = json!({
            "mcpServers": {
                mcp.name: {
                    "type": "http",
                    "url": mcp.url,
                    "headers": {
                        "Authorization": format!("Bearer {}", mcp.token),
                    },
                }
            }
        });
        push_arg(&mut args, "--mcp-config", &cfg.to_string());
    }
    if let Some(instructions) = launch.instructions.as_deref().filter(|s| !s.is_empty()) {
        push_arg(&mut args, "--append-system-prompt", instructions);
    }
    args
}

fn push_arg(args: &mut Vec<String>, flag: &str, value: &str) {
    if value.starts_with('-') {
        args.push(format!("{flag}={value}"));
    } else {
        args.push(flag.into());
        args.push(value.into());
    }
}

fn mode_str(mode: Mode, policy: Policy) -> &'static str {
    match mode {
        Mode::Chat if policy == Policy::Edits => "acceptEdits",
        Mode::Chat if policy == Policy::AutoReview => "auto",
        Mode::Chat if policy == Policy::Full => "bypassPermissions",
        Mode::Chat => "default",
        Mode::Plan => "plan",
    }
}

fn effort_str(effort: Effort) -> &'static str {
    match effort {
        Effort::Minimal => "low",
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::Xhigh => "xhigh",
        Effort::Max => "max",
    }
}

fn build_user_message(turn: &Turn) -> Result<Value, String> {
    let content = if turn.images.is_empty() {
        Value::String(turn.prompt.to_owned())
    } else {
        let mut blocks = Vec::with_capacity(turn.images.len() + 1);
        for img in turn.images {
            let mime = img.mime.trim().to_ascii_lowercase();
            if !matches!(
                mime.as_str(),
                "image/png" | "image/jpeg" | "image/gif" | "image/webp"
            ) {
                return Err(format!("Unsupported image MIME type: {}", img.mime));
            }
            let bytes = fs::read(&img.path)
                .map_err(|e| format!("Could not read image {}: {e}", img.path.display()))?;
            if bytes.len() > MAX_IMAGE_BYTES {
                return Err(format!(
                    "Image {} exceeds the 8 MB limit.",
                    img.path.display()
                ));
            }
            blocks.push(json!({
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": mime,
                    "data": encode_base64(&bytes),
                }
            }));
        }
        blocks.push(json!({"type": "text", "text": turn.prompt}));
        Value::Array(blocks)
    };
    Ok(json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": content,
        },
        "parent_tool_use_id": Value::Null,
    }))
}

fn parse_models(init: &Value) -> Result<Vec<ModelInfo>, String> {
    let arr = init["models"]
        .as_array()
        .ok_or("Claude CLI initialize response had no models list.")?;
    let mut out = Vec::with_capacity(arr.len());
    for m in arr {
        let Some(id) = m["value"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let name = m["displayName"].as_str().unwrap_or(id).to_owned();
        let description = m["description"].as_str().unwrap_or("").to_owned();
        let supports_effort = m["supportsEffort"].as_bool().unwrap_or(false);
        let effort_levels = m["supportedEffortLevels"]
            .as_array()
            .map(|levels| {
                levels
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        out.push(ModelInfo {
            supports_images: None,
            id: id.to_owned(),
            name,
            description,
            supports_effort,
            effort_levels,
        });
    }
    Ok(out)
}

fn parse_limits(r: &Value) -> Limits {
    let plan = r["subscription_type"].as_str().map(str::to_owned);
    let available = r["rate_limits_available"].as_bool().unwrap_or(false);
    let rl = &r["rate_limits"];
    if !available || !rl.is_object() {
        return Limits {
            plan,
            windows: Vec::new(),
            unavailable: Some(
                "No plan limits for this login (API key or third-party provider)".into(),
            ),
            ..Default::default()
        };
    }

    let mut windows = Vec::new();
    if let Some(rows) = rl["limits"].as_array().filter(|rows| !rows.is_empty()) {
        for l in rows {
            let scope = l["scope"]["model"]["display_name"]
                .as_str()
                .or_else(|| l["scope"]["surface"]["display_name"].as_str());
            if !l["percent"]
                .as_f64()
                .is_some_and(|v| (0.0..=100.0).contains(&v))
            {
                continue;
            }
            let (id, kind, label) = match l["group"].as_str() {
                Some("session") => ("session", WindowKind::Session, "5-hour"),
                Some("weekly") => ("weekly", WindowKind::Weekly, "Weekly"),
                Some("monthly") => ("monthly", WindowKind::Other, "Monthly"),
                _ => continue,
            };
            let (id, label) = match scope {
                Some(scope) => (
                    format!("{id}-{}", slug(scope)),
                    format!("{label} \u{b7} {scope}"),
                ),
                None => (id.to_owned(), label.to_owned()),
            };
            let mut window = make_window(&id, kind, &label, &l["percent"], &l["resets_at"]);
            use crate::usage::LimitScope;
            window.scope = if l["scope"].is_null() {
                LimitScope::Account
            } else if let Some(id) = l["scope"]["model"]["id"].as_str() {
                LimitScope::Model(id.to_owned())
            } else if let Some(id) = l["scope"]["surface"]["id"].as_str() {
                LimitScope::Surface(id.to_owned())
            } else {
                LimitScope::Unknown
            };
            windows.push(window);
        }
    } else {
        const FIXED: [(&str, WindowKind, &str); 5] = [
            ("five_hour", WindowKind::Session, "5-hour"),
            ("monthly", WindowKind::Other, "Monthly"),
            ("seven_day", WindowKind::Weekly, "Weekly"),
            ("seven_day_opus", WindowKind::Other, "Weekly · Opus"),
            ("seven_day_sonnet", WindowKind::Other, "Weekly · Sonnet"),
        ];
        for (key, kind, label) in FIXED {
            let entry = &rl[key];
            if entry["utilization"]
                .as_f64()
                .is_some_and(|v| (0.0..=100.0).contains(&v))
            {
                windows.push(make_window(
                    key,
                    kind,
                    label,
                    &entry["utilization"],
                    &entry["resets_at"],
                ));
            }
        }
    }

    Limits {
        plan,
        windows,
        unavailable: None,
        ..Default::default()
    }
}

fn make_window(
    id: &str,
    kind: WindowKind,
    label: &str,
    used: &Value,
    resets_at: &Value,
) -> UsageWindow {
    let pct = used
        .as_f64()
        .filter(|v| v.is_finite())
        .unwrap_or(0.0)
        .clamp(0.0, 100.0);
    UsageWindow {
        scope: match id {
            "five_hour" | "monthly" | "seven_day" => crate::usage::LimitScope::Account,
            "seven_day_opus" | "seven_day_sonnet" => {
                crate::usage::LimitScope::ModelFamily(id[10..].to_owned())
            }
            _ => Default::default(),
        },
        duration_minutes: match id {
            "five_hour" | "session" => Some(300),
            "seven_day" | "weekly" => Some(10080),
            _ => None,
        },
        id: id.to_owned(),
        kind,
        label: label.to_owned(),
        used_percent: pct,
        resets_at: normalize_resets_at(resets_at),
    }
}

fn stream_token_usage(state: &mut StreamState, event: &Value) -> Option<TokenUsage> {
    let usage = match event["type"].as_str()? {
        "message_start" => {
            state.previous_usage.accumulate(state.message_usage);
            state.message_usage = TokenUsage::default();
            &event["message"]["usage"]
        }
        "message_delta" => &event["usage"],
        _ => return None,
    };
    if !usage.is_object() {
        return None;
    }
    let current = &mut state.message_usage;
    current.input_tokens = usage["input_tokens"]
        .as_u64()
        .unwrap_or(current.input_tokens);
    current.output_tokens = usage["output_tokens"]
        .as_u64()
        .unwrap_or(current.output_tokens);
    current.cache_read_tokens = usage["cache_read_input_tokens"]
        .as_u64()
        .unwrap_or(current.cache_read_tokens);
    current.cache_write_tokens = usage["cache_creation_input_tokens"]
        .as_u64()
        .unwrap_or(current.cache_write_tokens);
    let mut total = state.previous_usage;
    total.accumulate(*current);
    Some(total)
}

fn parse_token_usage(u: Option<&Value>, cost_usd: Option<f64>) -> Option<TokenUsage> {
    let u = u.filter(|v| v.is_object())?;
    let count = |key: &str| {
        u[key]
            .as_u64()
            .or_else(|| u[key].as_f64().filter(|f| *f >= 0.0).map(|f| f as u64))
            .unwrap_or(0)
    };
    Some(TokenUsage {
        reasoning_tokens: None,
        input_tokens: count("input_tokens"),
        output_tokens: count("output_tokens"),
        cache_read_tokens: count("cache_read_input_tokens"),
        cache_write_tokens: count("cache_creation_input_tokens"),
        cost_usd,
    })
}

fn file_edit_patch(result: &Value) -> Option<String> {
    use std::fmt::Write as _;

    let path = result["filePath"].as_str()?;
    let hunks = result["structuredPatch"].as_array()?;
    if hunks.is_empty() {
        return None;
    }
    let mut patch = format!("--- {path}\n+++ {path}");
    for hunk in hunks {
        let old_start = hunk["oldStart"].as_u64()?;
        let old_lines = hunk["oldLines"].as_u64()?;
        let new_start = hunk["newStart"].as_u64()?;
        let new_lines = hunk["newLines"].as_u64()?;
        let _ = write!(
            patch,
            "\n@@ -{old_start},{old_lines} +{new_start},{new_lines} @@"
        );
        for line in hunk["lines"].as_array()? {
            patch.push('\n');
            patch.push_str(line.as_str()?);
        }
    }
    Some(patch)
}

fn extract_tool_result_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(items) => {
            let mut out = String::new();
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push('\n');
                }
                if item["type"].as_str() == Some("text") {
                    if let Some(t) = item["text"].as_str() {
                        out.push_str(t);
                    }
                } else {
                    let kind = item["type"].as_str().unwrap_or("unknown");
                    out.push('[');
                    out.push_str(kind);
                    out.push(']');
                }
            }
            out
        }
        _ => String::new(),
    }
}

fn trunc_value(v: &Value) -> Value {
    match v {
        Value::Null => Value::Object(Map::new()),
        Value::String(s) => Value::String(trunc(s, MAX_TOOL_INPUT_STR)),
        Value::Array(arr) => Value::Array(arr.iter().take(32).map(trunc_value).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .take(32)
                .map(|(k, val)| (k.clone(), trunc_value(val)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn trunc(s: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if s.len() <= max_chars || s.char_indices().nth(max_chars).is_none() {
        return s.to_owned();
    }
    let cut = s.char_indices().nth(max_chars - 1).map_or(0, |(i, _)| i);
    let mut out = String::with_capacity(cut + '…'.len_utf8());
    out.push_str(&s[..cut]);
    out.push('…');
    out
}

fn slug(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_dash = true;
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() {
            out.push(b.to_ascii_lowercase() as char);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    if out.ends_with('-') {
        out.pop();
    }
    out
}

fn normalize_resets_at(v: &Value) -> Option<String> {
    match v {
        Value::Number(n) => {
            let secs = n.as_f64()?;
            if !secs.is_finite() || secs < 0.0 {
                return None;
            }
            let ms = (secs * 1000.0).round();
            if ms < 0.0 || ms > u64::MAX as f64 {
                return None;
            }
            Some(iso_utc(ms as u64))
        }
        Value::String(s) => parse_iso_utc_ms(s).map(iso_utc),
        _ => None,
    }
}

fn parse_iso_utc_ms(raw: &str) -> Option<u64> {
    let b = raw.trim().as_bytes();
    if b.len() < 20
        || b[4] != b'-'
        || b[7] != b'-'
        || !matches!(b[10], b'T' | b't' | b' ')
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let year: i64 = std::str::from_utf8(&b[0..4]).ok()?.parse().ok()?;
    let month: u32 = std::str::from_utf8(&b[5..7]).ok()?.parse().ok()?;
    let day: u32 = std::str::from_utf8(&b[8..10]).ok()?.parse().ok()?;
    let hour: u32 = std::str::from_utf8(&b[11..13]).ok()?.parse().ok()?;
    let min: u32 = std::str::from_utf8(&b[14..16]).ok()?.parse().ok()?;
    let sec: u32 = std::str::from_utf8(&b[17..19]).ok()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    let mut i = 19;
    let mut ms: u32 = 0;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return None;
        }
        let mut mul = 100;
        for &digit in &b[start..i.min(start + 3)] {
            ms += u32::from(digit - b'0') * mul;
            mul /= 10;
        }
    }
    let tz_offset_secs: i64 = match b.get(i).copied() {
        Some(b'Z' | b'z') if i + 1 == b.len() => 0,
        Some(sign @ (b'+' | b'-')) => {
            let rest = &b[i + 1..];
            let (oh, om) = if rest.len() == 5 && rest[2] == b':' {
                (&rest[0..2], &rest[3..5])
            } else if rest.len() == 4 {
                (&rest[0..2], &rest[2..4])
            } else {
                return None;
            };
            let oh: i64 = std::str::from_utf8(oh).ok()?.parse().ok()?;
            let om: i64 = std::str::from_utf8(om).ok()?.parse().ok()?;
            if oh > 23 || om > 59 {
                return None;
            }
            let total = oh * 3600 + om * 60;
            if sign == b'+' {
                total
            } else {
                -total
            }
        }
        _ => return None,
    };
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + i64::from(hour) * 3600 + i64::from(min) * 60 + i64::from(sec)
        - tz_offset_secs;
    if secs < 0 {
        return None;
    }
    Some(secs as u64 * 1000 + u64::from(ms))
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = y - i64::from(m <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(m);
    let doy = (153 * if m > 2 { m - 3 } else { m + 9 } + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn iso_utc(ms: u64) -> String {
    let (secs, millis) = (ms / 1000, ms % 1000);
    let rem = secs % 86_400;
    let z = (secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = *chunk.get(1).unwrap_or(&0) as usize;
        let b2 = *chunk.get(2).unwrap_or(&0) as usize;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[(triple >> 18) & 0x3f] as char);
        out.push(TABLE[(triple >> 12) & 0x3f] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(triple >> 6) & 0x3f] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[triple & 0x3f] as char
        } else {
            '='
        });
    }
    out
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::adapter::{Image, McpEndpoint};
    use std::path::PathBuf;

    fn test_shared(resumed: bool) -> (Arc<Shared>, Arc<Mutex<Vec<Event>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&events);
        let emit: Emit = Arc::new(move |ev| lock(&captured).push(ev));
        (Shared::new(emit, Some("xim3k-agents"), resumed), events)
    }

    #[test]
    fn builds_cli_args_with_mcp_instructions_resume_model_effort_and_mode() {
        let launch = Launch {
            policy: Policy::Ask,
            ephemeral: false,
            cwd: PathBuf::from("/proj"),
            env: vec![],
            cli: PathBuf::from("claude"),
            resume: Some("sess-42".into()),
            mcp: Some(McpEndpoint {
                name: "xim3k-agents",
                url: "http://127.0.0.1:9999/mcp".into(),
                token: "tok123".into(),
            }),
            instructions: Some("-use subagents".into()),
            emit: Arc::new(|_| {}),
        };
        let turn = Turn {
            prompt: "hi",
            images: &[],
            model: Some("opus"),
            effort: Some(Effort::High),
            mode: Mode::Plan,
        };
        let args = build_session_args(&launch, &turn);
        assert!(args
            .windows(2)
            .any(|w| w == ["--output-format", "stream-json"]));
        assert!(args
            .windows(2)
            .any(|w| w == ["--input-format", "stream-json"]));
        assert!(args.contains(&"--verbose".to_owned()));
        assert!(args.contains(&"--include-partial-messages".to_owned()));
        assert!(args.windows(2).any(|w| w == ["--permission-mode", "plan"]));
        assert!(!args.contains(&"--allow-dangerously-skip-permissions".to_owned()));
        assert_eq!(mode_str(Mode::Chat, Policy::Edits), "acceptEdits");
        assert_eq!(mode_str(Mode::Chat, Policy::AutoReview), "auto");
        assert_eq!(mode_str(Mode::Plan, Policy::Edits), "plan");
        assert_eq!(mode_str(Mode::Chat, Policy::Ask), "default");
        assert_eq!(mode_str(Mode::Chat, Policy::Full), "bypassPermissions");
        assert!(args.contains(&"--permission-prompt-tool=stdio".to_owned()));
        assert!(args
            .windows(2)
            .any(|w| w == ["--setting-sources", "user,project,local"]));
        assert!(args.windows(2).any(|w| w == ["--resume", "sess-42"]));
        assert!(args.windows(2).any(|w| w == ["--model", "opus"]));
        assert!(args.windows(2).any(|w| w == ["--effort", "high"]));
        assert!(args.contains(&"--append-system-prompt=-use subagents".to_owned()));
        let mcp_idx = args.iter().position(|a| a == "--mcp-config").unwrap();
        let mcp_json: Value = serde_json::from_str(&args[mcp_idx + 1]).unwrap();
        assert_eq!(mcp_json["mcpServers"]["xim3k-agents"]["type"], "http");
        assert_eq!(
            mcp_json["mcpServers"]["xim3k-agents"]["url"],
            "http://127.0.0.1:9999/mcp"
        );
        assert_eq!(
            mcp_json["mcpServers"]["xim3k-agents"]["headers"]["Authorization"],
            "Bearer tok123"
        );
    }

    #[test]
    fn streams_thinking_and_uses_unstreamed_assistant_blocks() {
        let (shared, events) = test_shared(false);
        for line in [
            r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"checking"}}}"#,
            r#"{"type":"assistant","message":{"id":"m1","content":[{"type":"thinking","thinking":"checking"},{"type":"thinking","thinking":"fallback"}]}}"#,
        ] {
            handle_line(line, &|_| Ok(()), &shared);
        }

        let events = lock(&events);
        assert!(matches!(events.as_slice(), [
            Event::Thinking { message_id, delta },
            Event::Thinking { message_id: fallback_id, delta: fallback },
        ] if message_id == "m1" && delta == "checking" && fallback_id == "m1" && fallback == "fallback"));
    }

    #[test]
    fn streams_structured_edit_patch() {
        let (shared, events) = test_shared(false);
        for line in [
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"e1","name":"Edit","input":{"file_path":"main.rs"}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"e1","content":"edited"}]},"tool_use_result":{"filePath":"main.rs","structuredPatch":[{"oldStart":1,"oldLines":1,"newStart":1,"newLines":1,"lines":["-old","+new"]}]}}"#,
        ] {
            handle_line(line, &|_| Ok(()), &shared);
        }
        let events = lock(&events);
        assert!(
            matches!(events.as_slice(), [_, Event::Tool { state: ToolState::Done, output: Some(out), .. }]
            if out == "--- main.rs\n+++ main.rs\n@@ -1,1 +1,1 @@\n-old\n+new")
        );
    }

    #[test]
    fn maps_stream_json_turn_events_truncation_plan_and_hidden_tools() {
        let (shared, events) = test_shared(false);
        let long_input = "x".repeat(900);
        let long_output = format!("{}tail", "y".repeat(5000));
        let long_plan = "step ".repeat(300);

        let lines = [
            json!({"type": "system", "subtype": "init", "session_id": "prov-1", "model": "claude-x"}),
            json!({"type": "stream_event", "parent_tool_use_id": null, "event": {"type": "message_start", "message": {"id": "m1"}}}),
            json!({"type": "stream_event", "parent_tool_use_id": "sub-1", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "ignored"}}}),
            json!({"type": "stream_event", "parent_tool_use_id": null, "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "ok"}}}),
            json!({"type": "assistant", "message": {"content": [
                {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"c": long_input}},
                {"type": "tool_use", "id": "d1", "name": "mcp__xim3k-agents__delegate_task", "input": {"agent": "a1"}},
                {"type": "tool_use", "id": "p1", "name": "ExitPlanMode", "input": {"plan": long_plan}}
            ]}}),
            json!({"type": "user", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": [{"type": "text", "text": long_output}]},
                {"type": "tool_result", "tool_use_id": "d1", "content": "hidden"},
                {"type": "tool_result", "tool_use_id": "p1", "content": "nope", "is_error": true}
            ]}}),
            json!({"type": "result", "subtype": "success", "is_error": false, "duration_ms": 7, "total_cost_usd": 0.5, "usage": {"input_tokens": 10, "output_tokens": 20, "cache_read_input_tokens": 30, "cache_creation_input_tokens": 40}}),
        ];
        for line in lines {
            handle_line(&line.to_string(), &|_| Ok(()), &shared);
        }

        let evs = lock(&events);
        assert!(
            matches!(&evs[0], Event::Session { provider_session_id, model } if provider_session_id == "prov-1" && model.as_deref() == Some("claude-x"))
        );
        assert!(
            matches!(&evs[1], Event::Text { message_id, delta } if message_id == "m1" && delta == "ok")
        );
        assert!(
            matches!(&evs[2], Event::Tool { tool_use_id, name, input, state: ToolState::Started, output: None } if tool_use_id == "t1" && name == "Bash" && input["c"].as_str().unwrap().chars().count() == 500)
        );
        assert!(
            matches!(&evs[3], Event::Text { message_id, delta } if message_id == "plan-p1" && delta == &long_plan)
        );
        assert!(
            matches!(&evs[4], Event::Tool { tool_use_id, state: ToolState::Started, .. } if tool_use_id == "p1")
        );
        assert!(
            matches!(&evs[5], Event::Tool { tool_use_id, name, state: ToolState::Done, output: Some(out), .. } if tool_use_id == "t1" && name == "Bash" && out.chars().count() == 4000 && out.ends_with("tail"))
        );
        assert!(
            matches!(&evs[6], Event::Tool { tool_use_id, state: ToolState::Error, output: Some(out), .. } if tool_use_id == "p1" && out == "nope")
        );
        assert!(
            matches!(&evs[7], Event::Done { duration_ms: 7, cost_usd: Some(c), usage: Some(u) } if (*c - 0.5).abs() < 1e-9 && u.input_tokens == 10 && u.output_tokens == 20 && u.cache_read_tokens == 30 && u.cache_write_tokens == 40 && u.cost_usd == Some(0.5))
        );
        assert!(matches!(
            &evs[8],
            Event::Status {
                status: Status::Idle
            }
        ));
        assert_eq!(evs.len(), 9);
    }

    #[test]
    fn stream_usage_combines_message_buckets_and_replaces_cumulative_deltas() {
        let mut state = StreamState::default();
        for event in [
            json!({"type":"message_start", "message":{"usage":{"input_tokens":8,"cache_read_input_tokens":16}}}),
            json!({"type":"message_delta", "usage":{"output_tokens":5}}),
            json!({"type":"message_delta", "usage":{"output_tokens":7}}),
        ] {
            assert!(stream_token_usage(&mut state, &event).is_some());
        }
        let total = stream_token_usage(
            &mut state,
            &json!({"type":"message_start", "message":{"usage":{"input_tokens":2}}}),
        )
        .unwrap();
        assert_eq!(
            (
                total.input_tokens,
                total.output_tokens,
                total.cache_read_tokens
            ),
            (10, 7, 16)
        );
    }

    #[test]
    fn resumed_session_hides_initial_cost_baseline_and_tracks_delta() {
        let (shared, events) = test_shared(true);
        let r1 = json!({"type": "result", "subtype": "success", "is_error": false, "duration_ms": 1, "total_cost_usd": 1.5, "usage": {"input_tokens": 5}});
        let r2 = json!({"type": "result", "subtype": "success", "is_error": false, "duration_ms": 2, "total_cost_usd": 2.0, "usage": {"input_tokens": 6}});
        handle_line(&r1.to_string(), &|_| Ok(()), &shared);
        handle_line(&r2.to_string(), &|_| Ok(()), &shared);

        let evs = lock(&events);
        assert!(
            matches!(&evs[0], Event::Done { usage: Some(u), .. } if u.cost_usd.is_none() && u.input_tokens == 5)
        );
        assert!(
            matches!(&evs[2], Event::Done { cost_usd: Some(c), usage: Some(u), .. } if (*c - 0.5).abs() < 1e-9 && u.cost_usd == Some(0.5))
        );
    }

    #[test]
    fn error_result_and_interrupted_result() {
        let (shared, events) = test_shared(false);
        let err_line = json!({"type": "result", "subtype": "error_during_execution", "is_error": true, "duration_ms": 3, "total_cost_usd": 0.0, "errors": ["bad model", "retry failed"]});
        handle_line(&err_line.to_string(), &|_| Ok(()), &shared);
        shared.interrupted.store(true, Ordering::Release);
        let int_line = json!({"type": "result", "subtype": "error_during_execution", "is_error": true, "duration_ms": 4, "total_cost_usd": 0.1});
        handle_line(&int_line.to_string(), &|_| Ok(()), &shared);

        let evs = lock(&events);
        assert!(
            matches!(&evs[0], Event::Error { message } if message == "Claude run failed: bad model; retry failed")
        );
        assert!(matches!(
            &evs[1],
            Event::Status {
                status: Status::Error
            }
        ));
        assert!(matches!(&evs[2], Event::Done { duration_ms: 4, .. }));
        assert!(matches!(
            &evs[3],
            Event::Status {
                status: Status::Idle
            }
        ));
    }

    #[test]
    fn handles_can_use_tool_control_request_and_control_response() {
        let (shared, _events) = test_shared(false);
        let replies = Mutex::new(Vec::<Value>::new());
        let req = json!({
            "type": "control_request",
            "request_id": "cli-7",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "Bash",
                "input": {"command": "echo hi"},
                "tool_use_id": "tu-9"
            }
        });
        handle_line(
            &req.to_string(),
            &|v| {
                lock(&replies).push(v.clone());
                Ok(())
            },
            &shared,
        );
        let sent = lock(&replies);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["type"], "control_response");
        assert_eq!(sent[0]["response"]["subtype"], "success");
        assert_eq!(sent[0]["response"]["request_id"], "cli-7");
        assert_eq!(sent[0]["response"]["response"]["behavior"], "deny");
        assert!(sent[0]["response"]["response"]["updatedInput"].is_null());

        let (tx, rx) = mpsc::channel();
        lock(&shared.pending).insert("host-1".into(), tx);
        let resp = json!({
            "type": "control_response",
            "response": {"subtype": "success", "request_id": "host-1", "response": {"ok": true}}
        });
        handle_line(&resp.to_string(), &|_| Ok(()), &shared);
        assert_eq!(rx.recv().unwrap()["response"]["ok"], true);
    }

    #[test]
    fn parses_models_and_usage_limits() {
        let init = json!({
            "models": [
                {"value": "default", "displayName": "Default", "description": "d", "supportsEffort": true, "supportedEffortLevels": ["low", "high"]},
                {"value": "haiku", "displayName": "Haiku", "description": "h"}
            ]
        });
        let models = parse_models(&init).unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "default");
        assert!(models[0].supports_effort);
        assert_eq!(models[0].effort_levels, ["low", "high"]);
        assert!(!models[1].supports_effort);

        let limits = parse_limits(&json!({
            "subscription_type": "max",
            "rate_limits_available": true,
            "rate_limits": {
                "limits": [
                    {"kind": "session", "group": "session", "percent": 25, "resets_at": "2026-12-09T22:50:00.322475+00:00", "scope": null},
                    {"kind": "weekly_all", "group": "weekly", "percent": 30, "resets_at": "2026-12-15T12:00:00+00:00", "scope": null},
                    {"kind": "weekly_scoped", "group": "weekly", "percent": 80, "resets_at": null, "scope": {"model": {"display_name": "Opus 4"}}}
                ]
            }
        }));
        assert_eq!(limits.plan.as_deref(), Some("max"));
        assert!(limits.unavailable.is_none());
        assert_eq!(limits.windows.len(), 3);
        assert_eq!(limits.windows[0].id, "session");
        assert_eq!(
            limits.windows[0].resets_at.as_deref(),
            Some("2026-12-09T22:50:00.322Z")
        );
        assert_eq!(limits.windows[2].id, "weekly-opus-4");
        assert_eq!(limits.windows[2].label, "Weekly · Opus 4");
        assert!(limits.windows[2].resets_at.is_none());

        let fixed = parse_limits(&json!({
            "subscription_type": "pro",
            "rate_limits_available": true,
            "rate_limits": {
                "five_hour": {"utilization": 12.5, "resets_at": null},
                "seven_day": {"utilization": 40, "resets_at": 1796857505},
                "seven_day_opus": null
            }
        }));
        assert_eq!(fixed.windows.len(), 2);
        let monthly = parse_limits(&json!({"rate_limits_available": true, "rate_limits": {
            "limits": [{"group":"monthly","percent":33},{"group":"weekly","percent":null}]
        }}));
        assert_eq!(monthly.windows.len(), 1);
        assert_eq!(monthly.windows[0].label, "Monthly");
        assert_eq!(
            fixed.windows[1].resets_at.as_deref(),
            Some("2026-12-09T23:05:05.000Z")
        );

        let api_key = parse_limits(&json!({
            "subscription_type": null,
            "rate_limits_available": false,
            "rate_limits": null
        }));
        assert!(api_key.windows.is_empty());
        assert!(api_key.unavailable.unwrap().contains("API key"));
    }

    #[test]
    fn encodes_images_as_base64_blocks() {
        let img_path =
            std::env::temp_dir().join(format!("xim3k_claude_test_{}.png", std::process::id()));
        fs::write(&img_path, b"png").unwrap();
        let images = [Image {
            mime: "image/png".into(),
            path: img_path.clone(),
        }];
        let turn = Turn {
            prompt: "describe",
            images: &images,
            model: None,
            effort: None,
            mode: Mode::Chat,
        };
        let msg = build_user_message(&turn);
        let _ = fs::remove_file(&img_path);
        let msg = msg.unwrap();
        assert_eq!(msg["type"], "user");
        assert_eq!(msg["message"]["content"][0]["type"], "image");
        assert_eq!(
            msg["message"]["content"][0]["source"]["media_type"],
            "image/png"
        );
        assert_eq!(msg["message"]["content"][0]["source"]["data"], "cG5n");
        assert_eq!(msg["message"]["content"][1]["text"], "describe");
    }

    #[test]
    fn declines_elicitation_rejects_unknown_control_and_handles_exit_states() {
        let (shared, _events) = test_shared(false);
        let replies = Mutex::new(Vec::<Value>::new());
        let elicitation = json!({
            "type": "control_request",
            "request_id": "e-1",
            "request": {"subtype": "elicitation"}
        });
        let unknown = json!({
            "type": "control_request",
            "request_id": "u-1",
            "request": {"subtype": "unknown_sub"}
        });
        handle_line(
            &elicitation.to_string(),
            &|v| {
                lock(&replies).push(v.clone());
                Ok(())
            },
            &shared,
        );
        handle_line(
            &unknown.to_string(),
            &|v| {
                lock(&replies).push(v.clone());
                Ok(())
            },
            &shared,
        );
        let sent = lock(&replies);
        assert_eq!(sent[0]["response"]["subtype"], "success");
        assert_eq!(sent[0]["response"]["response"]["action"], "decline");
        assert_eq!(sent[1]["response"]["subtype"], "error");

        // Active exit emits Error + Status::Error + Exited.
        let (active_shared, active_events) = test_shared(false);
        lock(&active_shared.stream).turn_active = true;
        handle_exit(&active_shared, "boom\n");
        let a = lock(&active_events);
        assert!(matches!(&a[0], Event::Error { message } if message.contains("boom")));
        assert!(matches!(
            &a[1],
            Event::Status {
                status: Status::Error
            }
        ));
        assert!(matches!(&a[2], Event::Exited));

        // Dropped adapter suppresses exit events.
        let (dropped_shared, dropped_events) = test_shared(false);
        lock(&dropped_shared.stream).turn_active = true;
        dropped_shared.dropped.store(true, Ordering::Release);
        handle_exit(&dropped_shared, "ignored");
        assert!(lock(&dropped_events).is_empty());
    }
}
