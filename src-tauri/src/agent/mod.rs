//! Native agent orchestration, informed by T3 Code (MIT, see LICENSE-T3CODE.txt).
const STANDALONE_PROJECT_ID: &str = "00000000-0000-4000-8000-000000000001";
pub mod adapter;
pub mod adapters;
pub mod api;
pub(crate) mod budgets;
pub(crate) mod checkpoints;
mod delegations;
pub mod jsonrpc;
pub mod mcp;
pub(crate) mod orchestrator;
pub(crate) mod pricing;
pub mod process;
mod providers;
pub mod requests;
pub mod shell;
pub mod sign_in;
pub(crate) mod skill_suggest;
pub(crate) mod storage;
pub(crate) mod turns;
pub mod updates;
mod vaults;

use crate::{
    git,
    usage::{self, ProviderUsage},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use delegations::Delegations;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError,
    },
    time::{Duration, Instant},
};
use turns::{PendingTurn, Work};
use uuid::Uuid;

const MAX_MESSAGES: usize = 2000;
const MAX_TOOL_OUTPUT: usize = 4000;
const MAX_PROMPT_CHARS: usize = 100_000;
const DEFAULT_TITLE: &str = "New chat";
const MAX_ATTACHMENTS: usize = 8;
const MAX_ATTACHMENT_BYTES: usize = 8 << 20;
const MAX_ATTACHMENTS_TOTAL: usize = 24 << 20;
const MODELS_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_DELEGATE_RESULT: usize = 20_000;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    id: String,
    #[serde(default = "claude_kind")]
    kind: String,
    label: String,
    profile_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(default = "yes")]
    allow_sub_agent: bool,
    #[serde(default = "yes")]
    enabled: bool,
    created_at: u64,
}
impl Provider {
    fn display_label(&self, providers: &[Provider]) -> String {
        let base = |p: &Provider| {
            let name = p.label.trim();
            p.email
                .as_deref()
                .and_then(sign_in::masked_label)
                .or_else(|| sign_in::masked_label(name))
                .unwrap_or_else(|| {
                    if name.is_empty()
                        || name == "Account"
                        || name.contains(['@', '/', '\\', ':'])
                        || name.chars().any(char::is_control)
                        || name.split_whitespace().any(|part| {
                            part.len() > 24 || part.starts_with("sk-") || part.starts_with("ghp_")
                        })
                        || name.to_ascii_lowercase().starts_with("bearer ")
                    {
                        "Account".to_owned()
                    } else {
                        name.to_owned()
                    }
                })
        };
        let name = base(self);
        if name == "Account" || providers.iter().any(|p| p.id != self.id && base(p) == name) {
            format!("{} · {}", name, self.id.chars().take(6).collect::<String>())
        } else {
            name
        }
    }

    fn default_for(kind: &str, label: &str) -> Self {
        Provider {
            id: Uuid::new_v4().to_string(),
            kind: kind.into(),
            label: label.into(),
            profile_dir: None,
            email: None,
            enabled: true,
            allow_sub_agent: true,
            created_at: now_ms(),
        }
    }
}
fn claude_kind() -> String {
    "claude".into()
}
fn yes() -> bool {
    true
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    id: String,
    name: String,
    path: String,
    created_at: u64,
    #[serde(default)]
    settings: orchestrator::ProjectSettings,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Idle,
    Running,
    Error,
}
#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}
#[derive(Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Chat,
    Plan,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    id: String,
    #[serde(default)]
    orchestrator: bool,
    project_id: String,
    provider_instance_id: String,
    title: String,
    #[serde(default)]
    title_set_by_user: Option<bool>,
    provider_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    needs_handoff: bool,
    created_at: u64,
    updated_at: u64,
    status: Status,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<Effort>,
    #[serde(default)]
    mode: Mode,
    /// Model the provider reported for display; never the user's choice.
    #[serde(default)]
    effective_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    context: Option<ContextReading>,
    /// Set for sub-agent sessions created by a delegation.
    #[serde(default)]
    parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "VecDeque::is_empty")]
    pending: VecDeque<PendingTurn>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContextReading {
    version: u8,
    account: String,
    thread: Option<String>,
    model: Option<String>,
    effective_model: Option<String>,
    generation: u64,
    at: u64,
    used: u64,
    capacity: Option<u64>,
    source: String,
}

impl Session {
    pub(crate) fn id(&self) -> &str {
        &self.id
    }
    pub(crate) fn title(&self) -> &str {
        &self.title
    }
    pub(crate) fn provider_id(&self) -> &str {
        &self.provider_instance_id
    }
}
#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
    Tool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    tool_use_id: String,
    name: String,
    input: Value,
    state: String,
    output: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct AttachmentRef {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    mime: String,
    #[serde(default)]
    bytes: usize,
    #[serde(default)]
    provenance: String,
    #[serde(default)]
    storage_key: Option<String>,
    name: String,
    kind: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentIn {
    id: Option<String>,
    provenance: Option<String>,
    name: String,
    mime: String,
    data_base64: String,
}
#[derive(Default)]
pub struct SendOpts {
    pub topic: Option<String>,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<Effort>,
    pub clear_effort: bool,
    pub mode: Option<Mode>,
    pub attachments: Vec<AttachmentIn>,
    pub local_paths: Vec<String>,

    pub message_id: Option<String>,
    pub retry_message_id: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnConfiguration {
    provider_id: String,
    provider_kind: String,
    account_label: String,
    model: Option<String>,
    effort: Option<Effort>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    id: String,
    role: Role,
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tool: Option<ToolCall>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    attachments: Option<Vec<AttachmentRef>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    local_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    local_references: Vec<LocalReference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delivery: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    child_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    turn_settings: Option<TurnConfiguration>,
    #[serde(default, skip_serializing_if = "is_false")]
    error: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    retryable: bool,
    created_at: u64,
}
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Data {
    budgets: budgets::Ledger,
    dismissed_defaults: HashSet<String>,
    auth_required: HashSet<String>,
    policy_defaults: HashMap<String, requests::Policy>,
    read_only_sessions: HashMap<String, String>,
    schema_version: u32,
    providers: Vec<Provider>,
    projects: Vec<Project>,
    sessions: Vec<Session>,
}
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Transcript<'a> {
    schema_version: u32,
    messages: Cow<'a, [Message]>,
}
#[derive(Serialize)]
pub struct ProjectView {
    #[serde(flatten)]
    project: Project,
    sessions: Vec<Session>,
}
#[derive(Serialize)]
pub struct StateView {
    projects: Vec<ProjectView>,
    providers: Vec<Provider>,
}
#[derive(Serialize)]
pub struct SessionView {
    session: Session,
    orchestrator: bool,
    messages: Vec<Message>,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ModelInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    supports_images: Option<bool>,
    id: String,
    name: String,
    description: String,
    supports_effort: bool,
    effort_levels: Vec<String>,
}
#[derive(Serialize)]
pub struct ModelList {
    #[serde(rename = "authenticationRequired")]
    authentication_required: bool,
    models: Vec<ModelInfo>,
    error: Option<String>,
}
#[derive(Clone, Serialize)]
pub struct ProviderStatus {
    installed: bool,
    version: Option<String>,
    error: Option<String>,
    /// Newest published CLI version, when the provider has a public feed and it was reachable.
    latest: Option<String>,
    /// The installed CLI is older than `latest`.
    outdated: bool,
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}
fn cap(s: &str, chars: usize) -> String {
    match s.char_indices().nth(chars) {
        Some((i, _)) => s[..i].into(),
        None => s.into(),
    }
}
/// Trimmed, non-empty, at most 100 characters.
fn clean(raw: &str, what: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(format!("{what} cannot be empty."));
    }
    Ok(cap(name, 100))
}
/// Drops the `\\?\` prefix canonicalize adds on Windows (drive paths only).
fn plain(path: PathBuf) -> PathBuf {
    match path.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => path,
    }
}
fn same_path(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}
fn find<T>(items: &[T], id: &str, key: impl Fn(&T) -> &str, what: &str) -> Result<usize, String> {
    Uuid::parse_str(id).map_err(|_| format!("Invalid {what} id."))?;
    items
        .iter()
        .position(|i| key(i) == id)
        .ok_or_else(|| format!("Unknown {what}."))
}
pub(crate) fn read_json<T: DeserializeOwned>(path: &Path) -> Option<T> {
    if !path.is_file() {
        return None;
    }
    match storage::read(path)
        .and_then(|bytes| serde_json::from_slice(&bytes).map_err(|e| e.to_string()))
    {
        Ok(value) => Some(value),
        Err(_) => {
            // Keep the unreadable file for inspection and start empty.
            let _ = fs::rename(path, path.with_extension(format!("corrupt-{}", now_ms())));
            None
        }
    }
}
fn is_false(value: &bool) -> bool {
    !value
}

