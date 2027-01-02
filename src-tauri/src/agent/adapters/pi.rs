//! Pi coding agent driver (`pi --mode rpc` JSONL over stdio), ported from T3 Code (MIT).
use crate::{
    agent::{
        adapter::{
            Adapter, Driver, Emit, Event, Image, Launch, Probe, TokenUsage, ToolState, Turn,
        },
        process::{Process, Writer},
        Effort, Mode, ModelInfo, Status,
    },
    io,
    usage::Limits,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex, PoisonError,
    },
    thread,
    time::{Duration, Instant},
};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(20);
const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(10);
const PROBE_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const PLAN_NOTE: &str =
    "Plan mode is active. Inspect and explain your plan only; do not edit files or run mutating commands.";

const MCP_URL_ENV: &str = "XIM3K_MCP_URL";
const MCP_TOKEN_ENV: &str = "XIM3K_MCP_BEARER_TOKEN";
const MCP_NAME_ENV: &str = "XIM3K_MCP_SERVER_NAME";
const MCP_EXTENSION_FILE: &str = "xim3k-hub-pi-mcp.ts";

// Minimal Pi extension exposing xim3k_hub's Streamable HTTP MCP endpoint as native Pi tools.
const PI_MCP_EXTENSION_SOURCE: &str = r#"import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const PROTOCOL = "2025-06-18";

type McpTool = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
};

function toTypebox(schema: unknown): ReturnType<typeof Type.Any> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return Type.Object({}, { additionalProperties: true });
  }
  return Type.Unsafe(schema as Record<string, unknown>);
}

function parseReply(body: string, contentType: string): any {
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    return JSON.parse(body);
  }
  let last: any;
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      last = JSON.parse(payload);
    } catch {
      // Ignore malformed SSE lines.
    }
  }
  if (last === undefined) throw new Error("Empty SSE response from MCP server");
  return last;
}

export default async function xim3kMcpExtension(pi: ExtensionAPI) {
  const endpoint = process.env.XIM3K_MCP_URL;
  const token = process.env.XIM3K_MCP_BEARER_TOKEN;
  const serverName = process.env.XIM3K_MCP_SERVER_NAME || "xim3k-agents";
  if (!endpoint || !token) return;

  let nextId = 1;
  let sessionId: string | undefined;

  const headers = (): Record<string, string> => ({
    accept: "application/json, text/event-stream",
    authorization: token.startsWith("Bearer ") ? token : `Bearer ${token}`,
    "content-type": "application/json",
    "mcp-protocol-version": PROTOCOL,
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  });

  const request = async (method: string, params?: unknown, signal?: AbortSignal) => {
    const id = nextId++;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal,
    });
    const nextSession = res.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    const body = await res.text();
    if (!res.ok) {
      throw new Error(`MCP ${method} failed (${res.status}): ${body.slice(0, 300)}`);
    }
    if (!body) return undefined;
    const parsed = parseReply(body, res.headers.get("content-type") ?? "");
    if (parsed?.error) {
      throw new Error(parsed.error.message ?? `MCP ${method} error`);
    }
    return parsed?.result;
  };

  const notify = async (method: string, params?: unknown, signal?: AbortSignal) => {
    await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      signal,
    }).catch(() => undefined);
  };

  let catalog: McpTool[] = [];
  let connected = false;

  const ensureTools = async () => {
    if (connected) return;
    const signal = AbortSignal.timeout(10_000);
    await request(
      "initialize",
      {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: { name: "xim3k-pi-mcp", version: "1.0.0" },
      },
      signal,
    );
    await notify("notifications/initialized", {}, signal);
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await request("tools/list", cursor ? { cursor } : {}, signal);
      if (Array.isArray(page?.tools)) tools.push(...page.tools);
      cursor = typeof page?.nextCursor === "string" ? page.nextCursor : undefined;
    } while (cursor);
    catalog = tools;
    connected = true;
    const prefix = `mcp__${serverName}__`;
    for (const tool of catalog) {
      pi.registerTool({
        name: `${prefix}${tool.name}`,
        label: tool.name,
        description: tool.description ?? tool.name,
        parameters: toTypebox(tool.inputSchema),
        async execute(_toolCallId, params, signal) {
          const result = await request(
            "tools/call",
            { name: tool.name, arguments: params ?? {} },
            signal,
          );
          const content: Array<{ type: "text"; text: string }> = [];
          if (Array.isArray(result?.content)) {
            for (const block of result.content) {
              if (block?.type === "text" && typeof block.text === "string") {
                content.push({ type: "text", text: block.text });
              } else {
                content.push({ type: "text", text: JSON.stringify(block) });
              }
            }
          }
          if (content.length === 0) {
            content.push({
              type: "text",
              text: JSON.stringify(result?.structuredContent ?? result ?? {}),
            });
          }
          return {
            content,
            details: { server: serverName, tool: tool.name },
            ...(result?.isError === true ? { isError: true } : {}),
          };
        },
      });
    }
  };

  await ensureTools().catch(() => undefined);
  pi.on("session_start", async () => {
    if (!connected) await ensureTools().catch(() => undefined);
  });
}
"#;

pub const DRIVER: Driver = Driver {
    kind: "pi",
    label: "Pi",
    binaries: &["pi"],
    home_env: Some("PI_CODING_AGENT_DIR"),
    login_args: &[],
    open,
    models,
    usage,
};

enum PiIncoming {
    Event(Value),
    Closed(String),
}

type PendingMap = Arc<Mutex<Option<HashMap<String, mpsc::Sender<Result<Value, String>>>>>>;

struct PiRpc {
    writer: Writer,
    pending: PendingMap,
    next: AtomicU64,
    _process: Mutex<Process>,
}

