//! Sub-agent tools exposed to every provider session over a loopback HTTP MCP server,
//! ported from T3 Code's orchestrator MCP service (MIT, https://github.com/pingdotgg/t3code).
use crate::agent::adapter::McpEndpoint;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::Duration,
};
use uuid::Uuid;

const PATH: &str = "/mcp";
const NAME: &str = "xim3k-agents";
const MAX_HEADERS: u64 = 16 * 1024;
const MAX_BODY: usize = 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_RESULT_CHARS: usize = 20_000;
const DEFAULT_WAIT_MS: u64 = 30_000;
const MAX_WAIT_MS: u64 = 45_000;

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String,
    pub label: String,
    pub kind: String,
}

#[derive(Default)]
pub struct DelegateRequest {
    /// Instance id, label or kind.
    pub agent: String,
    pub model: Option<String>,
    pub task: String,
    pub title: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskState {
    Queued,
    Working,
    Done,
    Error,
    Cancelled,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskInfo {
    pub task_id: String,
    pub state: TaskState,
    /// Final reply, or the failure reason.
    pub result: Option<String>,
}

/// Implemented by the orchestrator. `caller` is the parent session id.
pub trait Delegator: Send + Sync {
    fn agents(&self, caller: &str) -> Vec<AgentInfo>;
    /// Queues the child turn and returns at once.
    fn delegate(&self, caller: &str, request: DelegateRequest) -> Result<TaskInfo, String>;
    /// With `wait`, blocks until the task finishes or the time passes.
    fn status(
        &self,
        caller: &str,
        task_id: &str,
        wait: Option<Duration>,
    ) -> Result<TaskInfo, String>;
    fn cancel(&self, caller: &str, task_id: &str) -> Result<TaskInfo, String>;
}

#[derive(Default)]
struct Sessions {
    stopped: AtomicBool,
    tokens: Mutex<HashMap<String, String>>,
}

impl Sessions {
    fn caller(&self, token: &str) -> Option<String> {
        let tokens = self.tokens.lock().unwrap();
        let mut caller = None;
        // Compare every token in full. Token length is public (a simple UUID).
        for (session, expected) in tokens.iter() {
            let difference = expected
                .bytes()
                .zip(token.bytes())
                .fold(0, |diff, (a, b)| diff | (a ^ b));
            if std::hint::black_box(difference) == 0 && token.len() == expected.len() {
                caller = Some(session);
            }
        }
        caller.cloned()
    }
}

pub struct McpServer {
    address: SocketAddr,
    sessions: Arc<Sessions>,
    listener: Option<JoinHandle<()>>,
}

impl McpServer {
    pub fn start(delegator: Arc<dyn Delegator>) -> Result<Self, String> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|e| e.to_string())?;
        let address = listener.local_addr().map_err(|e| e.to_string())?;
        let sessions = Arc::new(Sessions::default());
        let shared = Arc::clone(&sessions);
        let listener = thread::Builder::new()
            .name("agent-mcp".into())
            .spawn(move || {
                for connection in listener.incoming() {
                    if shared.stopped.load(Ordering::Acquire) {
                        break;
                    }
                    match connection {
                        Ok(stream) => {
                            let sessions = Arc::clone(&shared);
                            let delegator = Arc::clone(&delegator);
                            let _ = thread::Builder::new().spawn(move || {
                                let _ = serve(stream, &sessions, delegator.as_ref());
                            });
                        }
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Self {
            address,
            sessions,
            listener: Some(listener),
        })
    }

    /// Endpoint with a token bound to `session_id`.
    pub fn endpoint(&self, session_id: &str) -> McpEndpoint {
        let mut tokens = self.sessions.tokens.lock().unwrap();
        let token = tokens
            .entry(session_id.to_owned())
            .or_insert_with(|| Uuid::new_v4().simple().to_string());
        McpEndpoint {
            name: NAME,
            url: format!("http://{}{PATH}", self.address),
            token: token.clone(),
        }
    }

    pub fn revoke(&self, session_id: &str) {
        self.sessions.tokens.lock().unwrap().remove(session_id);
    }
}

impl Drop for McpServer {
    fn drop(&mut self) {
        self.sessions.stopped.store(true, Ordering::Release);
        self.sessions.tokens.lock().unwrap().clear();
        // Wake a blocking accept without polling the listener while idle.
        if TcpStream::connect_timeout(&self.address, IO_TIMEOUT).is_ok() {
            if let Some(listener) = self.listener.take() {
                let _ = listener.join();
            }
        }
    }
}

fn serve(mut stream: TcpStream, sessions: &Sessions, delegator: &dyn Delegator) -> io::Result<()> {
    stream.set_read_timeout(Some(IO_TIMEOUT))?;
    stream.set_write_timeout(Some(IO_TIMEOUT))?;
    let response = handle_http(&mut BufReader::new(&mut stream), sessions, delegator);
    let (status, headers, body) = match response {
        Ok(Some(reply)) => (
            "200 OK",
            "Content-Type: application/json\r\n",
            reply.to_string(),
        ),
        Ok(None) => ("202 Accepted", "", String::new()),
        Err(status) => {
            let headers = match status {
                "401 Unauthorized" => "WWW-Authenticate: Bearer\r\n",
                "405 Method Not Allowed" => "Allow: POST\r\n",
                _ => "",
            };
            (status, headers, String::new())
        }
    };
    write!(
        stream,
        "HTTP/1.1 {status}\r\n{headers}Connection: close\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )
}

type HttpResult<T> = Result<T, &'static str>;

fn handle_http(
    reader: &mut impl BufRead,
    sessions: &Sessions,
    delegator: &dyn Delegator,
) -> HttpResult<Option<Value>> {
    const BAD_REQUEST: &str = "400 Bad Request";
    let mut head = Vec::new();
    let mut limit = reader.take(MAX_HEADERS);
    let mut lines = 0;
    loop {
        let start = head.len();
        let size = limit
            .read_until(b'\n', &mut head)
            .map_err(|_| BAD_REQUEST)?;
        let line = &head[start..];
        if line == b"\r\n" {
            break;
        }
        lines += 1;
        if limit.limit() == 0 || lines > 65 {
            return Err("431 Request Header Fields Too Large");
        }
        if size == 0 || !line.ends_with(b"\r\n") {
            return Err(BAD_REQUEST);
        }
    }
    let head = std::str::from_utf8(&head).map_err(|_| BAD_REQUEST)?;
    let mut lines = head.trim_end_matches("\r\n").split("\r\n");
    let mut request_line = lines.next().ok_or(BAD_REQUEST)?.split(' ');
    let method = request_line.next().ok_or(BAD_REQUEST)?;
    let path = request_line.next().ok_or(BAD_REQUEST)?;
    if !matches!(request_line.next(), Some("HTTP/1.1" | "HTTP/1.0"))
        || request_line.next().is_some()
    {
        return Err(BAD_REQUEST);
    }

    let (mut auth, mut origin, mut length) = (None, None, None);
    for line in lines {
        let (name, value) = line.split_once(':').ok_or(BAD_REQUEST)?;
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^`_|~".contains(&b))
            || value.bytes().any(|b| b.is_ascii_control() && b != b'\t')
        {
            return Err(BAD_REQUEST);
        }
        let value = value.trim_matches([' ', '\t']);
        let field = if name.eq_ignore_ascii_case("authorization") {
            &mut auth
        } else if name.eq_ignore_ascii_case("origin") {
            &mut origin
        } else if name.eq_ignore_ascii_case("content-length") {
            &mut length
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            // shortcut: require a fixed body length, add chunked decoding if a client needs it.
            return Err("501 Not Implemented");
        } else {
            continue;
        };
        if field.replace(value).is_some() {
            return Err(BAD_REQUEST);
        }
    }
    if origin.is_some_and(|origin| !loopback_origin(origin)) {
        return Err("403 Forbidden");
    }
    let caller = auth
        .and_then(|value| value.split_once(' '))
        .filter(|(scheme, token)| scheme.eq_ignore_ascii_case("bearer") && token.len() == 32)
        .and_then(|(_, token)| sessions.caller(token))
        .ok_or("401 Unauthorized")?;
    if path != PATH {
        return Err("404 Not Found");
    }
    if method != "POST" {
        return Err("405 Method Not Allowed");
    }

    let length = length.ok_or("411 Length Required")?;
    if length.is_empty() || !length.bytes().all(|b| b.is_ascii_digit()) {
        return Err(BAD_REQUEST);
    }
    let length = length
        .parse::<usize>()
        .ok()
        .filter(|&length| length <= MAX_BODY)
        .ok_or("413 Payload Too Large")?;
    let mut body = vec![0; length];
    reader.read_exact(&mut body).map_err(|_| BAD_REQUEST)?;
    Ok(handle_rpc(&body, &caller, delegator))
}

fn loopback_origin(origin: &str) -> bool {
    let Some((scheme, authority)) = origin.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    let (host, port) = if let Some(rest) = authority.strip_prefix("[::1]") {
        ("[::1]", rest)
    } else {
        authority
            .split_once(':')
            .map_or((authority, ""), |(host, port)| {
                (host, &authority[host.len()..host.len() + 1 + port.len()])
            })
    };
    (port.is_empty()
        || port.strip_prefix(':').is_some_and(|port| {
            !port.is_empty()
                && port.bytes().all(|b| b.is_ascii_digit())
                && port.parse::<u16>().is_ok()
        }))
        && (host == "[::1]"
            || host.eq_ignore_ascii_case("localhost")
            || host.parse::<Ipv4Addr>().is_ok_and(|ip| ip.is_loopback()))
}

fn handle_rpc(body: &[u8], caller: &str, delegator: &dyn Delegator) -> Option<Value> {
    let Ok(mut msg) = serde_json::from_slice::<Value>(body) else {
        return Some(rpc_error(Value::Null, -32700, "Parse error"));
    };
    let Some(obj) = msg.as_object_mut() else {
        return Some(rpc_error(Value::Null, -32600, "Invalid Request"));
    };
    let id = obj.remove("id");
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Some(rpc_error(
            id.unwrap_or(Value::Null),
            -32600,
            "Invalid Request",
        ));
    }
    let Some(method) = obj.get("method").and_then(Value::as_str).map(str::to_owned) else {
        return Some(rpc_error(
            id.unwrap_or(Value::Null),
            -32600,
            "Invalid Request",
        ));
    };
    let params = obj.remove("params").unwrap_or(Value::Null);

    // JSON-RPC notifications (e.g. notifications/initialized) carry no id and get 202 Accepted.
    let id = id?;

    match method.as_str() {
        "initialize" => {
            let version = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .filter(|v| {
                    matches!(
                        *v,
                        "2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25"
                    )
                })
                .unwrap_or("2025-06-18");
            Some(rpc_ok(
                id,
                json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": {} },
                    "serverInfo": {
                        "name": NAME,
                        "version": env!("CARGO_PKG_VERSION"),
                    },
                }),
            ))
        }
        "ping" => Some(rpc_ok(id, json!({}))),
        "tools/list" => Some(rpc_ok(id, json!({ "tools": tool_definitions() }))),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return Some(rpc_error(id, -32602, "Missing tool name."));
            };
            let args = match params.get("arguments") {
                None | Some(Value::Null) => Value::Object(Default::default()),
                Some(v) if v.is_object() => v.clone(),
                Some(_) => return Some(rpc_error(id, -32602, "Tool arguments must be an object.")),
            };
            match call_tool(name, &args, caller, delegator) {
                Ok(result) => Some(rpc_ok(id, result)),
                Err((code, message)) => Some(rpc_error(id, code, &message)),
            }
        }
        _ => Some(rpc_error(id, -32601, "Method not found")),
    }
}

fn rpc_ok(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message },
    })
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "orchestrator_capabilities",
            "description": "List available agents (id, label, kind) and delegation capabilities for `delegate_task`. Short list. `search` filters by id, label, or kind.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "search": {
                        "type": "string",
                        "description": "Optional filter matched against agent id, label, or kind."
                    }
                }
            },
            "annotations": {
                "title": "Get orchestration capabilities",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "delegate_task",
            "description": "Start one child agent with only `task`. No parent history. Keep `taskId` for `task_status` and `task_cancel`. No secrets in `task`. Mode defaults to 'wait' (blocks up to timeoutMs, max 45 s); use 'async' to return immediately with `taskId`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "agent": {
                        "type": "string",
                        "description": "Agent id, label, or kind from `orchestrator_capabilities`."
                    },
                    "task": {
                        "type": "string",
                        "description": "Self-contained task prompt for the child agent."
                    },
                    "model": {
                        "type": "string",
                        "description": "Optional model override for the child agent."
                    },
                    "title": {
                        "type": "string",
                        "description": "Optional short title for the child task."
                    },
                    "mode": {
                        "type": "string",
                        "enum": ["wait", "async"],
                        "description": "Default 'wait' (blocks up to timeoutMs). 'async' returns immediately with taskId."
                    },
                    "timeoutMs": {
                        "type": "integer",
                        "description": "Mode 'wait' only. Default 30000 ms, at most 45000 ms. A timeout does not cancel the child."
                    }
                },
                "required": ["task"]
            },
            "annotations": {
                "title": "Delegate a child task",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": true
            }
        },
        {
            "name": "task_status",
            "description": "Read one delegated task you started by `taskId`. Returns `state` (queued, working, done, error, cancelled) and `result` when finished. Optionally pass `waitMs` (up to 45000 ms) to block until completion.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": {
                        "type": "string",
                        "description": "Task id returned by `delegate_task`."
                    },
                    "waitMs": {
                        "type": "integer",
                        "description": "Optional wait duration in ms (at most 45000 ms) to block until the task finishes."
                    }
                },
                "required": ["taskId"]
            },
            "annotations": {
                "title": "Get delegated task status",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": "task_cancel",
            "description": "Stop one delegated task by `taskId`. Stops its running and queued turns. A finished task keeps its result.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": {
                        "type": "string",
                        "description": "Task id returned by `delegate_task`."
                    }
                },
                "required": ["taskId"]
            },
            "annotations": {
                "title": "Cancel delegated task",
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": false,
                "openWorldHint": false
            }
        }
    ])
}

fn call_tool(
    name: &str,
    args: &Value,
    caller: &str,
    delegator: &dyn Delegator,
) -> Result<Value, (i64, String)> {
    match name {
        "orchestrator_capabilities" => Ok(handle_capabilities(args, caller, delegator)),
        "delegate_task" => Ok(handle_delegate(args, caller, delegator)),
        "task_status" => Ok(handle_status(args, caller, delegator)),
        "task_cancel" => Ok(handle_cancel(args, caller, delegator)),
        _ => Err((-32602, format!("Unknown tool: {name}"))),
    }
}

fn handle_capabilities(args: &Value, caller: &str, delegator: &dyn Delegator) -> Value {
    let terms: Vec<String> = args
        .get("search")
        .and_then(Value::as_str)
        .map(|s| s.split_whitespace().map(str::to_ascii_lowercase).collect())
        .unwrap_or_default();

    let agents: Vec<AgentInfo> = delegator
        .agents(caller)
        .into_iter()
        .filter(|a| {
            terms.is_empty()
                || terms.iter().all(|term| {
                    a.id.to_ascii_lowercase().contains(term)
                        || a.label.to_ascii_lowercase().contains(term)
                        || a.kind.to_ascii_lowercase().contains(term)
                })
        })
        .collect();

    tool_ok(json!({
        "agents": agents,
        "features": {
            "asyncPolling": true,
            "cancellation": true,
            "defaultWaitMs": DEFAULT_WAIT_MS,
            "maxWaitMs": MAX_WAIT_MS,
        }
    }))
}

fn handle_delegate(args: &Value, caller: &str, delegator: &dyn Delegator) -> Value {
    let Some(task) = non_empty_str(args.get("task")) else {
        return tool_error("`task` is required and cannot be empty.");
    };

    // Accept direct `agent`/`model` or T3-shaped `target` (object or JSON string).
    let parsed_target: Option<Value> = args.get("target").and_then(|v| match v {
        Value::Object(_) => Some(v.clone()),
        Value::String(s) => serde_json::from_str::<Value>(s)
            .ok()
            .filter(Value::is_object),
        _ => None,
    });
    let target_obj = parsed_target.as_ref();

    let agent = non_empty_str(args.get("agent"))
        .or_else(|| non_empty_str(target_obj.and_then(|t| t.get("providerInstanceId"))))
        .or_else(|| non_empty_str(target_obj.and_then(|t| t.get("driverKind"))))
        .unwrap_or_default();
    let model = non_empty_str(args.get("model"))
        .or_else(|| non_empty_str(target_obj.and_then(|t| t.get("model"))));
    let title = non_empty_str(args.get("title")).and_then(|t| {
        let line = t.lines().next().unwrap_or("").trim();
        (!line.is_empty()).then(|| cap_chars(line, 100))
    });

    let wait_mode = match args.get("mode") {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) if s == "wait" => true,
        Some(Value::String(s)) if s == "async" => false,
        Some(_) => return tool_error("`mode` must be \"wait\" or \"async\"."),
    };

    let timeout_ms = match parse_wait_ms(args.get("timeoutMs"), DEFAULT_WAIT_MS) {
        Ok(ms) => ms,
        Err(msg) => return tool_error(msg),
    };

    let req = DelegateRequest {
        agent,
        model,
        task,
        title,
    };

    let created = match delegator.delegate(caller, req) {
        Ok(info) => info,
        Err(err) => return tool_error(&err),
    };

    if !wait_mode || is_terminal(created.state) {
        return tool_ok(task_payload(created, false));
    }

    match delegator.status(
        caller,
        &created.task_id,
        Some(Duration::from_millis(timeout_ms)),
    ) {
        Ok(updated) => {
            let timed_out = !is_terminal(updated.state);
            tool_ok(task_payload(updated, timed_out))
        }
        Err(err) => tool_error(&err),
    }
}

fn handle_status(args: &Value, caller: &str, delegator: &dyn Delegator) -> Value {
    let Some(task_id) = non_empty_str(args.get("taskId").or_else(|| args.get("task_id"))) else {
        return tool_error("`taskId` is required and cannot be empty.");
    };
    let wait = match args.get("waitMs") {
        None | Some(Value::Null) => None,
        Some(v) => match parse_wait_ms(Some(v), DEFAULT_WAIT_MS) {
            Ok(ms) => Some(Duration::from_millis(ms)),
            Err(msg) => return tool_error(msg),
        },
    };
    match delegator.status(caller, &task_id, wait) {
        Ok(info) => {
            let timed_out = wait.is_some() && !is_terminal(info.state);
            tool_ok(task_payload(info, timed_out))
        }
        Err(err) => tool_error(&err),
    }
}

fn handle_cancel(args: &Value, caller: &str, delegator: &dyn Delegator) -> Value {
    let Some(task_id) = non_empty_str(args.get("taskId").or_else(|| args.get("task_id"))) else {
        return tool_error("`taskId` is required and cannot be empty.");
    };
    match delegator.cancel(caller, &task_id) {
        Ok(info) => tool_ok(task_payload(info, false)),
        Err(err) => tool_error(&err),
    }
}

fn non_empty_str(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn parse_wait_ms(v: Option<&Value>, default_ms: u64) -> Result<u64, &'static str> {
    match v {
        None | Some(Value::Null) => Ok(default_ms),
        Some(val) => {
            if let Some(ms) = val.as_u64() {
                Ok(ms.clamp(1, MAX_WAIT_MS))
            } else if let Some(ms) = val.as_i64() {
                Ok((ms.max(1) as u64).min(MAX_WAIT_MS))
            } else if let Some(ms) = val.as_f64().filter(|f| f.is_finite()) {
                Ok((ms.max(1.0) as u64).min(MAX_WAIT_MS))
            } else {
                Err("`timeoutMs` / `waitMs` must be a finite number.")
            }
        }
    }
}

fn is_terminal(state: TaskState) -> bool {
    matches!(
        state,
        TaskState::Done | TaskState::Error | TaskState::Cancelled
    )
}

fn cap_chars(s: &str, max_chars: usize) -> String {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => s[..idx].to_owned(),
        None => s.to_owned(),
    }
}

fn build_task_json(info: &TaskInfo, wait_timed_out: bool) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("taskId".into(), json!(info.task_id));
    obj.insert("state".into(), json!(info.state));
    obj.insert("result".into(), json!(info.result));
    obj.insert("waitTimedOut".into(), json!(wait_timed_out));
    if !is_terminal(info.state) {
        obj.insert(
            "next".into(),
            json!("Task is still running. Continue other work, then call `task_status` with `taskId` (optionally with `waitMs`) for the result or `task_cancel` to stop it."),
        );
    }
    Value::Object(obj)
}

fn task_payload(mut info: TaskInfo, wait_timed_out: bool) -> Value {
    if let Some(result) = info.result.as_mut() {
        if result.chars().count() > MAX_RESULT_CHARS {
            *result = cap_chars(result, MAX_RESULT_CHARS);
        }
    }
    let mut payload = build_task_json(&info, wait_timed_out);
    if payload.to_string().chars().count() > MAX_RESULT_CHARS {
        if let Some(capped) = info.result.take() {
            const SUFFIX: &str = "\n...[truncated]";
            let char_total = capped.chars().count();
            let (mut lo, mut hi) = (0usize, char_total);
            while lo < hi {
                let mid = (lo + hi).div_ceil(2);
                let mut candidate = cap_chars(&capped, mid);
                candidate.push_str(SUFFIX);
                info.result = Some(candidate);
                payload = build_task_json(&info, wait_timed_out);
                if payload.to_string().chars().count() <= MAX_RESULT_CHARS {
                    lo = mid;
                } else {
                    hi = mid - 1;
                }
            }
            let mut best = cap_chars(&capped, lo);
            best.push_str(SUFFIX);
            info.result = Some(best);
            payload = build_task_json(&info, wait_timed_out);
            if payload.to_string().chars().count() > MAX_RESULT_CHARS {
                info.result = Some(cap_chars(&capped, lo));
                payload = build_task_json(&info, wait_timed_out);
            }
        }
    }
    payload
}

fn tool_ok(payload: Value) -> Value {
    let text = payload.to_string();
    json!({
        "content": [{ "type": "text", "text": text }],
        "structuredContent": payload,
    })
}

fn tool_error(message: &str) -> Value {
    let text = cap_chars(message, MAX_RESULT_CHARS);
    json!({
        "isError": true,
        "content": [{ "type": "text", "text": text }],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Condvar;

    struct FakeTask {
        info: TaskInfo,
        delay: Option<Duration>,
    }

    struct FakeDelegator {
        agents: Vec<AgentInfo>,
        tasks: Mutex<HashMap<String, FakeTask>>,
        cv: Condvar,
        next_id: Mutex<u64>,
        last_caller: Mutex<Option<String>>,
        last_request: Mutex<Option<DelegateRequest>>,
        last_wait: Mutex<Option<Option<Duration>>>,
    }

    impl FakeDelegator {
        fn new() -> Self {
            Self {
                agents: vec![
                    AgentInfo {
                        id: "inst-claude".into(),
                        label: "Claude".into(),
                        kind: "claude".into(),
                    },
                    AgentInfo {
                        id: "inst-codex".into(),
                        label: "ChatGPT".into(),
                        kind: "codex".into(),
                    },
                ],
                tasks: Mutex::new(HashMap::new()),
                cv: Condvar::new(),
                next_id: Mutex::new(0),
                last_caller: Mutex::new(None),
                last_request: Mutex::new(None),
                last_wait: Mutex::new(None),
            }
        }

        fn complete(&self, task_id: &str, result: String) {
            let mut tasks = self.tasks.lock().unwrap();
            if let Some(t) = tasks.get_mut(task_id) {
                t.info.state = TaskState::Done;
                t.info.result = Some(result);
            }
            self.cv.notify_all();
        }
    }

    impl Delegator for FakeDelegator {
        fn agents(&self, caller: &str) -> Vec<AgentInfo> {
            *self.last_caller.lock().unwrap() = Some(caller.to_owned());
            self.agents.clone()
        }

        fn delegate(&self, caller: &str, request: DelegateRequest) -> Result<TaskInfo, String> {
            *self.last_caller.lock().unwrap() = Some(caller.to_owned());
            let mut n = self.next_id.lock().unwrap();
            *n += 1;
            let task_id = format!("task-{n}");
            let delay = if request.task == "slow" {
                Some(Duration::from_millis(60))
            } else if request.task == "hang" {
                Some(Duration::from_secs(10))
            } else {
                None
            };
            let result = if request.task == "huge" {
                Some("x".repeat(25_000))
            } else if request.task == "instant" {
                Some("instant-ok".into())
            } else {
                None
            };
            let state = if result.is_some() {
                TaskState::Done
            } else if delay.is_some() {
                TaskState::Working
            } else {
                TaskState::Queued
            };
            let info = TaskInfo {
                task_id: task_id.clone(),
                state,
                result,
            };
            *self.last_request.lock().unwrap() = Some(request);
            self.tasks.lock().unwrap().insert(
                task_id,
                FakeTask {
                    info: info.clone(),
                    delay,
                },
            );
            Ok(info)
        }

        fn status(
            &self,
            caller: &str,
            task_id: &str,
            wait: Option<Duration>,
        ) -> Result<TaskInfo, String> {
            *self.last_caller.lock().unwrap() = Some(caller.to_owned());
            *self.last_wait.lock().unwrap() = Some(wait);

            let mut tasks = self.tasks.lock().unwrap();
            let entry = tasks
                .get_mut(task_id)
                .ok_or_else(|| format!("Unknown task {task_id}"))?;
            if is_terminal(entry.info.state) {
                return Ok(entry.info.clone());
            }
            let Some(timeout) = wait else {
                return Ok(entry.info.clone());
            };
            if let Some(delay) = entry.delay {
                if delay <= timeout {
                    drop(tasks);
                    thread::sleep(delay);
                    let mut tasks = self.tasks.lock().unwrap();
                    let entry = tasks.get_mut(task_id).unwrap();
                    if !is_terminal(entry.info.state) {
                        entry.info.state = TaskState::Done;
                        entry.info.result = Some("finished-after-wait".into());
                    }
                    return Ok(entry.info.clone());
                }
            }
            let (guard, _) = self
                .cv
                .wait_timeout_while(tasks, timeout, |map| {
                    map.get(task_id).is_some_and(|t| !is_terminal(t.info.state))
                })
                .unwrap();
            Ok(guard.get(task_id).unwrap().info.clone())
        }

        fn cancel(&self, caller: &str, task_id: &str) -> Result<TaskInfo, String> {
            *self.last_caller.lock().unwrap() = Some(caller.to_owned());
            let mut tasks = self.tasks.lock().unwrap();
            let entry = tasks
                .get_mut(task_id)
                .ok_or_else(|| format!("Unknown task {task_id}"))?;
            if !is_terminal(entry.info.state) {
                entry.info.state = TaskState::Cancelled;
            }
            self.cv.notify_all();
            Ok(entry.info.clone())
        }
    }

    fn http_request(
        addr: SocketAddr,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: &[u8],
    ) -> (u16, String, String) {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\n");
        for (k, v) in headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        if !body.is_empty() || method == "POST" {
            req.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        req.push_str("\r\n");
        stream.write_all(req.as_bytes()).unwrap();
        if !body.is_empty() {
            stream.write_all(body).unwrap();
        }
        stream.flush().unwrap();

        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).unwrap();
        let text = String::from_utf8(raw).unwrap();
        let (head, resp_body) = text.split_once("\r\n\r\n").unwrap();
        let status_line = head.lines().next().unwrap();
        let code: u16 = status_line
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        (code, head.to_owned(), resp_body.to_owned())
    }

    fn rpc(addr: SocketAddr, token: &str, body: &Value) -> (u16, Value) {
        let bytes = serde_json::to_vec(body).unwrap();
        let auth = format!("Bearer {token}");
        let (code, _, resp) = http_request(
            addr,
            "POST",
            PATH,
            &[
                ("Authorization", &auth),
                ("Content-Type", "application/json"),
            ],
            &bytes,
        );
        let parsed = if resp.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&resp).unwrap()
        };
        (code, parsed)
    }

    #[test]
    fn auth_origin_and_method_checks() {
        let delegator = Arc::new(FakeDelegator::new());
        let server = McpServer::start(delegator).unwrap();
        let ep = server.endpoint("sess-1");

        // Missing auth -> 401 with WWW-Authenticate: Bearer
        let (code, head, _) = http_request(server.address, "POST", PATH, &[], b"{}");
        assert_eq!(code, 401);
        assert!(head.contains("WWW-Authenticate: Bearer"));

        // Invalid token -> 401
        let bad_token = "0".repeat(32);
        let (code, _) = rpc(
            server.address,
            &bad_token,
            &json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
        );
        assert_eq!(code, 401);

        // Non-loopback origin -> 403 even with valid token
        let auth = format!("Bearer {}", ep.token);
        let (code, _, _) = http_request(
            server.address,
            "POST",
            PATH,
            &[("Authorization", &auth), ("Origin", "https://evil.example")],
            b"{}",
        );
        assert_eq!(code, 403);

        // Loopback origin -> allowed
        let (code, _, body) = http_request(
            server.address,
            "POST",
            PATH,
            &[
                ("Authorization", &auth),
                ("Origin", "http://localhost:5173"),
            ],
            br#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        );
        assert_eq!(code, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["result"],
            json!({})
        );

        // GET /mcp -> 405 Method Not Allowed
        let (code, head, _) = http_request(
            server.address,
            "GET",
            PATH,
            &[("Authorization", &auth)],
            b"",
        );
        assert_eq!(code, 405);
        assert!(head.contains("Allow: POST"));

        // Revoked token -> 401
        server.revoke("sess-1");
        let (code, _) = rpc(
            server.address,
            &ep.token,
            &json!({"jsonrpc": "2.0", "id": 2, "method": "ping"}),
        );
        assert_eq!(code, 401);
    }

    #[test]
    fn mcp_lifecycle_and_tools_list() {
        let delegator = Arc::new(FakeDelegator::new());
        let server = McpServer::start(delegator).unwrap();
        let ep = server.endpoint("sess-life");

        let (code, init) = rpc(
            server.address,
            &ep.token,
            &json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}}),
        );
        assert_eq!(code, 200);
        assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(init["result"]["serverInfo"]["name"], NAME);

        let (code, notif) = rpc(
            server.address,
            &ep.token,
            &json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        );
        assert_eq!(code, 202);
        assert_eq!(notif, Value::Null);

        let (code, list) = rpc(
            server.address,
            &ep.token,
            &json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
        );
        assert_eq!(code, 200);
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            vec![
                "orchestrator_capabilities",
                "delegate_task",
                "task_status",
                "task_cancel"
            ]
        );
    }

    #[test]
    fn delegate_status_cancel_and_result_cap() {
        let delegator = Arc::new(FakeDelegator::new());
        let server = McpServer::start(delegator.clone()).unwrap();
        let ep = server.endpoint("sess-orch");

        // orchestrator_capabilities with search filter
        let (code, caps) = rpc(
            server.address,
            &ep.token,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "orchestrator_capabilities", "arguments": {"search": "codex"}}
            }),
        );
        assert_eq!(code, 200);
        assert_eq!(
            delegator.last_caller.lock().unwrap().as_deref(),
            Some("sess-orch")
        );
        let agents = caps["result"]["structuredContent"]["agents"]
            .as_array()
            .unwrap();
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0]["id"], "inst-codex");

        // delegate_task default mode ("wait") blocks until done
        let (code, waited) = rpc(
            server.address,
            &ep.token,
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "delegate_task",
                    "arguments": {"agent": "claude", "task": "slow", "timeoutMs": 500}
                }
            }),
        );
        assert_eq!(code, 200);
        let sc = &waited["result"]["structuredContent"];
        assert_eq!(sc["state"], "done");
        assert_eq!(sc["result"], "finished-after-wait");
        assert_eq!(sc["waitTimedOut"], false);
        assert!(sc.get("next").is_none());

        // delegate_task mode "wait" timing out returns waitTimedOut: true
        let (code, timed_out) = rpc(
            server.address,
            &ep.token,
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "delegate_task",
                    "arguments": {"agent": "claude", "task": "hang", "mode": "wait", "timeoutMs": 20}
                }
            }),
        );
        assert_eq!(code, 200);
        let hang_id = timed_out["result"]["structuredContent"]["taskId"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(timed_out["result"]["structuredContent"]["state"], "working");
        assert_eq!(
            timed_out["result"]["structuredContent"]["waitTimedOut"],
            true
        );
        assert!(timed_out["result"]["structuredContent"]["next"].is_string());

        // task_cancel stops the hanging task
        let (code, cancelled) = rpc(
            server.address,
            &ep.token,
            &json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": "task_cancel", "arguments": {"taskId": hang_id}}
            }),
        );
        assert_eq!(code, 200);
        assert_eq!(
            cancelled["result"]["structuredContent"]["state"],
            "cancelled"
        );

        // delegate_task mode "async" returns queued immediately, then complete + task_status
        let (code, async_res) = rpc(
            server.address,
            &ep.token,
            &json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "delegate_task",
                    "arguments": {"agent": "codex", "task": "background work", "mode": "async"}
                }
            }),
        );
        assert_eq!(code, 200);
        let async_id = async_res["result"]["structuredContent"]["taskId"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(async_res["result"]["structuredContent"]["state"], "queued");
        assert_eq!(
            async_res["result"]["structuredContent"]["waitTimedOut"],
            false
        );

        delegator.complete(&async_id, "async-done".into());
        let (code, status_res) = rpc(
            server.address,
            &ep.token,
            &json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {"name": "task_status", "arguments": {"taskId": async_id}}
            }),
        );
        assert_eq!(code, 200);
        assert_eq!(status_res["result"]["structuredContent"]["state"], "done");
        assert_eq!(
            status_res["result"]["structuredContent"]["result"],
            "async-done"
        );

        // Results > 20000 chars are capped cleanly while keeping valid JSON
        let (code, huge_res) = rpc(
            server.address,
            &ep.token,
            &json!({
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {
                    "name": "delegate_task",
                    "arguments": {"agent": "claude", "task": "huge"}
                }
            }),
        );
        assert_eq!(code, 200);
        let text = huge_res["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.chars().count() <= MAX_RESULT_CHARS);
        let reparsed: Value = serde_json::from_str(text).unwrap();
        assert_eq!(reparsed["state"], "done");
        assert!(reparsed["result"]
            .as_str()
            .unwrap()
            .ends_with("...[truncated]"));
    }
}
