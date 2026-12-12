//! Live stdio observations. Connection lifetime and work lifetime are separate.
//! Sidecars contain only allowlisted identity, counts and opaque session tokens.
use crate::io;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, SyncSender},
    thread,
    time::{Duration, Instant},
};

const MAX_FRAME: usize = 32 * 1024 * 1024;
const MAX_PENDING: usize = 4096;
const MAX_QUEUED_BYTES: usize = 64 * 1024 * 1024;

fn open_lease(path: &Path) -> Result<File, String> {
    fs::create_dir_all(path.parent().ok_or("Missing MCP lease directory.")?)
        .map_err(|_| "Cannot prepare MCP revision lease.")?;
    OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)
        .map_err(|_| "Cannot open MCP revision lease.".into())
}
#[cfg(windows)]
fn byte_lock(file: &File, offset: u32, exclusive: bool) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::{
        Storage::FileSystem::{LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY},
        System::IO::OVERLAPPED,
    };
    let mut overlapped = OVERLAPPED::default();
    overlapped.Anonymous.Anonymous.Offset = offset;
    let flags = LOCKFILE_FAIL_IMMEDIATELY
        | if exclusive {
            LOCKFILE_EXCLUSIVE_LOCK
        } else {
            0
        };
    if unsafe { LockFileEx(file.as_raw_handle() as _, flags, 0, 1, 0, &mut overlapped) } == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}
/// Byte 1 still conflicts with legacy whole-file exclusive deletion locks.
/// Byte 0 reveals old shared sessions even with a modern peer on the revision.
/// Close the File to release the range; fs2::unlock targets another range.
pub fn revision_lease(path: &Path) -> Result<File, String> {
    let file = open_lease(path)?;
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        #[cfg(windows)]
        let result = byte_lock(&file, 1, false);
        #[cfg(not(windows))]
        let result = fs2::FileExt::try_lock_shared(&file);
        match result {
            Ok(()) => return Ok(file),
            Err(e)
                if e.raw_os_error() == fs2::lock_contended_error().raw_os_error()
                    && Instant::now() < deadline =>
            {
                thread::sleep(Duration::from_millis(10))
            }
            Err(_) => {
                return Err(
                    "The MCP revision is being changed. Retry once that operation finishes.".into(),
                )
            }
        }
    }
}
fn legacy_lease_present(path: &Path) -> Result<bool, String> {
    let file = open_lease(path)?;
    #[cfg(windows)]
    let result = byte_lock(&file, 0, true);
    #[cfg(not(windows))]
    let result = fs2::FileExt::try_lock_exclusive(&file);
    match result {
        Ok(()) => Ok(false),
        Err(e) if e.raw_os_error() == fs2::lock_contended_error().raw_os_error() => Ok(true),
        Err(_) => Err("Cannot verify MCP revision activity.".into()),
    }
}