impl PiRpc {
    fn spawn(
        cli: &Path,
        args: &[&str],
        cwd: Option<&Path>,
        env: &[(String, String)],
        mut handler: impl FnMut(PiIncoming, &Writer) + Send + 'static,
    ) -> Result<Self, String> {
        let pending: PendingMap = Arc::new(Mutex::new(Some(HashMap::new())));
        let replies = Arc::clone(&pending);
        let closed = Arc::clone(&pending);
        let (tx, rx) = mpsc::channel::<(PiIncoming, Option<Writer>)>();
        let exit_tx = tx.clone();

        thread::spawn(move || {
            let mut writer = None;
            for (msg, from) in rx {
                if from.is_some() {
                    writer = from;
                }
                let fallback = Writer::closed();
                let w = writer.as_ref().unwrap_or(&fallback);
                handler(msg, w);
            }
        });

        let process = Process::spawn(
            cli,
            args,
            cwd,
            env,
            move |line, writer| {
                let Ok(msg) = serde_json::from_str::<Value>(line) else {
                    return;
                };
                if msg["type"].as_str() == Some("response") {
                    if let Some(id) = msg["id"].as_str() {
                        let sender = replies
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner)
                            .as_mut()
                            .and_then(|map| map.remove(id));
                        if let Some(sender) = sender {
                            let res = if msg["success"].as_bool() == Some(true) {
                                Ok(msg["data"].clone())
                            } else {
                                Err(msg["error"].as_str().map(str::to_owned).unwrap_or_else(|| {
                                    let cmd = msg["command"].as_str().unwrap_or("rpc");
                                    format!("Pi RPC {cmd} failed.")
                                }))
                            };
                            let _ = sender.send(res);
                            return;
                        }
                    }
                    // Unmatched responses (e.g. fire-and-forget prompt rejections) go to the handler.
                }
                let _ = tx.send((PiIncoming::Event(msg), Some(writer.clone())));
            },
            move |stderr| {
                closed.lock().unwrap_or_else(PoisonError::into_inner).take();
                let _ = exit_tx.send((PiIncoming::Closed(stderr), None));
            },
        )?;

        let writer = process.writer().clone();
        Ok(Self {
            writer,
            pending,
            next: AtomicU64::new(1),
            _process: Mutex::new(process),
        })
    }

    fn send_with_id(&self, record: &mut Map<String, Value>) -> Result<String, String> {
        let id = format!("req-{}", self.next.fetch_add(1, Ordering::Relaxed));
        record.insert("id".into(), json!(id));
        self.writer.json(&Value::Object(record.clone()))?;
        Ok(id)
    }

    fn call(&self, mut record: Map<String, Value>, timeout: Duration) -> Result<Value, String> {
        let id = format!("req-{}", self.next.fetch_add(1, Ordering::Relaxed));
        record.insert("id".into(), json!(id));
        let (tx, rx) = mpsc::channel();
        self.pending
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_mut()
            .ok_or("The Pi process has exited.")?
            .insert(id.clone(), tx);
        if let Err(err) = self.writer.json(&Value::Object(record)) {
            if let Some(map) = self
                .pending
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .as_mut()
            {
                map.remove(&id);
            }
            return Err(err);
        }
        match rx.recv_timeout(timeout) {
            Ok(res) => res,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Some(map) = self
                    .pending
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .as_mut()
                {
                    map.remove(&id);
                }
                Err("Pi RPC request timed out.".into())
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err("The Pi process has exited.".into()),
        }
    }
}

#[derive(Default)]
struct ToolTrack {
    name: String,
    input: Value,
}

struct ActiveTurn {
    turn_seq: u64,
    started_at: Instant,
    interrupted: bool,
    message_ordinal: u64,
    prompt_id: Option<String>,
    streamed_blocks: HashMap<(u64, u64), usize>,
    tools: HashMap<String, ToolTrack>,
    usage: TokenUsage,
    has_usage: bool,
    failure: Option<String>,
}

struct SessionState {
    turn_seq: u64,
    active: Option<ActiveTurn>,
    probe_tx: Option<mpsc::Sender<u64>>,
}

struct PiAdapter {
    rpc: Arc<PiRpc>,
    session_file: Option<String>,
    baseline_model: Option<(String, String)>,
    applied_model: Option<String>,
    baseline_thinking: Option<String>,
    applied_thinking: Option<String>,
    discovered_models: Vec<(String, String)>,
    state: Arc<Mutex<SessionState>>,
    emit: Emit,
    closing: Arc<AtomicBool>,
    _probe_tx: mpsc::Sender<u64>,
}