fn new_message(id: &str, role: Role, text: &str, tool: Option<ToolCall>) -> Message {
    Message {
        id: id.into(),
        role,
        text: text.into(),
        tool,
        attachments: None,
        local_paths: vec![],
        local_references: vec![],
        delivery: None,
        child_session_id: None,
        turn_settings: None,
        error: false,
        retryable: false,
        created_at: now_ms(),
    }
}

/// A file name that is safe to create: no path parts, no reserved characters, at most 120 chars.
fn safe_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or_default();
    let base: String = base
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let name = cap(base.trim(), 120);
    let name = name.trim_end_matches(['.', ' ']);
    if name.is_empty() {
        "file".into()
    } else {
        name.into()
    }
}
struct Prepared {
    id: String,
    provenance: String,
    name: String,
    mime: String,
    image: bool,
    bytes: Vec<u8>,
}
/// Validates and decodes attachments before anything is written.
fn prepare(items: Vec<AttachmentIn>) -> Result<Vec<Prepared>, String> {
    if items.len() > MAX_ATTACHMENTS {
        return Err(format!(
            "At most {MAX_ATTACHMENTS} attachments per message."
        ));
    }
    let mut total = 0;
    items
        .into_iter()
        .map(|item| {
            let name = safe_name(&item.name);
            let too_big = || {
                format!(
                    "\"{name}\" is larger than {} MB.",
                    MAX_ATTACHMENT_BYTES >> 20
                )
            };
            if item.data_base64.len() > MAX_ATTACHMENT_BYTES / 3 * 4 + 8 {
                return Err(too_big());
            }
            let bytes = STANDARD
                .decode(item.data_base64.trim())
                .map_err(|_| format!("\"{name}\" is not valid base64."))?;
            if bytes.len() > MAX_ATTACHMENT_BYTES {
                return Err(too_big());
            }
            total += bytes.len();
            if total > MAX_ATTACHMENTS_TOTAL {
                return Err(format!(
                    "Attachments are larger than {} MB in total.",
                    MAX_ATTACHMENTS_TOTAL >> 20
                ));
            }
            let mime = item
                .mime
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            let image = matches!(
                mime.as_str(),
                "image/png" | "image/jpeg" | "image/gif" | "image/webp"
            );
            Ok(Prepared {
                id: item
                    .id
                    .as_deref()
                    .and_then(|id| Uuid::parse_str(id).ok())
                    .unwrap_or_else(Uuid::new_v4)
                    .to_string(),
                provenance: match item.provenance.as_deref() {
                    Some("paste") if mime == "text/plain" => "paste",
                    Some("clipboard") => "clipboard",
                    Some("drop") => "drop",
                    _ => "file",
                }
                .into(),
                name,
                mime,
                image,
                bytes,
            })
        })
        .collect()
}
/// Writes the files under `dir`; removes the ones already written if one fails.
fn save_attachments(dir: &Path, items: &[Prepared]) -> Result<Vec<PathBuf>, String> {
    fs::create_dir_all(dir).map_err(|e| format!("Cannot store attachments: {e}"))?;
    let mut paths = Vec::with_capacity(items.len());
    for item in items {
        let path = dir.join(format!("{}-{}", Uuid::new_v4(), item.name));
        if let Err(e) = storage::write(&path, &item.bytes) {
            paths.iter().for_each(|p| drop(fs::remove_file(p)));
            return Err(format!("Cannot store attachments: {e}"));
        }
        paths.push(path);
    }
    Ok(paths)
}