pub fn gate_path(root: &Path, id: &str) -> PathBuf {
    root.join("locks/activity").join(format!("{id}.lock"))
}
fn session_dir(root: &Path, id: &str) -> PathBuf {
    root.join("sessions").join(id)
}
fn safe_dir(root: &Path, id: &str) -> Result<PathBuf, String> {
    crate::catalog::known_source(id)?;
    for path in [root.join("sessions"), session_dir(root, id)] {
        fs::create_dir_all(&path).map_err(|_| "Cannot prepare MCP session storage.")?;
        let metadata =
            fs::symlink_metadata(&path).map_err(|_| "Cannot inspect MCP session storage.")?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err("MCP session storage is redirected. No sessions were changed.".into());
        }
    }
    Ok(session_dir(root, id))
}
fn stop_token(directory: &Path) -> Result<Vec<u8>, String> {
    let path = directory.join("stop.json");
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() && meta.len() <= 128 => {
            fs::read(path).map_err(|_| "Cannot read MCP session stop state.".into())
        }
        _ => Err("Cannot verify MCP session stop state.".into()),
    }
}
/// Call only while holding the exclusive activity gate. This never addresses PIDs.
pub fn retire_idle(root: &Path, id: &str) -> Result<(), String> {
    let directory = safe_dir(root, id)?;
    stop_token(&directory)?;
    io::atomic_json(
        &directory.join("stop.json"),
        &uuid::Uuid::new_v4().to_string(),
    )
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    schema: u32,
    session_id: String,
    commit: String,
    client_id: Option<String>,
    active_requests: usize,
    phase: String,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub session_id: String,
    pub client_id: Option<String>,
    pub client_name: String,
    pub active_requests: usize,
    pub phase: String,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageView {
    pub id: String,
    pub sessions: Vec<SessionView>,
    pub untracked_session: bool,
}

fn client_name(id: &str) -> Option<&'static str> {
    Some(match id {
        "codex" => "Codex",
        "claude-code" => "Claude Code",
        "claude-desktop" => "Claude Desktop",
        "cursor" => "Cursor",
        "windsurf" => "Windsurf",
        "antigravity" => "Antigravity",
        "vscode" => "VS Code",
        "copilot" => "GitHub Copilot",
        "gemini" => "Gemini CLI",
        "cline" => "Cline",
        "roo-code" => "Roo Code",
        "continue" => "Continue",
        "opencode" => "OpenCode",
        _ => return None,
    })
}
fn identify(value: &Value) -> Option<String> {
    let name = value.pointer("/params/clientInfo/name")?.as_str()?;
    if name.len() > 128 {
        return None;
    }
    let name = name.to_ascii_lowercase().replace(['_', ' ', '.'], "-");
    // Only exact protocol identities / known prefixes. Never display arbitrary
    // clientInfo strings: they can contain paths, prompts or escape sequences.
    let id = if [
        "codex",
        "codex-mcp-client",
        "codex-cli",
        "codex-desktop",
        "openai-codex",
    ]
    .contains(&name.as_str())
    {
        "codex"
    } else if ["claude-code", "claude-code-cli", "claude-code-sdk"].contains(&name.as_str()) {
        "claude-code"
    } else if ["claude-ai", "claude-desktop", "claude"].contains(&name.as_str()) {
        "claude-desktop"
    } else if ["cursor", "cursor-vscode", "cursor-mcp-client"].contains(&name.as_str()) {
        "cursor"
    } else if ["windsurf", "windsurf-client"].contains(&name.as_str()) {
        "windsurf"
    } else if ["antigravity", "google-antigravity"].contains(&name.as_str()) {
        "antigravity"
    } else if ["visual-studio-code", "vscode", "vs-code"].contains(&name.as_str()) {
        "vscode"
    } else if ["github-copilot", "copilot-cli", "copilot"].contains(&name.as_str()) {
        "copilot"
    } else if ["gemini-cli", "gemini"].contains(&name.as_str()) {
        "gemini"
    } else if ["cline", "roo-code", "continue", "opencode"].contains(&name.as_str()) {
        name.as_str()
    } else {
        return None;
    };
    Some(id.into())
}

struct Session {
    directory: PathBuf,
    record: Record,
    liveness: Option<File>,
    initial_stop: Vec<u8>,
}
impl Session {
    fn new(root: &Path, id: &str, commit: &str) -> Result<Self, String> {
        let directory = safe_dir(root, id)?;
        let initial_stop = stop_token(&directory)?;
        let token = uuid::Uuid::new_v4().to_string();
        let live = io::locked_file(&directory.join(format!("{token}.live")), true)?;
        let session = Self {
            directory,
            record: Record {
                schema: 1,
                session_id: token,
                commit: commit.into(),
                client_id: None,
                active_requests: 0,
                phase: "starting".into(),
            },
            liveness: Some(live),
            initial_stop,
        };
        session.save()?;
        Ok(session)
    }
    fn save(&self) -> Result<(), String> {
        io::atomic_json(
            &self
                .directory
                .join(format!("{}.json", self.record.session_id)),
            &self.record,
        )
    }
    fn stopped(&self) -> Result<bool, String> {
        Ok(stop_token(&self.directory)? != self.initial_stop)
    }
    fn update(&mut self, tracker: &Tracker) -> Result<(), String> {
        let before = self.record.clone();
        self.record.client_id = tracker.client_id.clone();
        self.record.active_requests = tracker.active_count();
        self.record.phase = if tracker.active_count() > 0 {
            "working"
        } else if tracker.initialized {
            "idle"
        } else {
            "starting"
        }
        .into();
        if self.record == before {
            Ok(())
        } else {
            self.save()
        }
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        drop(self.liveness.take());
        let _ = fs::remove_file(
            self.directory
                .join(format!("{}.json", self.record.session_id)),
        );
        let _ = fs::remove_file(
            self.directory
                .join(format!("{}.live", self.record.session_id)),
        );
    }
}