impl Adapter for PiAdapter {
    fn send(&mut self, turn: &Turn) -> Result<(), String> {
        {
            let state = lock(&self.state);
            if state.active.is_some() {
                return Err("A Pi turn is already in progress.".into());
            }
        }

        if let Some(slug) = turn.model.map(str::trim).filter(|m| !m.is_empty()) {
            if self.applied_model.as_deref() != Some(slug) {
                let (provider, model_id) = resolve_model_slug(slug, &self.discovered_models)
                    .ok_or_else(|| format!("Pi model '{slug}' must use provider/model format."))?;
                let mut cmd = Map::new();
                cmd.insert("type".into(), json!("set_model"));
                cmd.insert("provider".into(), json!(provider));
                cmd.insert("modelId".into(), json!(model_id));
                let _ = self.rpc.call(cmd, CONTROL_TIMEOUT)?;
                self.applied_model = Some(slug.to_owned());
                (self.emit)(Event::Session {
                    provider_session_id: self.session_file.clone().unwrap_or_default(),
                    model: Some(slug.to_owned()),
                });
            }
        } else if self.applied_model.is_some() {
            if let Some((provider, model_id)) = &self.baseline_model {
                let mut cmd = Map::new();
                cmd.insert("type".into(), json!("set_model"));
                cmd.insert("provider".into(), json!(provider));
                cmd.insert("modelId".into(), json!(model_id));
                let _ = self.rpc.call(cmd, CONTROL_TIMEOUT);
                self.applied_model = None;
            }
        }

        let target_thinking = turn
            .effort
            .map(effort_to_pi_thinking)
            .map(str::to_owned)
            .or_else(|| self.baseline_thinking.clone());
        if let Some(level) = target_thinking {
            if self.applied_thinking.as_deref() != Some(level.as_str()) {
                let mut cmd = Map::new();
                cmd.insert("type".into(), json!("set_thinking_level"));
                cmd.insert("level".into(), json!(level));
                if self.rpc.call(cmd, CONTROL_TIMEOUT).is_ok() {
                    self.applied_thinking = Some(level);
                }
            }
        }

        let message = match turn.mode {
            Mode::Plan => {
                if turn.prompt.trim().is_empty() {
                    PLAN_NOTE.to_owned()
                } else {
                    format!("{PLAN_NOTE}\n\n{}", turn.prompt)
                }
            }
            Mode::Chat => turn.prompt.to_owned(),
        };
        let images = build_prompt_images(turn.images)?;
        if message.trim().is_empty() && images.is_empty() {
            return Err("Pi turns require a prompt or at least one image.".into());
        }

        let mut prompt_cmd = Map::new();
        prompt_cmd.insert("type".into(), json!("prompt"));
        prompt_cmd.insert("message".into(), json!(message));
        prompt_cmd.insert("streamingBehavior".into(), json!("steer"));
        if !images.is_empty() {
            prompt_cmd.insert("images".into(), Value::Array(images));
        }

        let turn_seq = {
            let mut state = lock(&self.state);
            state.turn_seq += 1;
            let seq = state.turn_seq;
            state.active = Some(ActiveTurn {
                turn_seq: seq,
                started_at: Instant::now(),
                interrupted: false,
                message_ordinal: 0,
                prompt_id: None,
                streamed_blocks: HashMap::new(),
                tools: HashMap::new(),
                usage: TokenUsage::default(),
                has_usage: false,
                failure: None,
            });
            seq
        };
        (self.emit)(Event::Status {
            status: Status::Running,
        });

        match self.rpc.send_with_id(&mut prompt_cmd) {
            Ok(id) => {
                let mut state = lock(&self.state);
                if let Some(active) = state.active.as_mut() {
                    if active.turn_seq == turn_seq {
                        active.prompt_id = Some(id);
                    }
                }
                Ok(())
            }
            Err(err) => {
                lock(&self.state).active = None;
                (self.emit)(Event::Status {
                    status: Status::Idle,
                });
                Err(err)
            }
        }
    }

    fn steer(&mut self, prompt: &str) -> Result<(), String> {
        if !lock(&self.state)
            .active
            .as_ref()
            .is_some_and(|t| !t.interrupted && t.prompt_id.is_some())
        {
            return Err("Wait for a live Pi prompt.".into());
        }
        let mut cmd = Map::new();
        cmd.insert("type".into(), json!("steer"));
        cmd.insert("message".into(), json!(prompt));
        self.rpc
            .call(cmd, CONTROL_TIMEOUT)
            .map(|_| ())
            .map_err(|_| "Delivery unconfirmed. Check the Pi thread before sending again.".into())
    }

    fn interrupt(&mut self) -> Result<(), String> {
        {
            let mut state = lock(&self.state);
            let Some(active) = state.active.as_mut() else {
                return Ok(());
            };
            active.interrupted = true;
        }
        let mut clear = Map::new();
        clear.insert("type".into(), json!("clear_queue"));
        let _ = self.rpc.call(clear, Duration::from_secs(2));

        let mut abort = Map::new();
        abort.insert("type".into(), json!("abort"));
        self.rpc.call(abort, INTERRUPT_TIMEOUT)?;
        Ok(())
    }
}

impl Drop for PiAdapter {
    fn drop(&mut self) {
        self.closing.store(true, Ordering::Release);
        lock(&self.state).probe_tx.take();
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn stage_mcp_extension() -> Result<PathBuf, String> {
    let path = std::env::temp_dir().join(MCP_EXTENSION_FILE);
    let unchanged = fs::read_to_string(&path)
        .map(|existing| existing == PI_MCP_EXTENSION_SOURCE)
        .unwrap_or(false);
    if !unchanged {
        io::atomic_write(&path, PI_MCP_EXTENSION_SOURCE.as_bytes())?;
    }
    Ok(path)
}

fn build_pi_env(
    base: &[(String, String)],
    mcp: Option<&crate::agent::adapter::McpEndpoint>,
) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = base
        .iter()
        .filter(|(k, _)| {
            !k.eq_ignore_ascii_case(MCP_URL_ENV)
                && !k.eq_ignore_ascii_case(MCP_TOKEN_ENV)
                && !k.eq_ignore_ascii_case(MCP_NAME_ENV)
                && !k.eq_ignore_ascii_case("T3_MCP_URL")
                && !k.eq_ignore_ascii_case("T3_MCP_BEARER_TOKEN")
                && !k.eq_ignore_ascii_case("T3_MCP_BROWSER_TOOLS")
                && !k.eq_ignore_ascii_case("T3_PI_MCP_EXTENSION_PATH")
        })
        .cloned()
        .collect();
    if let Some(mcp) = mcp {
        env.push((MCP_URL_ENV.into(), mcp.url.clone()));
        env.push((MCP_TOKEN_ENV.into(), mcp.token.clone()));
        env.push((MCP_NAME_ENV.into(), mcp.name.into()));
    }
    env
}

fn build_pi_args(
    resume: Option<&str>,
    instructions: Option<&str>,
    extension_path: Option<&Path>,
) -> Vec<String> {
    let mut args = vec!["--mode".to_owned(), "rpc".to_owned()];
    if let Some(session) = resume.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--session".to_owned());
        args.push(session.to_owned());
    }
    if let Some(instr) = instructions.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--append-system-prompt".to_owned());
        args.push(instr.to_owned());
    }
    if let Some(ext) = extension_path {
        args.push("--extension".to_owned());
        args.push(ext.to_string_lossy().into_owned());
    }
    args
}