struct State {
    open_attachments: HashMap<String, tempfile::TempDir>,
    root: PathBuf,
    data: Data,
    transcripts: HashMap<String, Vec<Message>>,
    dirty_data: bool,
    dirty: HashSet<String>,
    adapter_ids: HashMap<String, u64>,
    requests: HashMap<String, Vec<requests::Pending>>,
    access: HashMap<String, (String, requests::Policy)>,
    notice_turns: HashMap<String, String>,
    updating_providers: HashSet<String>,
    removing_providers: HashSet<String>,
    active_checkpoints: HashMap<String, checkpoints::Active>,
    rewinding: HashSet<String>,
    workers: HashMap<String, mpsc::Sender<Work>>,
    stopping: HashSet<String>,
    suppress_terminal_status: HashSet<String>,
}
impl State {
    fn dir(&self) -> PathBuf {
        self.root.join("agent")
    }
    fn attachments_dir(&self, sid: &str) -> PathBuf {
        self.dir().join("attachments").join(sid)
    }
    fn transcript_path(&self, sid: &str) -> PathBuf {
        self.dir().join("sessions").join(format!("{sid}.json"))
    }
    fn load(root: &Path) -> Self {
        #[cfg(windows)]
        {
            let startup = crate::StartupTiming::start();
            if let Err(error) = storage::migrate(&root.join("agent")) {
                eprintln!("Agent data migration incomplete, will retry on next launch: {error}");
            }
            startup.record("agent storage migration");
        }
        let mut state = State {
            open_attachments: HashMap::new(),
            root: root.into(),
            data: Data::default(),
            transcripts: HashMap::new(),
            dirty_data: false,
            dirty: HashSet::new(),
            adapter_ids: HashMap::new(),
            requests: HashMap::new(),
            access: HashMap::new(),
            notice_turns: HashMap::new(),
            updating_providers: HashSet::new(),
            removing_providers: HashSet::new(),
            active_checkpoints: HashMap::new(),
            rewinding: HashSet::new(),
            workers: HashMap::new(),
            stopping: HashSet::new(),
            suppress_terminal_status: HashSet::new(),
        };
        state.data = read_json(&state.dir().join("state.json")).unwrap_or_default();
        state.data.schema_version = 1;
        for (sid, provider) in &state.data.read_only_sessions {
            state
                .access
                .insert(sid.clone(), (provider.clone(), requests::Policy::ReadOnly));
        }
        if !state.has_default("claude") && !state.data.dismissed_defaults.contains("claude") {
            state
                .data
                .providers
                .insert(0, Provider::default_for("claude", "Claude"));
            state.dirty_data = true;
        }
        state.recover();
        state.ensure_orchestrators();
        state
    }
    fn recover(&mut self) {
        self.dirty_data |= self.data.budgets.recover();
        let mut interrupted = Vec::new();
        let mut children = Vec::new();
        let now = now_ms();
        for session in &mut self.data.sessions {
            let had_pending = !session.pending.is_empty();
            if session.status == Status::Running {
                session.status = Status::Error;
                session.updated_at = now;
                session.pending.clear();
                interrupted.push(session.id.clone());
                if let Some(parent) = &session.parent_session_id {
                    children.push((parent.clone(), session.id.clone()));
                }
                self.dirty_data = true;
            } else if had_pending {
                session.pending.clear();
                session.updated_at = now;
                self.dirty_data = true;
            }
        }
        let reason = "The session was interrupted when the app closed.";
        for sid in interrupted {
            self.push(
                &sid,
                new_message(
                    &Uuid::new_v4().to_string(),
                    Role::Assistant,
                    &format!("Error: {reason}"),
                    None,
                ),
            );
        }
        for (parent, child) in children {
            let tool_id = format!("delegate-{child}");
            let messages = self.transcript(&parent);
            if let Some(i) = messages.iter().rposition(|m| {
                m.tool
                    .as_ref()
                    .is_some_and(|t| t.tool_use_id == tool_id && t.state == "started")
            }) {
                if let Some(tool) = messages[i].tool.as_mut() {
                    tool.state = "error".into();
                    tool.output = Some(reason.into());
                    self.touch(&parent);
                }
            }
        }
    }
    fn has_default(&self, kind: &str) -> bool {
        let default = |p: &Provider| p.kind == kind && p.profile_dir.is_none();
        self.data.providers.iter().any(default)
    }
    fn seed_providers(&mut self, installed: &[&adapter::Driver]) -> bool {
        let mut changed = false;
        for driver in installed {
            if driver.kind == "grok" {
                continue;
            }
            if !self.has_default(driver.kind) && !self.data.dismissed_defaults.contains(driver.kind)
            {
                self.data
                    .providers
                    .push(Provider::default_for(driver.kind, driver.label));
                changed = true;
            }
        }
        changed |= self.ensure_orchestrators();
        self.dirty_data |= changed;
        changed
    }
    fn flush(&mut self) -> Result<(), String> {
        let dir = self.dir();
        for sid in &self.dirty {
            if let Some(messages) = self.transcripts.get(sid) {
                let file = Transcript {
                    schema_version: 1,
                    messages: Cow::Borrowed(messages),
                };
                storage::write_json(&self.transcript_path(sid), &file)?;
            }
        }
        self.dirty.clear();
        if self.dirty_data {
            storage::write_json(&dir.join("state.json"), &self.data)?;
            self.dirty_data = false;
        }
        Ok(())
    }
    fn view(&self) -> StateView {
        let projects = self.data.projects.iter().map(|project| {
            let mut sessions: Vec<_> = self
                .data
                .sessions
                .iter()
                .filter(|s| s.project_id == project.id)
                .cloned()
                .collect();
            sessions.sort_by_key(|s| (!s.orchestrator, std::cmp::Reverse(s.updated_at)));
            ProjectView {
                project: project.clone(),
                sessions,
            }
        });
        StateView {
            projects: projects.collect(),
            providers: self
                .data
                .providers
                .iter()
                .cloned()
                .map(|mut provider| {
                    provider.label = provider.display_label(&self.data.providers);
                    provider.email = None;
                    provider.profile_dir = provider.profile_dir.map(|_| "managed".into());
                    provider
                })
                .collect(),
        }
    }
    fn transcript(&mut self, sid: &str) -> &mut Vec<Message> {
        if !self.transcripts.contains_key(sid) {
            let loaded = read_json::<Transcript>(&self.transcript_path(sid))
                .map(|t| t.messages.into_owned())
                .unwrap_or_default();
            self.transcripts.insert(sid.into(), loaded);
        }
        self.transcripts.entry(sid.into()).or_default()
    }
    fn push(&mut self, sid: &str, message: Message) {
        let messages = self.transcript(sid);
        messages.push(message);
        if messages.len() > MAX_MESSAGES {
            let extra = messages.len() - MAX_MESSAGES;
            messages.drain(..extra);
        }
        self.touch(sid);
    }
    fn touch(&mut self, sid: &str) {
        if !self.dirty.contains(sid) {
            self.dirty.insert(sid.into());
        }
    }
    fn session(&self, id: &str) -> Result<&Session, String> {
        let i = find(&self.data.sessions, id, |s| &s.id, "session")?;
        Ok(&self.data.sessions[i])
    }
    fn provider(&self, id: &str) -> Result<&Provider, String> {
        let i = find(&self.data.providers, id, |p| &p.id, "provider")?;
        Ok(&self.data.providers[i])
    }
    fn create_project(&mut self, path: &str, name: Option<&str>) -> Result<Project, String> {
        let path = fs::canonicalize(path).map_err(|_| "That folder does not exist.".to_string())?;
        if !path.is_dir() {
            return Err("The selected path is not a folder.".into());
        }
        let path = plain(path);
        let text = path.to_string_lossy().into_owned();
        if self.data.projects.iter().any(|p| same_path(&p.path, &text)) {
            return Err("This folder is already a project.".into());
        }
        let folder = path
            .file_name()
            .map_or(text.as_str().into(), |n| n.to_string_lossy());
        let project = Project {
            id: Uuid::new_v4().to_string(),
            name: clean(name.unwrap_or(&folder), "Project name")?,
            path: text,
            created_at: now_ms(),
            settings: orchestrator::ProjectSettings::default(),
        };
        self.data.projects.push(project.clone());
        self.ensure_orchestrator(self.data.projects.len() - 1);
        self.dirty_data = true;
        Ok(project)
    }
    fn rename_project(&mut self, id: &str, name: &str) -> Result<(), String> {
        let i = find(&self.data.projects, id, |p| &p.id, "project")?;
        self.data.projects[i].name = clean(name, "Project name")?;
        self.dirty_data = true;
        Ok(())
    }
    /// Removes the project and its sessions; returns the removed sessions so
    /// the caller can stop them. Never touches the user's folder.
    fn delete_project(&mut self, id: &str) -> Result<Vec<Session>, String> {
        let i = find(&self.data.projects, id, |p| &p.id, "project")?;
        self.data.projects.remove(i);
        let (gone, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.data.sessions)
            .into_iter()
            .partition(|s| s.project_id == id);
        self.data.sessions = kept;
        for session in &gone {
            self.forget_transcript(&session.id);
        }
        self.dirty_data = true;
        Ok(gone)
    }
    fn forget_transcript(&mut self, sid: &str) {
        self.transcripts.remove(sid);
        self.dirty.remove(sid);
        let _ = fs::remove_file(self.transcript_path(sid));
        self.open_attachments.remove(sid);
        let _ = fs::remove_dir_all(self.attachments_dir(sid));
    }
    fn create_session(
        &mut self,
        project_id: &str,
        provider_id: &str,
        title: Option<&str>,
        parent: Option<&str>,
    ) -> Result<Session, String> {
        find(&self.data.projects, project_id, |p| &p.id, "project")?;
        self.provider(provider_id)?;
        let now = now_ms();
        let session = Session {
            id: Uuid::new_v4().to_string(),
            orchestrator: false,
            project_id: project_id.into(),
            provider_instance_id: provider_id.into(),
            title_set_by_user: Some(parent.is_some()),
            title: title.map_or(Ok(DEFAULT_TITLE.into()), |t| clean(t, "Title"))?,
            provider_session_id: None,
            needs_handoff: false,
            created_at: now,
            updated_at: now,
            status: Status::Idle,
            model: None,
            effort: None,
            mode: Mode::Chat,
            effective_model: None,
            context: None,
            parent_session_id: parent.map(Into::into),
            pending: VecDeque::new(),
        };
        self.data.sessions.push(session.clone());
        self.dirty_data = true;
        Ok(session)
    }
    fn rename_session(&mut self, id: &str, title: &str) -> Result<(), String> {
        let i = find(&self.data.sessions, id, |s| &s.id, "session")?;
        if self.data.sessions[i].orchestrator {
            return Err("The orchestrator cannot be renamed.".into());
        }
        self.data.sessions[i].title = clean(title, "Title")?;
        self.data.sessions[i].title_set_by_user = Some(true);
        self.dirty_data = true;
        Ok(())
    }
    /// Removes the session and its sub-agent sessions; returns everything removed.
    fn delete_session(&mut self, id: &str) -> Result<Vec<Session>, String> {
        if self.session(id)?.orchestrator {
            return Err("The orchestrator cannot be deleted.".into());
        }
        let (gone, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.data.sessions)
            .into_iter()
            .partition(|s| s.id == id || s.parent_session_id.as_deref() == Some(id));
        self.data.sessions = kept;
        for session in &gone {
            self.forget_transcript(&session.id);
        }
        self.dirty_data = true;
        Ok(gone)
    }
    fn create_child(
        &mut self,
        parent: &str,
        instance: &str,
        title: &str,
    ) -> Result<Session, String> {
        let project = self.session(parent)?.project_id.clone();
        self.create_session(&project, instance, Some(title), Some(parent))
    }
    /// Inserts or updates the parent's tool message for a delegation; returns the
    /// event to emit, or `None` if the parent is gone.
    fn mirror(&mut self, parent: &str, child: &str, tool: ToolCall) -> Option<Value> {
        self.session(parent).ok()?;
        let event = json!({"kind": "tool", "toolUseId": tool.tool_use_id, "name": tool.name,
            "input": tool.input, "state": tool.state, "output": tool.output,
            "childSessionId": child});
        let id = tool.tool_use_id.clone();
        let messages = self.transcript(parent);
        let found = messages
            .iter()
            .rposition(|m| m.tool.as_ref().is_some_and(|t| t.tool_use_id == id));
        if let Some(i) = found {
            messages[i].tool = Some(tool);
            self.touch(parent);
        } else {
            let mut message = new_message(&id, Role::Tool, "", Some(tool));
            message.child_session_id = Some(child.into());
            self.push(parent, message);
        }
        Some(event)
    }
    /// The assistant text of the latest turn (everything after the last user message).
    fn last_turn_text(&mut self, sid: &str) -> String {
        let messages = self.transcript(sid);
        let start = messages
            .iter()
            .rposition(|m| m.role == Role::User)
            .map_or(0, |i| i + 1);
        let texts: Vec<&str> = (messages[start..].iter())
            .filter(|m| m.role == Role::Assistant)
            .map(|m| m.text.as_str())
            .collect();
        cap(
            &texts.join(
                "

",
            ),
            MAX_DELEGATE_RESULT,
        )
    }
    fn add_provider(&mut self, kind: &str, label: &str) -> Result<Provider, String> {
        if kind != "api" && adapters::driver(kind).is_none() {
            return Err(format!("Unknown provider kind '{}'.", cap(kind, 40)));
        }
        let label = clean(label, "Label")?;
        let id = Uuid::new_v4().to_string();
        let dir = self.dir().join("profiles").join(&id);
        fs::create_dir_all(&dir).map_err(|e| format!("Cannot create the profile folder: {e}"))?;
        let provider = Provider {
            id,
            kind: kind.into(),
            label,
            profile_dir: Some(dir.to_string_lossy().into_owned()),
            email: None,
            enabled: true,
            allow_sub_agent: kind != "api",
            created_at: now_ms(),
        };
        self.data.providers.push(provider.clone());
        self.ensure_orchestrators();
        self.dirty_data = true;
        Ok(provider)
    }
    fn remove_provider(&mut self, id: &str) -> Result<(), String> {
        let i = find(&self.data.providers, id, |p| &p.id, "provider")?;
        if self
            .data
            .sessions
            .iter()
            .any(|session| session.provider_instance_id == id && session.status == Status::Running)
        {
            return Err("Stop active chats with this provider before removing it.".into());
        }
        let provider = &self.data.providers[i];
        if provider.profile_dir.is_some() {
            Uuid::parse_str(id).map_err(|_| "Invalid provider ID.")?;
            let dir = self.dir().join("profiles").join(id);
            if provider.profile_dir.as_deref().map(Path::new) != Some(dir.as_path()) {
                return Err("This profile is outside the managed profiles folder.".into());
            }
            if let Err(error) = fs::remove_dir_all(dir) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    if matches!(error.raw_os_error(), Some(32 | 33)) {
                        return Err("Windows is still using this provider profile. Close the provider console or app, then retry removal.".into());
                    }
                    return Err(format!("Could not remove the provider profile: {error}"));
                }
            }
        } else {
            self.data.dismissed_defaults.insert(provider.kind.clone());
        }
        self.data.providers.remove(i);
        for project in &mut self.data.projects {
            project.settings.disconnect(id);
        }
        for session in &mut self.data.sessions {
            if session.provider_instance_id != id {
                continue;
            }
            self.access.remove(&session.id);
            self.data.read_only_sessions.remove(&session.id);
            if let Some(adapter) = self.adapter_ids.remove(&session.id) {
                if let Some(worker) = self.workers.get(&session.id) {
                    let _ = worker.send(Work::DropAdapter(adapter));
                }
            }
            session.provider_session_id = None;
            session.needs_handoff = true;
            session.effective_model = None;
            session.context = None;
            session.model = None;
            session.effort = None;
        }
        self.dirty_data = true;
        Ok(())
    }
    fn set_sub_agent(&mut self, id: &str, allow: bool) -> Result<(), String> {
        let i = find(&self.data.providers, id, |p| &p.id, "provider")?;
        self.data.providers[i].allow_sub_agent = allow;
        self.dirty_data = true;
        Ok(())
    }
    /// Applies one provider event; `None` for an unknown session or malformed event,
    /// otherwise whether it should be persisted right away.
    fn apply(&mut self, sid: &str, ev: &Value) -> Option<bool> {
        let i = self.data.sessions.iter().position(|s| s.id == sid)?;
        let kind = ev["kind"].as_str()?;
        if matches!(kind, "done" | "error") {
            self.open_attachments.remove(sid);
        }
        let session = &mut self.data.sessions[i];
        match kind {
            "status" => {
                session.status = match ev["status"].as_str()? {
                    "running" => Status::Running,
                    "idle" => Status::Idle,
                    "error" => Status::Error,
                    _ => return None,
                }
            }
            "session" => {
                let thread = ev["providerSessionId"].as_str()?;
                if session.provider_session_id.as_deref() != Some(thread) {
                    session.context = None;
                    session.effective_model = None;
                }
                session.provider_session_id = Some(thread.into());
                if let Some(model) = ev["model"].as_str() {
                    if session
                        .effective_model
                        .as_deref()
                        .is_some_and(|old| old != model)
                    {
                        session.context = None;
                    }
                    session.effective_model = Some(cap(model, 200));
                }
            }
            "done" => {
                session.status = Status::Idle;
                if session.provider_session_id.is_some() {
                    session.needs_handoff = false;
                }
            }
            "error" => session.status = Status::Error,
            "text" | "tool" => {}
            _ => return None,
        }
        session.updated_at = now_ms();
        self.dirty_data = true;
        match kind {
            "error" => {
                let reason = ev["message"].as_str().unwrap_or("The agent failed.");
                let text = format!("Error: {}", cap(reason, 2000));
                let mut message =
                    new_message(&Uuid::new_v4().to_string(), Role::Assistant, &text, None);
                message.error = true;
                message.retryable = ev["retryable"].as_bool().unwrap_or(false);
                self.push(sid, message);
            }
            "text" => {
                let (id, delta) = (ev["messageId"].as_str()?, ev["delta"].as_str()?);
                let messages = self.transcript(sid);
                let found = messages
                    .iter()
                    .rposition(|m| m.role == Role::Assistant && m.id == id);
                if let Some(i) = found {
                    messages[i].text.push_str(delta);
                    self.touch(sid);
                } else {
                    self.push(sid, new_message(id, Role::Assistant, delta, None));
                }
            }
            "tool" => {
                let id = ev["toolUseId"].as_str()?;
                let state = ev["state"].as_str()?;
                let output = ev["output"].as_str().map(|o| cap(o, MAX_TOOL_OUTPUT));
                let messages = self.transcript(sid);
                let found = messages
                    .iter()
                    .rposition(|m| m.tool.as_ref().is_some_and(|t| t.tool_use_id == id));
                match found.and_then(|i| messages[i].tool.as_mut()) {
                    Some(tool) => {
                        tool.state = state.into();
                        if output.is_some() {
                            tool.output = output;
                        }
                        self.touch(sid);
                    }
                    None => {
                        let tool = ToolCall {
                            tool_use_id: id.into(),
                            name: ev["name"].as_str().unwrap_or("tool").into(),
                            input: ev["input"].clone(),
                            state: state.into(),
                            output,
                        };
                        self.push(sid, new_message(id, Role::Tool, "", Some(tool)));
                    }
                }
            }
            _ => {}
        }
        Some(kind != "text" && kind != "tool")
    }
}