/// Stale sidecars are ignored unless their OS liveness lease is still held.
pub fn snapshot(root: &Path, id: &str, commits: &[String]) -> Result<UsageView, String> {
    let directory = session_dir(root, id);
    let mut sessions = Vec::new();
    let mut untracked = false;
    if directory.exists() {
        safe_dir(root, id)?;
        for (count, entry) in fs::read_dir(&directory)
            .map_err(|_| "Cannot inspect MCP sessions.")?
            .enumerate()
        {
            if count >= 4096 {
                return Err("MCP session storage exceeds its inspection limit.".into());
            }
            let entry = entry.map_err(|_| "Cannot inspect MCP session entry.")?;
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("live") {
                continue;
            }
            let Some(token) = path
                .file_stem()
                .and_then(|s| s.to_str())
                .filter(|s| uuid::Uuid::parse_str(s).is_ok())
            else {
                continue;
            };
            let meta = match fs::symlink_metadata(&path) {
                Ok(meta) => meta,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err("Cannot inspect MCP session lease.".into()),
            };
            if !meta.is_file() || meta.file_type().is_symlink() {
                return Err("MCP session lease is redirected.".into());
            }
            let file = match OpenOptions::new().read(true).write(true).open(&path) {
                Ok(file) => file,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err("Cannot inspect MCP session lease.".into()),
            };
            match fs2::FileExt::try_lock_exclusive(&file) {
                Ok(()) => {
                    // Session UUIDs are never reused. Only unlocked stale
                    // records are removed; a live process always retains them.
                    let _ = fs::remove_file(directory.join(format!("{token}.json")));
                    drop(file);
                    let _ = fs::remove_file(&path);
                    continue;
                }
                Err(e) if e.raw_os_error() == fs2::lock_contended_error().raw_os_error() => {}
                Err(_) => return Err("Cannot verify MCP session liveness.".into()),
            }
            let record_path = directory.join(format!("{token}.json"));
            let record = (|| -> Option<Record> {
                let meta = fs::symlink_metadata(&record_path).ok()?;
                if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 2048 {
                    return None;
                }
                let mut bytes = Vec::new();
                File::open(record_path)
                    .ok()?
                    .take(2049)
                    .read_to_end(&mut bytes)
                    .ok()?;
                if bytes.len() > 2048 {
                    return None;
                }
                let record: Record = serde_json::from_slice(&bytes).ok()?;
                if record.schema != 1
                    || record.session_id != token
                    || !crate::catalog::valid_commit(&record.commit)
                    || record.active_requests > MAX_PENDING * 3
                    || !["starting", "idle", "working"].contains(&record.phase.as_str())
                    || (record.phase == "working") != (record.active_requests > 0)
                    || record
                        .client_id
                        .as_deref()
                        .is_some_and(|id| client_name(id).is_none())
                {
                    return None;
                }
                Some(record)
            })();
            if let Some(record) = record {
                sessions.push(SessionView {
                    session_id: record.session_id,
                    client_name: record
                        .client_id
                        .as_deref()
                        .and_then(client_name)
                        .unwrap_or("Unidentified client")
                        .into(),
                    client_id: record.client_id,
                    active_requests: record.active_requests,
                    phase: record.phase,
                });
            } else {
                untracked = true;
            }
        }
    }
    for commit in commits {
        if legacy_lease_present(&root.join("locks").join(id).join(format!("{commit}.lock")))? {
            untracked = true;
        }
    }
    sessions.sort_by(|a, b| {
        a.client_name
            .cmp(&b.client_name)
            .then(a.session_id.cmp(&b.session_id))
    });
    Ok(UsageView {
        id: id.into(),
        sessions,
        untracked_session: untracked,
    })
}