fn open(launch: Launch) -> Result<Box<dyn Adapter>, String> {
    let extension_path = match &launch.mcp {
        Some(_) => Some(stage_mcp_extension()?),
        None => None,
    };
    let env = build_pi_env(&launch.env, launch.mcp.as_ref());
    let resume = launch
        .resume
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let (probe_tx, probe_rx) = mpsc::channel::<u64>();
    let state = Arc::new(Mutex::new(SessionState {
        turn_seq: 0,
        active: None,
        probe_tx: Some(probe_tx.clone()),
    }));
    let closing = Arc::new(AtomicBool::new(false));

    let spawn_conn = |session_resume: Option<&str>| {
        let mut args = build_pi_args(
            session_resume,
            launch.instructions.as_deref(),
            extension_path.as_deref(),
        );
        if launch.ephemeral {
            args.extend(
                [
                    "--no-session",
                    "--no-tools",
                    "--no-mcp",
                    "--no-extensions",
                    "--no-skills",
                    "--no-prompt-templates",
                    "--no-context-files",
                ]
                .map(str::to_owned),
            );
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let state = Arc::clone(&state);
        let emit = Arc::clone(&launch.emit);
        let closing = Arc::clone(&closing);
        PiRpc::spawn(
            &launch.cli,
            &arg_refs,
            Some(&launch.cwd),
            &env,
            move |incoming, writer| match incoming {
                PiIncoming::Event(event) => {
                    if event["type"] == "extension_ui_request" {
                        if let Some(request) = extension_question(&state, &event, writer) {
                            emit(Event::Request(request));
                            return;
                        }
                    }
                    let events = handle_event(&state, &event, writer);
                    for ev in events {
                        emit(ev);
                    }
                }
                PiIncoming::Closed(stderr) => {
                    if closing.load(Ordering::Acquire) {
                        return;
                    }
                    let events = handle_closed(&state, &stderr);
                    for ev in events {
                        emit(ev);
                    }
                }
            },
        )
    };

    let (rpc, state_data) = {
        let conn = spawn_conn(resume.as_deref())?;
        let mut cmd = Map::new();
        cmd.insert("type".into(), json!("get_state"));
        match conn.call(cmd, STARTUP_TIMEOUT) {
            Ok(data) => (Arc::new(conn), data),
            Err(_) if resume.is_some() => {
                drop(conn);
                let fresh = spawn_conn(None)?;
                let mut cmd = Map::new();
                cmd.insert("type".into(), json!("get_state"));
                let data = fresh.call(cmd, STARTUP_TIMEOUT)?;
                (Arc::new(fresh), data)
            }
            Err(err) => return Err(err),
        }
    };

    // Fallback settle probe for `agent_end` when older Pi builds omit `agent_settled`.
    {
        let rpc = Arc::clone(&rpc);
        let state = Arc::clone(&state);
        let emit = Arc::clone(&launch.emit);
        let closing = Arc::clone(&closing);
        thread::spawn(move || {
            for seq in probe_rx {
                if closing.load(Ordering::Acquire) {
                    break;
                }
                let mut cmd = Map::new();
                cmd.insert("type".into(), json!("get_state"));
                if let Ok(live) = rpc.call(cmd, Duration::from_secs(3)) {
                    let streaming = live["isStreaming"].as_bool() == Some(true);
                    let compacting = live["isCompacting"].as_bool() == Some(true);
                    let pending = live["pendingMessageCount"].as_u64().unwrap_or(0);
                    if !streaming && !compacting && pending == 0 {
                        let mut stats = Map::new();
                        stats.insert("type".into(), json!("get_session_stats"));
                        if let Ok(data) = rpc.call(stats, Duration::from_secs(3)) {
                            if let Some(context) = pi_context(&data) {
                                if lock(&state).turn_seq == seq && !closing.load(Ordering::Acquire)
                                {
                                    emit(context);
                                }
                            }
                        }
                        let events = {
                            let mut guard = lock(&state);
                            if guard
                                .active
                                .as_ref()
                                .is_some_and(|active| active.turn_seq == seq)
                            {
                                let turn = guard.active.take().unwrap();
                                finalize_turn(turn)
                            } else {
                                Vec::new()
                            }
                        };
                        for ev in events {
                            emit(ev);
                        }
                    }
                }
            }
        });
    }

    let mut models_cmd = Map::new();
    models_cmd.insert("type".into(), json!("get_available_models"));
    let discovered_models = rpc
        .call(models_cmd, CONTROL_TIMEOUT)
        .ok()
        .map(|data| extract_model_pairs(&data))
        .unwrap_or_default();

    let session_file = state_data["sessionFile"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let baseline_model = extract_state_model(&state_data);
    let baseline_thinking = state_data["thinkingLevel"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let initial_model = baseline_model.as_ref().map(|(p, id)| format!("{p}/{id}"));

    (launch.emit)(Event::Session {
        provider_session_id: session_file.clone().unwrap_or_default(),
        model: initial_model,
    });

    Ok(Box::new(PiAdapter {
        rpc,
        session_file,
        baseline_model,
        applied_model: None,
        baseline_thinking: baseline_thinking.clone(),
        applied_thinking: baseline_thinking,
        discovered_models,
        state,
        emit: launch.emit,
        closing,
        _probe_tx: probe_tx,
    }))
}

fn models(probe: &Probe) -> Result<Vec<ModelInfo>, String> {
    let env = build_pi_env(&probe.env, None);
    let attempts: [&[&str]; 2] = [
        &["--mode", "rpc", "--no-session", "--offline"],
        &["--mode", "rpc", "--no-session", "--offline", "--no-approve"],
    ];

    let mut last_err = None;
    for args in attempts {
        let rpc = PiRpc::spawn(&probe.cli, args, None, &env, |_, _| {})?;
        let mut state_cmd = Map::new();
        state_cmd.insert("type".into(), json!("get_state"));
        let state_res = rpc.call(state_cmd, PROBE_TIMEOUT);
        let state_data = match state_res {
            Ok(data) => data,
            Err(err) => {
                last_err = Some(err);
                continue;
            }
        };
        let mut models_cmd = Map::new();
        models_cmd.insert("type".into(), json!("get_available_models"));
        let models_data = rpc.call(models_cmd, PROBE_TIMEOUT)?;
        return parse_available_models(&models_data, &state_data);
    }

    Err(last_err.unwrap_or_else(|| "Pi model discovery failed.".into()))
}

fn usage(_probe: &Probe) -> Result<Limits, String> {
    Ok(Limits {
        plan: None,
        windows: Vec::new(),
        unavailable: Some("Pi usage limits are unavailable.".into()),
        ..Default::default()
    })
}

fn extract_state_model(state: &Value) -> Option<(String, String)> {
    let model = &state["model"];
    let provider = model["provider"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let id = model["id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some((provider.to_owned(), id.to_owned()))
}

fn extract_model_pairs(data: &Value) -> Vec<(String, String)> {
    data["models"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    let provider = m["provider"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())?;
                    let id = m["id"].as_str().map(str::trim).filter(|s| !s.is_empty())?;
                    Some((provider.to_owned(), id.to_owned()))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn resolve_model_slug(slug: &str, known: &[(String, String)]) -> Option<(String, String)> {
    if let Some((p, id)) = known.iter().find(|(p, id)| format!("{p}/{id}") == slug) {
        return Some((p.clone(), id.clone()));
    }
    let (provider, model_id) = slug.split_once('/')?;
    if provider.is_empty() || model_id.is_empty() {
        return None;
    }
    Some((provider.to_owned(), model_id.to_owned()))
}

fn parse_available_models(data: &Value, _state: &Value) -> Result<Vec<ModelInfo>, String> {
    let entries = data["models"]
        .as_array()
        .ok_or("Pi returned an invalid model inventory.")?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in entries {
        let Some(provider) = entry["provider"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(id) = entry["id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let slug = format!("{provider}/{id}");
        if !seen.insert(slug.clone()) {
            continue;
        }
        let name = entry["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| slug.clone());
        let effort_levels = supported_thinking_levels(entry);
        out.push(ModelInfo {
            supports_images: entry["input"]
                .as_array()
                .map(|items| items.iter().any(|i| i == "image")),
            id: slug,
            name,
            description: provider.to_owned(),
            supports_effort: !effort_levels.is_empty(),
            effort_levels,
        });
    }
    Ok(out)
}

fn supported_thinking_levels(model: &Value) -> Vec<String> {
    if model["reasoning"].as_bool() != Some(true) {
        return Vec::new();
    }
    const LEVELS: &[&str] = &["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    let map = model["thinkingLevelMap"].as_object();
    LEVELS
        .iter()
        .filter(|&&level| {
            let mapped = map.and_then(|m| m.get(level));
            if matches!(mapped, Some(Value::Null)) {
                return false;
            }
            if matches!(level, "xhigh" | "max") {
                return mapped.is_some();
            }
            true
        })
        .map(|&s| s.to_owned())
        .collect()
}

fn effort_to_pi_thinking(effort: Effort) -> &'static str {
    match effort {
        Effort::Minimal => "minimal",
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::Xhigh => "xhigh",
        Effort::Max => "max",
    }
}

fn build_prompt_images(images: &[Image]) -> Result<Vec<Value>, String> {
    let mut out = Vec::with_capacity(images.len());
    for img in images {
        let bytes = fs::read(&img.path)
            .map_err(|e| format!("Could not read image {}: {e}", img.path.display()))?;
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(format!(
                "Image {} exceeds the 10 MiB limit.",
                img.path.display()
            ));
        }
        let mime = sniff_image_mime(&bytes).unwrap_or(img.mime.as_str());
        out.push(json!({
            "type": "image",
            "data": STANDARD.encode(&bytes),
            "mimeType": mime,
        }));
    }
    Ok(out)
}

fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn handle_closed(state: &Mutex<SessionState>, stderr: &str) -> Vec<Event> {
    let mut events = Vec::new();
    let active = lock(state).active.take();
    if active.is_some() || !stderr.trim().is_empty() {
        let message = if stderr.trim().is_empty() {
            "Pi process exited unexpectedly.".into()
        } else {
            format!("Pi exited: {}", stderr.trim())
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

fn handle_event(state: &Mutex<SessionState>, event: &Value, writer: &Writer) -> Vec<Event> {
    let Some(kind) = event["type"].as_str() else {
        return Vec::new();
    };
    if kind == "extension_ui_request" {
        respond_extension_ui(event, writer);
        return Vec::new();
    }

    let mut guard = lock(state);
    let Some(turn) = guard.active.as_mut() else {
        return Vec::new();
    };

    match kind {
        "response" => {
            if event["command"].as_str() == Some("prompt")
                && event["success"].as_bool() == Some(false)
                && (turn.prompt_id.is_none() || event["id"].as_str() == turn.prompt_id.as_deref())
            {
                let msg = event["error"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Pi rejected the prompt.")
                    .to_owned();
                let mut finished = guard.active.take().unwrap();
                finished.failure = Some(msg);
                return finalize_turn(finished);
            }
            Vec::new()
        }
        "message_start" => {
            if event["message"]["role"].as_str() == Some("assistant") {
                turn.message_ordinal += 1;
            }
            Vec::new()
        }
        "message_update" => {
            accumulate_usage(turn, &event["usage"]);
            let delta = &event["assistantMessageEvent"];
            let delta_type = delta["type"].as_str().unwrap_or("");
            let content_idx = delta["contentIndex"].as_u64().unwrap_or(0);
            let msg_ord = turn.message_ordinal.max(1);
            let msg_id = format!("pi-{}-{msg_ord}-{content_idx}", turn.turn_seq);

            match delta_type {
                "text_delta" => {
                    let text = delta["delta"].as_str().unwrap_or("");
                    if text.is_empty() {
                        return Vec::new();
                    }
                    *turn
                        .streamed_blocks
                        .entry((msg_ord, content_idx))
                        .or_insert(0) += text.len();
                    vec![Event::Text {
                        message_id: msg_id,
                        delta: text.to_owned(),
                    }]
                }
                "thinking_delta" => delta["delta"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(|text| Event::Thinking {
                        message_id: msg_id,
                        delta: text.to_owned(),
                    })
                    .into_iter()
                    .collect(),
                "text_end" => {
                    let streamed = turn
                        .streamed_blocks
                        .get(&(msg_ord, content_idx))
                        .copied()
                        .unwrap_or(0);
                    if streamed == 0 {
                        if let Some(full) = delta["content"].as_str().filter(|s| !s.is_empty()) {
                            turn.streamed_blocks
                                .insert((msg_ord, content_idx), full.len());
                            return vec![Event::Text {
                                message_id: msg_id,
                                delta: full.to_owned(),
                            }];
                        }
                    }
                    Vec::new()
                }
                _ => Vec::new(),
            }
        }
        "message_end" => {
            let msg = &event["message"];
            if msg["role"].as_str() != Some("assistant") {
                return Vec::new();
            }
            let usage = accumulate_usage(turn, &msg["usage"]);
            if msg["stopReason"].as_str() == Some("error") && turn.failure.is_none() {
                turn.failure = Some(
                    msg["errorMessage"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("Pi reported a model error.")
                        .to_owned(),
                );
            }
            usage
                .map(|usage| Event::Tokens { usage })
                .into_iter()
                .collect()
        }
        "tool_execution_start" => {
            let Some(id) = event["toolCallId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return Vec::new();
            };
            let name = event["toolName"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("tool")
                .to_owned();
            let input = event.get("args").cloned().unwrap_or_else(|| json!({}));
            turn.tools.insert(
                id.to_owned(),
                ToolTrack {
                    name: name.clone(),
                    input: input.clone(),
                },
            );
            vec![Event::Tool {
                tool_use_id: id.to_owned(),
                name,
                input,
                state: ToolState::Started,
                output: None,
            }]
        }
        "tool_execution_update" => {
            let Some(id) = event["toolCallId"].as_str() else {
                return Vec::new();
            };
            let Some(tool) = turn.tools.get(id) else {
                return Vec::new();
            };
            tool_result_output(&tool.name, &event["partialResult"])
                .map(|output| Event::Tool {
                    tool_use_id: id.to_owned(),
                    name: tool.name.clone(),
                    input: tool.input.clone(),
                    state: ToolState::Started,
                    output: Some(output),
                })
                .into_iter()
                .collect()
        }
        "tool_execution_end" => {
            let Some(id) = event["toolCallId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return Vec::new();
            };
            let tracked = turn.tools.remove(id);
            let name = event["toolName"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| tracked.as_ref().map(|t| t.name.clone()))
                .unwrap_or_else(|| "tool".into());
            let input = event
                .get("args")
                .filter(|v| !v.is_null())
                .cloned()
                .or_else(|| tracked.map(|t| t.input))
                .unwrap_or_else(|| json!({}));
            let is_error = event["isError"].as_bool() == Some(true);
            let output = tool_result_output(&name, &event["result"]);
            vec![Event::Tool {
                tool_use_id: id.to_owned(),
                name,
                input,
                state: if is_error {
                    ToolState::Error
                } else {
                    ToolState::Done
                },
                output,
            }]
        }
        "auto_retry_end" => {
            if event["success"].as_bool() == Some(true) {
                turn.failure = None;
            } else if event["success"].as_bool() == Some(false) {
                turn.failure = Some(
                    event["finalError"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("Pi auto-retry failed.")
                        .to_owned(),
                );
            }
            Vec::new()
        }
        "agent_settled" => {
            let finished = guard.active.take().unwrap();
            finalize_turn(finished)
        }
        "agent_end" => {
            let seq = turn.turn_seq;
            if let Some(tx) = &guard.probe_tx {
                let _ = tx.send(seq);
            }
            Vec::new()
        }
        _ => Vec::new(),
    }
}

fn pi_context(stats: &Value) -> Option<Event> {
    let usage = &stats["contextUsage"];
    Some(Event::Context {
        used: usage["tokens"].as_u64()?,
        capacity: usage["contextWindow"].as_u64(),
    })
}

fn extension_question(
    state: &Arc<Mutex<SessionState>>,
    event: &Value,
    writer: &Writer,
) -> Option<crate::agent::requests::Request> {
    use crate::agent::requests::{questions, Decision, Detail, Request};
    let id = event["id"].as_str()?.to_owned();
    let turn = lock(state)
        .active
        .as_ref()
        .filter(|t| !t.interrupted)?
        .turn_seq;
    let title = event["title"].as_str()?;
    let options: Vec<Value> = match event["method"].as_str()? {
        "select" => event["options"]
            .as_array()?
            .iter()
            .map(|v| json!({"label":v}))
            .collect(),
        "confirm" => vec![json!({"label":"Yes"}), json!({"label":"No"})],
        _ => return None,
    };
    if options.is_empty() {
        return None;
    }
    let questions = questions(
        &json!([{"id":"pi","question":title,"header":event["message"],"options":options}]),
        false,
    )?;
    let writer = writer.clone();
    let confirm = event["method"] == "confirm";
    let weak = Arc::downgrade(state);
    Some(Request {
        rpc_id: json!(id),
        turn: turn.to_string(),
        detail: Detail::Input { questions },
        timeout_ms: event["timeout"].as_u64(),
        reply: Box::new(move |decision| {
            let state = weak.upgrade().ok_or("Connection closed")?;
            if !lock(&state)
                .active
                .as_ref()
                .is_some_and(|t| t.turn_seq == turn && !t.interrupted)
            {
                return Err("Turn ended".into());
            }
            let mut response = json!({"type":"extension_ui_response","id":id});
            if let Decision::Answer { answers } = decision {
                let value = answers
                    .first()
                    .and_then(|a| a.first())
                    .ok_or("Missing answer")?;
                if confirm {
                    response["confirmed"] = json!(value == "Yes")
                } else {
                    response["value"] = json!(value)
                }
            } else {
                response["cancelled"] = json!(true)
            }
            writer.json(&response)
        }),
    })
}

fn respond_extension_ui(event: &Value, writer: &Writer) {
    let Some(id) = event["id"].as_str().filter(|s| !s.is_empty()) else {
        return;
    };
    let reply = match event["method"].as_str() {
        // An extension prompt can be a question or login challenge. Never choose for the user.
        Some("confirm" | "select" | "input" | "editor") => json!({
            "type": "extension_ui_response",
            "id": id,
            "cancelled": true,
        }),
        _ => return,
    };
    let _ = writer.json(&reply);
}

fn accumulate_usage(turn: &mut ActiveTurn, u: &Value) -> Option<TokenUsage> {
    let usage = TokenUsage {
        reasoning_tokens: None,
        input_tokens: u["input"].as_u64().unwrap_or_default(),
        output_tokens: u["output"].as_u64().unwrap_or_default(),
        cache_read_tokens: u["cacheRead"].as_u64().unwrap_or_default(),
        cache_write_tokens: u["cacheWrite"].as_u64().unwrap_or_default(),
        cost_usd: u["cost"]["total"]
            .as_f64()
            .filter(|c| c.is_finite() && *c > 0.0),
    };
    if !usage.has_tokens() && usage.cost_usd.is_none() {
        return None;
    }
    turn.has_usage = true;
    turn.usage.accumulate(usage);
    Some(turn.usage)
}

fn tool_result_output(name: &str, result: &Value) -> Option<String> {
    if let Some(diff) = result["details"]["diff"].as_str().filter(|s| !s.is_empty()) {
        return Some(diff.to_owned());
    }
    let output = extract_tool_output(result)?;
    if name == "bash" {
        return Some(super::tool_output_tail(&output).to_owned());
    }
    Some(output)
}

fn extract_tool_output(result: &Value) -> Option<String> {
    if let Some(s) = result.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return Some(s.to_owned());
    }
    if let Some(arr) = result["content"].as_array() {
        let joined: Vec<&str> = arr
            .iter()
            .filter_map(|b| b["text"].as_str())
            .filter(|s| !s.is_empty())
            .collect();
        if !joined.is_empty() {
            return Some(joined.join("\n"));
        }
    }
    if let Some(s) = result["text"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(s.to_owned());
    }
    None
}

fn finalize_turn(turn: ActiveTurn) -> Vec<Event> {
    let duration_ms = turn.started_at.elapsed().as_millis() as u64;
    if !turn.interrupted {
        if let Some(message) = turn.failure {
            return vec![
                Event::Error { message },
                Event::Status {
                    status: Status::Error,
                },
            ];
        }
    }
    let usage = turn.has_usage.then_some(turn.usage);
    vec![
        Event::Done {
            duration_ms,
            cost_usd: usage.and_then(|u| u.cost_usd),
            usage,
        },
        Event::Status {
            status: Status::Idle,
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::adapter::McpEndpoint;

    #[test]
    fn builds_launch_args_and_strips_inherited_mcp_env() {
        let ext = PathBuf::from("/tmp/ext.ts");
        let args = build_pi_args(Some("/tmp/sess.jsonl"), Some("Be concise."), Some(&ext));
        assert_eq!(
            args,
            vec![
                "--mode",
                "rpc",
                "--session",
                "/tmp/sess.jsonl",
                "--append-system-prompt",
                "Be concise.",
                "--extension",
                "/tmp/ext.ts",
            ]
        );

        let ep = McpEndpoint {
            name: "xim3k-agents",
            url: "http://127.0.0.1:9999/mcp".into(),
            token: "tok-1".into(),
        };
        let env = build_pi_env(
            &[
                ("XIM3K_MCP_URL".into(), "old".into()),
                ("T3_MCP_BEARER_TOKEN".into(), "old-tok".into()),
                ("PATH".into(), "/bin".into()),
            ],
            Some(&ep),
        );
        assert!(!env.iter().any(|(k, v)| k == "XIM3K_MCP_URL" && v == "old"));
        assert!(!env.iter().any(|(k, _)| k == "T3_MCP_BEARER_TOKEN"));
        assert!(env
            .iter()
            .any(|(k, v)| k == "XIM3K_MCP_URL" && v == "http://127.0.0.1:9999/mcp"));
        assert!(env
            .iter()
            .any(|(k, v)| k == "XIM3K_MCP_BEARER_TOKEN" && v == "tok-1"));
    }

    #[test]
    fn parses_available_models_and_thinking_levels() {
        let data = json!({
            "models": [
                {
                    "provider": "anthropic",
                    "id": "claude-sonnet-4-5",
                    "name": "Claude Sonnet 4.5",
                    "reasoning": true,
                    "thinkingLevelMap": { "xhigh": 32000, "max": null }
                },
                {
                    "provider": "openai",
                    "id": "gpt-4o",
                    "name": "GPT-4o",
                    "reasoning": false
                }
            ]
        });
        let models = parse_available_models(&data, &json!({})).unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "anthropic/claude-sonnet-4-5");
        assert!(models[0].supports_effort);
        assert_eq!(
            models[0].effort_levels,
            vec!["off", "minimal", "low", "medium", "high", "xhigh"]
        );
        assert_eq!(models[1].id, "openai/gpt-4o");
        assert!(!models[1].supports_effort);
        assert!(models[1].effort_levels.is_empty());
    }

    #[test]
    fn stats_distinguish_zero_context_from_unknown() {
        assert!(pi_context(&json!({"contextUsage":{"tokens":null}})).is_none());
        assert!(matches!(
            pi_context(&json!({"contextUsage":{"tokens":0,"contextWindow":1000}})),
            Some(Event::Context {
                used: 0,
                capacity: Some(1000)
            })
        ));
    }

    #[test]
    fn sums_token_usage_across_messages() {
        let mut usage = TokenUsage::default();
        usage.accumulate(TokenUsage {
            input_tokens: 100,
            cache_read_tokens: 50,
            ..Default::default()
        });
        usage.accumulate(TokenUsage {
            input_tokens: 10,
            output_tokens: 20,
            ..Default::default()
        });
        assert_eq!(
            (
                usage.input_tokens,
                usage.cache_read_tokens,
                usage.output_tokens
            ),
            (110, 50, 20)
        );
    }

    #[test]
    fn streams_text_deltas_tools_usage_and_settle() {
        let state = Mutex::new(SessionState {
            turn_seq: 1,
            active: Some(ActiveTurn {
                turn_seq: 1,
                started_at: Instant::now(),
                interrupted: false,
                message_ordinal: 0,
                prompt_id: Some("req-1".into()),
                streamed_blocks: HashMap::new(),
                tools: HashMap::new(),
                usage: TokenUsage::default(),
                has_usage: false,
                failure: None,
            }),
            probe_tx: None,
        });
        let w = Writer::closed();

        assert!(handle_event(
            &state,
            &json!({"type": "message_start", "message": {"role": "assistant"}}),
            &w
        )
        .is_empty());
        let thinking = handle_event(
            &state,
            &json!({ "type": "message_update",
                "assistantMessageEvent": { "type": "thinking_delta", "contentIndex": 1, "delta": "checking" }
            }),
            &w,
        );
        assert!(
            matches!(thinking.as_slice(), [Event::Thinking { message_id, delta }]
            if message_id == "pi-1-1-1" && delta == "checking")
        );
        let ev1 = handle_event(
            &state,
            &json!({
                "type": "message_update",
                "usage": { "input": 100, "cacheRead": 50, "cacheWrite": 10, "output": 20, "cost": { "total": 0.012 } },
                "assistantMessageEvent": { "type": "text_delta", "contentIndex": 0, "delta": "Hi " }
            }),
            &w,
        );
        assert!(
            matches!(&ev1[0], Event::Text { message_id, delta } if message_id == "pi-1-1-0" && delta == "Hi ")
        );

        // text_end must not duplicate already-streamed content.
        let end_txt = handle_event(
            &state,
            &json!({
                "type": "message_update",
                "assistantMessageEvent": { "type": "text_end", "contentIndex": 0, "content": "Hi " }
            }),
            &w,
        );
        assert!(end_txt.is_empty());

        let tool_start = handle_event(
            &state,
            &json!({
                "type": "tool_execution_start",
                "toolCallId": "tc-1",
                "toolName": "bash",
                "args": { "command": "ls" }
            }),
            &w,
        );
        assert!(matches!(
            &tool_start[0],
            Event::Tool { tool_use_id, name, state: ToolState::Started, .. }
            if tool_use_id == "tc-1" && name == "bash"
        ));

        let update = handle_event(
            &state,
            &json!({
                "type": "tool_execution_update", "toolCallId": "tc-1",
                "partialResult": { "content": [{ "type": "text", "text": "running tests" }] }
            }),
            &w,
        );
        assert!(
            matches!(update.as_slice(), [Event::Tool { state: ToolState::Started, output: Some(out), .. }]
            if out == "running tests")
        );

        let tool_end = handle_event(
            &state,
            &json!({
                "type": "tool_execution_end",
                "toolCallId": "tc-1",
                "toolName": "bash",
                "isError": false,
                "result": { "content": [{ "type": "text", "text": "Cargo.toml" }] }
            }),
            &w,
        );
        assert!(matches!(
            &tool_end[0],
            Event::Tool { state: ToolState::Done, output: Some(o), .. } if o == "Cargo.toml"
        ));

        let settled = handle_event(&state, &json!({ "type": "agent_settled" }), &w);
        assert!(matches!(
            &settled[0],
            Event::Done { cost_usd: Some(c), usage: Some(u), .. }
            if (*c - 0.012).abs() < 1e-9 && u.input_tokens == 100 && u.cache_read_tokens == 50 && u.output_tokens == 20
        ));
        assert!(matches!(
            &settled[1],
            Event::Status {
                status: Status::Idle
            }
        ));
    }

    #[test]
    fn unavailable_usage_returns_ok_with_reason() {
        let probe = Probe {
            cli: PathBuf::from("pi"),
            env: Vec::new(),
        };
        let limits = usage(&probe).unwrap();
        assert!(limits.windows.is_empty());
        assert!(limits.unavailable.is_some());
    }
}