type Emitter = Box<dyn Fn(&str, Value) + Send + Sync>;
#[cfg(test)]
type TestOpen =
    Box<dyn Fn(adapter::Launch) -> Result<Box<dyn adapter::Adapter>, String> + Send + Sync>;

struct Inner {
    state: Mutex<State>,
    sign_in: Mutex<Option<sign_in::Attempt>>,
    cli_jobs: crate::install_jobs::InstallJobs,
    skill_jobs: Mutex<skill_suggest::Jobs>,
    checkpoint_io: Mutex<()>,
    deleg: Mutex<Delegations>,
    task_changed: Condvar,
    mcp: OnceLock<Option<mcp::McpServer>>,
    discovery: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    models_cache: Mutex<HashMap<String, (Instant, Vec<ModelInfo>)>>,
    status_cache: Mutex<HashMap<String, (Instant, ProviderStatus)>>,
    usage: Mutex<usage::Usage>,
    quota_checks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    commands: Mutex<HashMap<(String, String), Arc<AtomicBool>>>,
    flush_pending: AtomicBool,
    emitter: OnceLock<Emitter>,
    #[cfg(test)]
    test_driver: OnceLock<&'static adapter::Driver>,
    #[cfg(test)]
    test_open: OnceLock<TestOpen>,
}
#[derive(Clone)]
pub struct Agent(Arc<Inner>);