struct PendingRequest {
    work: bool,
    initialize: bool,
    task_result: Option<String>,
}
#[derive(Default)]
struct Tracker {
    client_id: Option<String>,
    initialized: bool,
    client: BTreeMap<String, PendingRequest>,
    server: BTreeMap<String, PendingRequest>,
    tasks: BTreeSet<String>,
}
fn rpc_id(value: &Value) -> Option<String> {
    match value.get("id")? {
        Value::String(_) | Value::Number(_) => serde_json::to_string(value.get("id")?).ok(),
        _ => None,
    }
}
fn work_method(method: &str) -> bool {
    !matches!(
        method,
        "initialize"
            | "ping"
            | "tools/list"
            | "resources/list"
            | "resources/templates/list"
            | "prompts/list"
            | "logging/setLevel"
            | "resources/subscribe"
            | "resources/unsubscribe"
            | "tasks/get"
            | "tasks/list"
            | "tasks/result"
            | "tasks/cancel"
            | "roots/list"
    )
}
impl Tracker {
    fn active_count(&self) -> usize {
        self.client
            .values()
            .chain(self.server.values())
            .filter(|request| request.work)
            .count()
            + self.tasks.len()
    }
    fn pending(&self) -> bool {
        !self.client.is_empty() || !self.server.is_empty() || !self.tasks.is_empty()
    }
    fn observe(&mut self, from_client: bool, value: &Value) -> Result<(), String> {
        if !value.is_object() || value.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Err(
                "The MCP sent an unsupported stdio frame; its session was closed safely.".into(),
            );
        }
        if let Some(method) = value.get("method").and_then(Value::as_str) {
            if from_client && method == "initialize" {
                self.client_id = identify(value);
            }
            if from_client && method == "notifications/initialized" {
                self.initialized = true;
            }
            if !from_client && method == "notifications/tasks/status" {
                self.observe_task(value.get("params").unwrap_or(&Value::Null))?;
            }
            if let Some(id) = rpc_id(value) {
                let pending = if from_client {
                    &mut self.client
                } else {
                    &mut self.server
                };
                if pending.len() >= MAX_PENDING || pending.contains_key(&id) {
                    return Err("The MCP exceeded its pending-request limit or reused an unfinished request ID.".into());
                }
                // Persist neither params nor arbitrary method names.
                pending.insert(
                    id,
                    PendingRequest {
                        work: work_method(method),
                        initialize: method == "initialize",
                        task_result: if from_client && method == "tasks/result" {
                            value
                                .pointer("/params/taskId")
                                .and_then(Value::as_str)
                                .filter(|s| s.len() <= 1024)
                                .map(str::to_owned)
                        } else {
                            None
                        },
                    },
                );
            }
        } else if (value.get("result").is_some() || value.get("error").is_some())
            && rpc_id(value).is_some()
        {
            let id = rpc_id(value).unwrap();
            let pending = if from_client {
                &mut self.server
            } else {
                &mut self.client
            };
            if let Some(request) = pending.remove(&id) {
                if !from_client && request.initialize && value.get("result").is_some() {
                    self.initialized = true;
                }
                if !from_client {
                    if value.get("result").is_some() {
                        if let Some(task) = request.task_result {
                            self.tasks.remove(&task);
                        }
                    }
                    if let Some(task) = value.pointer("/result/task") {
                        self.observe_task(task)?;
                    }
                    // tasks/get returns the task directly.
                    if let Some(result) = value.get("result").filter(|r| r.get("taskId").is_some())
                    {
                        self.observe_task(result)?;
                    }
                }
            }
        } else {
            return Err(
                "The MCP sent an invalid JSON-RPC message; its session was closed safely.".into(),
            );
        }
        Ok(())
    }
    fn observe_task(&mut self, value: &Value) -> Result<(), String> {
        let Some(id) = value.get("taskId").and_then(Value::as_str) else {
            return Ok(());
        };
        if id.len() > 1024 {
            return Err("The MCP exceeded its background-task tracking limit.".into());
        }
        match value.get("status").and_then(Value::as_str) {
            Some("completed" | "failed" | "cancelled") => {
                self.tasks.remove(id);
            }
            _ => {
                if self.tasks.len() >= MAX_PENDING && !self.tasks.contains(id) {
                    return Err("The MCP exceeded its background-task tracking limit.".into());
                }
                self.tasks.insert(id.into());
            }
        }
        Ok(())
    }
}