impl Agent {
    pub fn new(root: &Path) -> Self {
        let mut state = State::load(root);
        let _ = state.flush();
        let usage = usage::Usage::load(&state.dir());
        Agent(Arc::new(Inner {
            state: Mutex::new(state),
            sign_in: Mutex::default(),
            cli_jobs: Default::default(),
            skill_jobs: Mutex::default(),
            checkpoint_io: Mutex::new(()),
            deleg: Mutex::new(Delegations::default()),
            task_changed: Condvar::new(),
            mcp: OnceLock::new(),
            discovery: Mutex::default(),
            models_cache: Mutex::new(HashMap::new()),
            status_cache: Mutex::new(HashMap::new()),
            usage: Mutex::new(usage),
            quota_checks: Mutex::default(),
            commands: Mutex::default(),
            flush_pending: AtomicBool::new(false),
            emitter: OnceLock::new(),
            #[cfg(test)]
            test_driver: OnceLock::new(),
            #[cfg(test)]
            test_open: OnceLock::new(),
        }))
    }
    pub fn configure(&self, emitter: impl Fn(&str, Value) + Send + Sync + 'static) {
        let _ = self.0.emitter.set(Box::new(emitter));
        self.start_mcp();
        if !cfg!(test) {
            let agent = self.clone();
            std::thread::spawn(move || pricing::refresh_rate(&agent.0.usage));
        }
    }
    fn with<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        f(&mut lock(&self.0.state))
    }
    fn flush(&self) -> Result<(), String> {
        self.with(State::flush)
    }
    fn flush_soon(&self) {
        if !self.0.flush_pending.swap(true, Ordering::SeqCst) {
            let agent = Arc::downgrade(&self.0);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(1));
                if let Some(inner) = agent.upgrade() {
                    inner.flush_pending.store(false, Ordering::SeqCst);
                    let _ = Agent(inner).flush();
                }
            });
        }
    }
    fn emit(&self, sid: &str, event: Value) {
        if let Some(emit) = self.0.emitter.get() {
            emit("agent-event", json!({"sessionId": sid, "event": event}));
        }
    }
    fn emit_state(&self) {
        if let Some(emit) = self.0.emitter.get() {
            emit("agent-state", Value::Null);
        }
    }
    fn emit_usage(&self, provider: &str) {
        self.observe_limits(provider);
        let usage = lock(&self.0.usage).snapshot(provider, now_ms());
        if let (Some(emit), Ok(payload)) = (self.0.emitter.get(), serde_json::to_value(usage)) {
            emit("agent-usage", payload);
        }
    }

    pub fn view(&self) -> StateView {
        self.with(|s| s.view())
    }
    pub fn create_project(&self, path: &str, name: Option<&str>) -> Result<Project, String> {
        let project = self.with(|s| s.create_project(path, name))?;
        self.flush()?;
        Ok(project)
    }
    pub fn rename_project(&self, id: &str, name: &str) -> Result<(), String> {
        self.with(|s| s.rename_project(id, name))?;
        self.flush()
    }
    pub fn delete_project(&self, id: &str) -> Result<(), String> {
        let _io = lock(&self.0.checkpoint_io);
        let path = self.project_path(id)?;
        let gone = self.with(|s| s.delete_project(id))?;
        for session in &gone {
            checkpoints::delete_refs(&path, &session.id);
        }
        drop(_io);
        gone.iter().for_each(|s| self.drop_session(s));
        self.flush()
    }
    #[cfg(test)]
    pub fn create_session(
        &self,
        project_id: &str,
        provider_id: &str,
        title: Option<&str>,
    ) -> Result<Session, String> {
        self.create_with_access(project_id, provider_id, title, None)
    }
    fn create_with_access(
        &self,
        project_id: &str,
        provider_id: &str,
        title: Option<&str>,
        policy: Option<requests::Policy>,
    ) -> Result<Session, String> {
        let session = self.with(|s| {
            let policy = policy.or_else(|| {
                s.data
                    .policy_defaults
                    .get(&format!("{project_id}/{provider_id}"))
                    .copied()
            });
            if let Some(value) = policy {
                value.validate(&s.provider(provider_id)?.kind)?;
            }
            if project_id == STANDALONE_PROJECT_ID
                && !s.data.projects.iter().any(|p| p.id == project_id)
            {
                let folder = s.dir().join("chats");
                fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
                s.data.projects.push(Project {
                    id: project_id.into(),
                    name: "Chats".into(),
                    path: folder.to_string_lossy().into_owned(),
                    created_at: now_ms(),
                    settings: orchestrator::ProjectSettings::default(),
                });
                s.dirty_data = true;
            }
            let session = s.create_session(project_id, provider_id, title, None)?;
            if let Some(value) = policy {
                if value == requests::Policy::ReadOnly {
                    s.data
                        .read_only_sessions
                        .insert(session.id.clone(), provider_id.into());
                }
                s.access
                    .insert(session.id.clone(), (provider_id.into(), value));
            }
            Ok::<_, String>(session)
        })?;
        self.flush()?;
        Ok(session)
    }
    pub fn rename_session(&self, id: &str, title: &str) -> Result<(), String> {
        self.with(|s| s.rename_session(id, title))?;
        self.flush()
    }
    pub fn delete_session(&self, id: &str) -> Result<(), String> {
        let _io = lock(&self.0.checkpoint_io);
        let project_id = self.with(|s| s.session(id).map(|session| session.project_id.clone()))?;
        let path = self.project_path(&project_id)?;
        let gone = self.with(|s| s.delete_session(id))?;
        for session in &gone {
            checkpoints::delete_refs(&path, &session.id);
        }
        drop(_io);
        gone.iter().for_each(|s| self.drop_session(s));
        self.emit_state();
        self.flush()
    }
    fn attachment(&self, sid: &str, mid: &str, id: &str) -> Result<String, String> {
        let missing = "Attachment unavailable.";
        let (path, size) = self.with(|s| {
            s.session(sid)?;
            let dir = s.attachments_dir(sid);
            let file = s
                .transcript(sid)
                .iter()
                .find(|m| m.id == mid)
                .and_then(|m| m.attachments.as_ref())
                .and_then(|items| items.iter().find(|a| a.id.as_deref() == Some(id)))
                .ok_or(missing)?;
            let key = file
                .storage_key
                .as_deref()
                .filter(|key| {
                    key.get(..36)
                        .is_some_and(|prefix| Uuid::parse_str(prefix).is_ok())
                        && key
                            .get(36..)
                            .is_some_and(|tail| tail == format!("-{}", safe_name(&file.name)))
                })
                .ok_or(missing)?;
            if file.bytes > MAX_ATTACHMENT_BYTES {
                return Err(missing.to_string());
            }
            Ok::<_, String>((dir.join(key), file.bytes))
        })?;
        let meta = fs::symlink_metadata(&path).map_err(|_| missing)?;
        if !meta.is_file() || meta.len() > (MAX_ATTACHMENT_BYTES + 65536) as u64 {
            return Err(missing.into());
        }
        let data = storage::read(&path).map_err(|_| missing)?;
        if data.len() != size {
            return Err(missing.into());
        }
        Ok(STANDARD.encode(data))
    }
    pub fn get_session(&self, id: &str) -> Result<SessionView, String> {
        self.with(|s| {
            let session = s.session(id)?.clone();
            Ok(SessionView {
                orchestrator: session.orchestrator,
                session,
                messages: s.transcript(id).clone(),
            })
        })
    }
    pub fn add_provider(&self, kind: &str, label: &str) -> Result<Provider, String> {
        let provider = self.with(|s| s.add_provider(kind, label))?;
        self.flush()?;
        Ok(provider)
    }
    pub fn set_provider_sub_agent(&self, id: &str, allow: bool) -> Result<(), String> {
        self.with(|s| s.set_sub_agent(id, allow))?;
        self.flush()
    }
    pub(crate) fn check_update_idle(&self) -> Result<(), String> {
        if self.with(|state| {
            state
                .data
                .sessions
                .iter()
                .any(|session| session.status == Status::Running)
                || !state.updating_providers.is_empty()
        }) || lock(&self.0.sign_in)
            .as_ref()
            .is_some_and(sign_in::Attempt::is_pending)
        {
            return Err(
                "Finish active chats, provider updates, or sign-ins before restarting.".into(),
            );
        }
        Ok(())
    }

    pub fn remove_provider(&self, id: &str) -> Result<(), String> {
        let releases = self.with(|state| {
            let provider = state.provider(id)?;
            if state.updating_providers.contains(&provider.kind)
                || state.data.sessions.iter().any(|session| {
                    session.provider_instance_id == id && session.status == Status::Running
                })
            {
                return Err(
                    "Finish or stop active work with this provider, then retry removal.".to_owned(),
                );
            }
            if !state.removing_providers.insert(id.to_owned()) {
                return Err("This provider is already disconnecting.".to_owned());
            }
            let sessions = state
                .data
                .sessions
                .iter()
                .filter(|session| session.provider_instance_id == id)
                .map(|session| session.id.clone())
                .collect::<Vec<_>>();
            Ok(sessions
                .into_iter()
                .filter_map(|sid| {
                    let adapter = state.adapter_ids.remove(&sid)?;
                    let worker = state.workers.get(&sid)?;
                    let (tx, rx) = mpsc::sync_channel(1);
                    worker
                        .send(Work::ReleaseAdapter(adapter, tx))
                        .ok()
                        .map(|_| rx)
                })
                .collect::<Vec<_>>())
        })?;
        let deadline = Instant::now() + Duration::from_secs(3);
        let released = releases.into_iter().all(|rx| {
            !matches!(
                rx.recv_timeout(deadline.saturating_duration_since(Instant::now())),
                Err(mpsc::RecvTimeoutError::Timeout)
            )
        });
        self.with(|state| {
            state.removing_providers.remove(id);
            if !released {
                return Err(
                    "The provider is still closing. Wait a moment, then retry removal.".into(),
                );
            }
            state.remove_provider(id)
        })?;
        lock(&self.0.usage).forget(id);
        lock(&self.0.models_cache).remove(id);
        lock(&self.0.status_cache).remove(id);
        lock(&self.0.quota_checks).remove(id);
        self.flush()
    }
    fn project_path(&self, id: &str) -> Result<PathBuf, String> {
        self.with(|s| {
            let i = find(&s.data.projects, id, |p| &p.id, "project")?;
            Ok(PathBuf::from(&s.data.projects[i].path))
        })
    }
}