enum Event {
    Frame(bool, Vec<u8>),
    Written(u64),
    Closed(bool),
    Failed,
}
fn writer(
    mut destination: impl Write + Send + 'static,
    tx: SyncSender<Event>,
) -> mpsc::Sender<(u64, Vec<u8>)> {
    let (input, frames) = mpsc::channel::<(u64, Vec<u8>)>();
    thread::spawn(move || {
        for (token, frame) in frames {
            if destination
                .write_all(&frame)
                .and_then(|_| destination.flush())
                .is_err()
            {
                let _ = tx.send(Event::Failed);
                break;
            }
            if tx.send(Event::Written(token)).is_err() {
                break;
            }
        }
    });
    input
}
fn reader(input: impl Read + Send + 'static, from_client: bool, tx: SyncSender<Event>) {
    thread::spawn(move || {
        let mut input = BufReader::new(input);
        loop {
            let mut frame = Vec::new();
            let result = input
                .by_ref()
                .take((MAX_FRAME + 1) as u64)
                .read_until(b'\n', &mut frame);
            match result {
                Ok(0) => {
                    let _ = tx.send(Event::Closed(from_client));
                    break;
                }
                Ok(_) if frame.len() > MAX_FRAME => {
                    let _ = tx.send(Event::Failed);
                    break;
                }
                Ok(_) => {
                    if tx.send(Event::Frame(from_client, frame)).is_err() {
                        break;
                    }
                }
                Err(_) => {
                    let _ = tx.send(Event::Failed);
                    break;
                }
            }
        }
    });
}
struct ChildGuard {
    child: Child,
    job: Option<io::ProcessJob>,
}