async fn run<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = crate::app_updates::operation()?;
        f()
    })
    .await
    .map_err(|e| format!("Agent operation failed: {e}"))?
}

#[tauri::command]
pub async fn agent_state(agent: tauri::State<'_, Agent>) -> Result<StateView, String> {
    let agent = agent.inner().clone();
    run(move || Ok(agent.view())).await
}
#[derive(Clone, Serialize, Deserialize)]
pub struct LocalReference {
    id: String,
    path: String,
    name: String,
    kind: String,
}

fn local_references(paths: &[String]) -> Result<Vec<LocalReference>, String> {
    turns::validate_local_paths(paths)?;
    paths
        .iter()
        .map(|path| {
            let p = std::path::Path::new(path);
            let info = std::fs::symlink_metadata(p)
                .map_err(|_| "A reference is missing or inaccessible.")?;
            // The same reference is revalidated at submission. Keep its identity
            // across the optimistic projection and the saved transcript.
            use sha2::{Digest, Sha256};
            Ok(LocalReference {
                id: format!("{:x}", Sha256::digest(path.as_bytes())),
                path: path.clone(),
                name: p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(path)
                    .into(),
                kind: if info.is_dir() { "folder" } else { "file" }.into(),
            })
        })
        .collect()
}

#[tauri::command]
pub async fn agent_references(
    app: tauri::AppHandle,
    paths: Option<Vec<String>>,
    folder: bool,
) -> Result<Vec<LocalReference>, String> {
    run(move || {
        use tauri_plugin_dialog::DialogExt;
        let paths = match paths {
            Some(paths) => paths,
            None => {
                let dialog = app.dialog().file();
                let picked = if folder {
                    dialog.blocking_pick_folder().map(|p| vec![p])
                } else {
                    dialog.blocking_pick_files()
                };
                picked
                    .unwrap_or_default()
                    .into_iter()
                    .map(|p| {
                        p.into_path()
                            .ok()
                            .and_then(|p| plain(p).to_str().map(str::to_owned))
                            .ok_or("Select a local drive path.")
                    })
                    .collect::<Result<Vec<_>, _>>()?
            }
        };
        local_references(&paths)
    })
    .await
}