/// A maintenance preflight can briefly own the gate and then refuse because a
/// different MCP is busy. Keep a newly received frame queued during that check
/// instead of closing an unrelated idle connection. A retirement token still
/// ends the relay immediately, even while maintenance retains the gate.
fn request_gate(root: &Path, id: &str, session: &Session) -> Result<Option<File>, String> {
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        if session.stopped()? {
            return Ok(None);
        }
        match io::locked_file(&gate_path(root, id), false) {
            Ok(lease) => return Ok(Some(lease)),
            Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
            Err(_) => return Err("This MCP connection is paused for hub maintenance. Reconnect after the hub finishes updating or changing the package.".into()),
        }
    }
}
impl Drop for ChildGuard {
    fn drop(&mut self) {
        drop(self.job.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The caller holds a revision lease until this function has reaped its child.
/// The startup gate closes the launch/uninstall race before sidecar creation.
pub fn relay(
    root: &Path,
    id: &str,
    commit: &str,
    mut command: Command,
    startup: File,
) -> Result<i32, String> {
    let mut session = Session::new(root, id, commit)?;
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|_| "MCP could not start.")?;
    let job = match io::ProcessJob::attach(&child) {
        Ok(job) => job,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };
    let mut child = ChildGuard {
        child,
        job: Some(job),
    };
    let child_input = child
        .child
        .stdin
        .take()
        .ok_or("MCP input is unavailable.")?;
    let child_output = child
        .child
        .stdout
        .take()
        .ok_or("MCP output is unavailable.")?;
    let (tx, rx) = mpsc::sync_channel(8);
    reader(std::io::stdin(), true, tx.clone());
    reader(child_output, false, tx.clone());
    // Independent writes keep both readers draining under duplex backpressure.
    // Quotas below bound these queues without blocking the observation loop.
    let input = writer(child_input, tx.clone());
    let output = writer(std::io::stdout(), tx);
    let mut tracker = Tracker::default();
    let mut gate = Some(startup);
    let mut writes = BTreeMap::<u64, (usize, Instant)>::new();
    let mut queued_bytes = 0;
    let mut next_write = 0u64;
    let mut server_closed = false;
    let mut exit_code = None;
    loop {
        if server_closed && writes.is_empty() {
            return Ok(exit_code
                .or_else(|| child.child.try_wait().ok().flatten().and_then(|s| s.code()))
                .unwrap_or(0));
        }
        if writes
            .values()
            .any(|(_, since)| since.elapsed() > Duration::from_secs(60))
        {
            return Err("An MCP transport write stalled for 60 seconds; its owned session was closed safely.".into());
        }
        if !tracker.pending() && writes.is_empty() {
            // Stop commands are written under the exclusive gate, so an active
            // request can never be selected for retirement.
            if session.stopped()? {
                return Ok(0);
            }
            drop(gate.take());
        }
        match rx.recv_timeout(Duration::from_millis(75)) {
            Ok(Event::Frame(from_client, frame)) => {
                if frame.iter().all(u8::is_ascii_whitespace) { continue; }
                let value: Value = serde_json::from_slice(&frame).map_err(|_| "The MCP sent invalid JSON; its session was closed safely.")?;
                if gate.is_none() {
                    match request_gate(root, id, &session)? {
                        Some(lease) => gate = Some(lease),
                        None => return Ok(0),
                    }
                }
                if session.stopped()? { return Ok(0); }
                tracker.observe(from_client, &value)?;
                // Publish before forwarding a call; never show an idle record
                // while the server could already be processing that call.
                session.update(&tracker)?;
                if writes.len() >= MAX_PENDING || queued_bytes + frame.len() > MAX_QUEUED_BYTES {
                    return Err("MCP transport backpressure exceeded its bounded queue; its owned session was closed safely.".into());
                }
                queued_bytes += frame.len();
                next_write += 1;
                writes.insert(next_write,(frame.len(),Instant::now()));
                let destination = if from_client { &input } else { &output };
                destination.send((next_write,frame)).map_err(|_| "The AI client's MCP transport closed.")?;
            },
            Ok(Event::Written(token)) => {
                if let Some((bytes,_)) = writes.remove(&token) { queued_bytes -= bytes; }
            },
            Ok(Event::Closed(true)) => return Ok(0),
            Ok(Event::Closed(false)) => {
                server_closed = true;
            },
            Ok(Event::Failed) => return Err("The MCP transport failed or exceeded the 32 MiB message limit; its session was closed safely.".into()),
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(0),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Some(status) = child.child.try_wait().map_err(|_| "Cannot inspect the MCP process.")? {
                    exit_code = Some(status.code().unwrap_or(1));
                    // Descendants cannot retain the output pipe indefinitely.
                    drop(child.job.take());
                }
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    #[cfg(windows)]
    fn modern_and_legacy_leases_remain_delete_safe_and_distinguishable() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("revision.lock");
        let modern = revision_lease(&path).unwrap();
        assert!(!legacy_lease_present(&path).unwrap());
        assert!(io::locked_file(&path, true).is_err());
        let old = io::locked_file(&path, false).unwrap();
        assert!(legacy_lease_present(&path).unwrap());
        drop(old);
        assert!(!legacy_lease_present(&path).unwrap());
        drop(modern);
        let exclusive = io::locked_file(&path, true).unwrap();
        assert!(legacy_lease_present(&path).unwrap());
        drop(exclusive);
        assert!(!legacy_lease_present(&path).unwrap());
    }
    #[test]
    #[cfg(windows)]
    fn mixed_old_and_modern_sessions_never_hide_untracked_activity() {
        let root = tempfile::tempdir().unwrap();
        let commit = "a".repeat(40);
        let path = root
            .path()
            .join("locks/reddit")
            .join(format!("{commit}.lock"));
        let _modern = revision_lease(&path).unwrap();
        let _session = Session::new(root.path(), "reddit", &commit).unwrap();
        assert!(
            !snapshot(root.path(), "reddit", std::slice::from_ref(&commit))
                .unwrap()
                .untracked_session
        );
        let old = io::locked_file(&path, false).unwrap();
        let view = snapshot(root.path(), "reddit", std::slice::from_ref(&commit)).unwrap();
        assert_eq!(view.sessions.len(), 1);
        assert!(view.untracked_session);
        drop(old);
        assert!(
            !snapshot(root.path(), "reddit", std::slice::from_ref(&commit))
                .unwrap()
                .untracked_session
        );
    }
    #[test]
    fn explicit_task_result_finishes_work_without_status_notification() {
        let mut t = Tracker::default();
        t.observe(true, &json!({"jsonrpc":"2.0","id":1,"method":"tools/call"}))
            .unwrap();
        t.observe(
            false,
            &json!({"jsonrpc":"2.0","id":1,"result":{"task":{"taskId":"task","status":"working"}}}),
        )
        .unwrap();
        t.observe(
            true,
            &json!({"jsonrpc":"2.0","id":2,"method":"tasks/result","params":{"taskId":"task"}}),
        )
        .unwrap();
        assert_eq!(t.active_count(), 1);
        t.observe(
            false,
            &json!({"jsonrpc":"2.0","id":2,"result":{"content":[]}}),
        )
        .unwrap();
        assert!(!t.pending());
    }
    #[test]
    fn counts_work_only_and_preserves_id_type_direction_and_cancellation() {
        let mut t = Tracker::default();
        t.observe(true,&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"codex-mcp-client"}}})).unwrap();
        assert_eq!(t.client_id.as_deref(), Some("codex"));
        assert_eq!(t.active_count(), 0);
        t.observe(false, &json!({"jsonrpc":"2.0","id":1,"result":{}}))
            .unwrap();
        t.observe(true, &json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}))
            .unwrap();
        assert_eq!(t.active_count(), 0);
        t.observe(true,&json!({"jsonrpc":"2.0","id":"2","method":"tools/call","params":{"arguments":{"secret":"never persist"}}})).unwrap();
        t.observe(
            false,
            &json!({"jsonrpc":"2.0","id":"2","method":"sampling/createMessage"}),
        )
        .unwrap();
        assert_eq!(t.active_count(), 2);
        t.observe(
            true,
            &json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"2"}}),
        )
        .unwrap();
        assert_eq!(t.active_count(), 2);
        t.observe(true, &json!({"jsonrpc":"2.0","id":"2","result":{}}))
            .unwrap();
        assert_eq!(t.active_count(), 1);
        t.observe(false, &json!({"jsonrpc":"2.0","id":2,"result":{}}))
            .unwrap();
        assert_eq!(t.active_count(), 1);
        t.observe(
            false,
            &json!({"jsonrpc":"2.0","id":"2","error":{"code":-1,"message":"failed"}}),
        )
        .unwrap();
        assert!(!t.pending());
    }
    #[test]
    fn async_task_stays_active_until_terminal_status() {
        let mut t = Tracker::default();
        t.observe(true, &json!({"jsonrpc":"2.0","id":1,"method":"tools/call"}))
            .unwrap();
        t.observe(false,&json!({"jsonrpc":"2.0","id":1,"result":{"task":{"taskId":"opaque","status":"working"}}})).unwrap();
        assert_eq!(t.active_count(), 1);
        t.observe(false,&json!({"jsonrpc":"2.0","method":"notifications/tasks/status","params":{"taskId":"opaque","status":"completed"}})).unwrap();
        assert!(!t.pending());
    }
    #[test]
    fn stale_records_are_not_live_and_unknown_identity_never_leaks() {
        let root = tempfile::tempdir().unwrap();
        let mut session = Session::new(root.path(), "reddit", &"a".repeat(40)).unwrap();
        let mut tracker = Tracker::default();
        tracker.observe(true,&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"private / user / key"}}})).unwrap();
        session.update(&tracker).unwrap();
        let view = snapshot(root.path(), "reddit", &[]).unwrap();
        let text = serde_json::to_string(&view).unwrap();
        assert!(!text.contains("private"));
        assert_eq!(view.sessions[0].client_name, "Unidentified client");
        drop(session.liveness.take());
        assert!(snapshot(root.path(), "reddit", &[])
            .unwrap()
            .sessions
            .is_empty());
        assert!(!session
            .directory
            .join(format!("{}.json", session.record.session_id))
            .exists());
        assert!(!session
            .directory
            .join(format!("{}.live", session.record.session_id))
            .exists());
    }
    #[test]
    fn stop_generation_only_retires_existing_sessions_and_bad_records_are_unknown() {
        let root = tempfile::tempdir().unwrap();
        let old = Session::new(root.path(), "reddit", &"a".repeat(40)).unwrap();
        retire_idle(root.path(), "reddit").unwrap();
        assert!(old.stopped().unwrap());
        let new = Session::new(root.path(), "reddit", &"a".repeat(40)).unwrap();
        assert!(!new.stopped().unwrap());
        fs::write(
            new.directory
                .join(format!("{}.json", new.record.session_id)),
            b"broken",
        )
        .unwrap();
        assert!(
            snapshot(root.path(), "reddit", &[])
                .unwrap()
                .untracked_session
        );
    }

    #[test]
    fn a_refused_maintenance_preflight_does_not_drop_a_queued_idle_frame() {
        let root = tempfile::tempdir().unwrap();
        let session = Session::new(root.path(), "reddit", &"a".repeat(40)).unwrap();
        let maintenance = io::locked_file(&gate_path(root.path(), "reddit"), true).unwrap();
        let path = root.path().to_owned();
        let queued = thread::spawn(move || request_gate(&path, "reddit", &session).unwrap());
        thread::sleep(Duration::from_millis(40));
        drop(maintenance);
        let resumed = queued.join().unwrap().unwrap();
        assert!(io::locked_file(&gate_path(root.path(), "reddit"), true).is_err());
        drop(resumed);
        assert!(io::locked_file(&gate_path(root.path(), "reddit"), true).is_ok());
    }

    #[test]
    fn a_queued_idle_frame_obeys_retirement_without_waiting_for_maintenance_gate_release() {
        let root = tempfile::tempdir().unwrap();
        let session = Session::new(root.path(), "reddit", &"a".repeat(40)).unwrap();
        let maintenance = io::locked_file(&gate_path(root.path(), "reddit"), true).unwrap();
        let path = root.path().to_owned();
        let queued = thread::spawn(move || request_gate(&path, "reddit", &session).unwrap());
        thread::sleep(Duration::from_millis(40));
        retire_idle(root.path(), "reddit").unwrap();
        assert!(queued.join().unwrap().is_none());
        // The updater never had to reopen the request gate to reap the relay.
        assert!(io::locked_file(&gate_path(root.path(), "reddit"), false).is_err());
        drop(maintenance);
    }
    #[test]
    fn duplicate_ids_fail_closed_and_discovery_is_not_work() {
        let mut t = Tracker::default();
        for (id, method) in [
            "initialize",
            "ping",
            "tools/list",
            "resources/list",
            "prompts/list",
        ]
        .iter()
        .enumerate()
        {
            t.observe(true, &json!({"jsonrpc":"2.0","id":id,"method":method}))
                .unwrap();
        }
        assert_eq!(t.active_count(), 0);
        assert!(t.pending());
        assert!(t
            .observe(true, &json!({"jsonrpc":"2.0","id":0,"method":"tools/call"}))
            .is_err());
    }
}