#[tauri::command]
pub async fn agent_pick_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    run(move || {
        use tauri_plugin_dialog::DialogExt;
        let picked = app.dialog().file().blocking_pick_folder();
        Ok(picked
            .and_then(|p| p.into_path().ok())
            .map(|p| plain(p).to_string_lossy().into_owned()))
    })
    .await
}
#[tauri::command]
pub async fn agent_create_project(
    path: String,
    name: Option<String>,
    agent: tauri::State<'_, Agent>,
) -> Result<Project, String> {
    let agent = agent.inner().clone();
    run(move || agent.create_project(&path, name.as_deref())).await
}
#[tauri::command]
pub async fn agent_rename_project(
    id: String,
    name: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    run(move || agent.rename_project(&id, &name)).await
}
#[tauri::command]
pub async fn agent_delete_project(
    id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    run(move || agent.delete_project(&id)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn agent_create_session(
    project_id: String,
    provider_instance_id: String,
    title: Option<String>,
    policy: Option<requests::Policy>,
    agent: tauri::State<'_, Agent>,
) -> Result<Session, String> {
    let agent = agent.inner().clone();
    run(move || {
        agent.create_with_access(&project_id, &provider_instance_id, title.as_deref(), policy)
    })
    .await
}
#[tauri::command]
pub async fn agent_rename_session(
    id: String,
    title: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    run(move || agent.rename_session(&id, &title)).await
}
#[tauri::command]
pub async fn agent_delete_session(
    id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    run(move || agent.delete_session(&id)).await
}
#[tauri::command]
pub async fn agent_get_session(
    id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<SessionView, String> {
    let agent = agent.inner().clone();
    run(move || agent.get_session(&id)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn agent_attachment(
    session_id: String,
    message_id: String,
    id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<String, String> {
    let agent = agent.inner().clone();
    run(move || agent.attachment(&session_id, &message_id, &id)).await
}
#[tauri::command(rename_all = "camelCase")]
#[allow(clippy::too_many_arguments)] // Preserve the Tauri command arguments.
pub async fn agent_send(
    session_id: String,
    prompt: String,
    topic: Option<String>,
    model: Option<String>,
    effort: Option<Effort>,
    clear_effort: Option<bool>,
    mode: Option<Mode>,
    attachments: Option<Vec<AttachmentIn>>,
    local_paths: Option<Vec<String>>,

    provider_id: Option<String>,
    message_id: Option<String>,
    retry_message_id: Option<String>,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    let opts = SendOpts {
        topic,
        provider_id,
        model,
        effort,
        clear_effort: clear_effort.unwrap_or_default(),
        mode,
        attachments: attachments.unwrap_or_default(),
        local_paths: local_paths.unwrap_or_default(),

        message_id,
        retry_message_id,
    };
    run(move || agent.send(&session_id, &prompt, opts)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn agent_compact(
    session_id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    run(move || agent.compact(&session_id)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn agent_interrupt(
    session_id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    run(move || agent.interrupt(&session_id)).await
}
#[tauri::command]
pub async fn agent_rename_provider(
    id: String,
    label: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    run(move || {
        agent.with(|s| {
            let i = find(&s.data.providers, &id, |p| &p.id, "provider")?;
            s.data.providers[i].label = clean(&label, "Label")?;
            s.dirty_data = true;
            Ok::<_, String>(())
        })?;
        agent.flush()
    })
    .await
}

#[tauri::command]
pub async fn agent_add_provider(
    kind: String,
    label: String,
    agent: tauri::State<'_, Agent>,
) -> Result<Provider, String> {
    let agent = agent.inner().clone();
    if kind == "api" {
        return Err("API credentials required".into());
    }
    run(move || {
        let added = agent.add_provider(&kind, &label)?;
        agent
            .view()
            .providers
            .into_iter()
            .find(|p| p.id == added.id)
            .ok_or_else(|| "Provider unavailable.".into())
    })
    .await
}
#[tauri::command]
pub async fn agent_set_provider_sub_agent(
    id: String,
    allow: bool,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    run(move || agent.set_provider_sub_agent(&id, allow)).await
}
#[tauri::command]
pub async fn agent_remove_provider(
    id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    run(move || agent.remove_provider(&id)).await
}
#[tauri::command]
pub async fn agent_provider_status(
    id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<ProviderStatus, String> {
    let agent = agent.inner().clone();
    run(move || agent.provider_status(&id)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn agent_models(
    provider_instance_id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<ModelList, String> {
    let agent = agent.inner().clone();
    run(move || agent.models_within(&provider_instance_id, MODELS_TIMEOUT)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn agent_usage(
    provider_id: Option<String>,
    force: Option<bool>,
    cached_only: Option<bool>,
    agent: tauri::State<'_, Agent>,
) -> Result<Vec<ProviderUsage>, String> {
    let agent = agent.inner().clone();
    run(move || {
        if cached_only.unwrap_or(false) {
            let ids = agent.with(|s| {
                s.data
                    .providers
                    .iter()
                    .filter(|p| p.enabled && p.kind != "api")
                    .map(|p| p.id.clone())
                    .collect::<Vec<_>>()
            });
            let usage = lock(&agent.0.usage);
            return Ok(ids
                .iter()
                .filter(|id| usage.has_limits(id))
                .map(|id| usage.snapshot(id, now_ms()))
                .collect());
        }
        if force.unwrap_or(false) {
            agent.usage_inner(provider_id.as_deref(), true)
        } else {
            agent.usage(provider_id.as_deref())
        }
    })
    .await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn agent_meter(
    session_id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<usage::Meter, String> {
    let agent = agent.inner().clone();
    run(move || {
        agent.with(|state| {
            let session = state.session(&session_id)?;
            let sessions = state
                .data
                .sessions
                .iter()
                .filter(|item| item.project_id == session.project_id);
            Ok(lock(&agent.0.usage).meter(&session_id, sessions.map(|item| item.id.as_str())))
        })
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn agent_git_status(
    project_id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<git::GitStatus, String> {
    let agent = agent.inner().clone();
    run(move || Ok(git::status(&agent.project_path(&project_id)?))).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn agent_git_diff(
    project_id: String,
    path: Option<String>,
    agent: tauri::State<'_, Agent>,
) -> Result<git::GitDiff, String> {
    let agent = agent.inner().clone();
    run(move || {
        Ok(git::diff(
            &agent.project_path(&project_id)?,
            path.as_deref(),
        ))
    })
    .await
}
#[tauri::command]
pub async fn agent_provider_login(
    id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    run(move || agent.provider_login(&id)).await
}

#[tauri::command]
pub async fn agent_provider_kinds(
    agent: tauri::State<'_, Agent>,
) -> Result<Vec<providers::ProviderKindInfo>, String> {
    let agent = agent.inner().clone();
    run(move || Ok(agent.provider_kinds())).await
}

#[cfg(test)]
mod tests;
