//! Additive client connections. The renderer never supplies a filesystem destination.
use crate::{client_config, client_registry, io};
use client_config::{ConfigFormat, MergeOutput};
use client_registry::TargetSpec;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const MAX_CONFIG_BYTES: u64 = 4 * 1024 * 1024;
const MAX_HISTORY_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientScan {
    clients: Vec<AiClient>,
    installed_count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiClient {
    id: String,
    name: String,
    description: String,
    surfaces: Vec<String>,
    detected: bool,
    evidence: Vec<String>,
    config_path: String,
    format: String,
    docs_url: String,
    restart_hint: String,
    added: Vec<String>,
    connected: Vec<String>,
    excluded: Vec<String>,
    conflicts: Vec<String>,
    problem: Option<String>,
    can_connect: bool,
    auto_sync_enabled: bool,
    undo_available: bool,
    undo_problem: Option<String>,
    last_connected_at: Option<u64>,
    disconnect_available: bool,
    disconnect_problem: Option<String>,
    runtime: crate::client_runtime::ClientRuntime,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionResult {
    pub client_id: String,
    pub added: Vec<String>,
    pub unchanged: Vec<String>,
    pub conflicts: Vec<String>,
    pub backup_path: Option<String>,
    pub operation_id: Option<String>,
    pub message: String,
    pub runtime: crate::client_runtime::ClientRuntime,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoResult {
    client_id: String,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisconnectResult {
    client_id: String,
    removed: Vec<String>,
    retained: Vec<String>,
    message: String,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DisconnectState {
    schema: u32,
    client_id: String,
    config_path: PathBuf,
    retired_operations: BTreeSet<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PendingDisconnect {
    schema: u32,
    client_id: String,
    config_path: PathBuf,
    before_hash: Option<String>,
    after_hash: Option<String>,
    retired_operations: BTreeSet<String>,
}

struct OwnershipHistory {
    records: Vec<ConnectionRecord>,
    snapshots: BTreeMap<String, Vec<u8>>,
    retired: BTreeSet<String>,
    stored_bytes: u64,
}

/// Outcomes contain safe presentation text, never configuration contents or paths.
pub struct AutoSyncOutcome {
    pub client_name: String,
    pub restart_hint: String,
    pub result: Result<ConnectionResult, String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConnectionRecord {
    schema: u32,
    operation_id: String,
    client_id: String,
    config_path: PathBuf,
    before_hash: Option<String>,
    after_hash: String,
    backup_file: Option<String>,
    added: Vec<String>,
    created_at: u64,
    undone: bool,
}

/// Explicit consent before any server exists. It is not an ownership receipt:
/// no entry or configuration file is created merely by enrolling a client.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EnrollmentRecord {
    schema: u32,
    client_id: String,
    config_path: PathBuf,
    config_existed: bool,
    after_operation_id: Option<String>,
    created_at: u64,
}

/// Selection is separate from ownership: opting out never grants permission to
/// remove an entry, and opting in never adopts a preexisting user's entry.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoutingState {
    schema: u32,
    client_id: String,
    config_path: PathBuf,
    excluded: BTreeSet<String>,
    retired_entries: BTreeMap<String, BTreeSet<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending: Option<PendingRouting>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PendingRouting {
    before_hash: Option<String>,
    after_hash: Option<String>,
    excluded: BTreeSet<String>,
    retired_entries: BTreeMap<String, BTreeSet<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraph {
    clients: Vec<WorkspaceClient>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceClient {
    id: String,
    name: String,
    running: bool,
    state_unknown: bool,
    restart_required: bool,
    refresh_required: bool,
    refresh: crate::client_refresh::RefreshPolicy,
    refresh_message: String,
    problem: Option<String>,
    edges: Vec<WorkspaceEdge>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceEdge {
    mcp_id: String,
    enabled: bool,
    connected: bool,
    removable: bool,
    conflict: bool,
    problem: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConnectionResult {
    client_id: String,
    mcp_id: String,
    enabled: bool,
    changed: bool,
    message: String,
    runtime: crate::client_runtime::ClientRuntime,
}

struct Snapshot {
    bytes: Option<Vec<u8>>,
    permissions: Option<fs::Permissions>,
}
impl Snapshot {
    fn hash(&self) -> Option<String> {
        self.bytes.as_deref().map(io::sha256)
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub(crate) fn validate_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute()
        || path.file_name().is_none()
        || path.components().any(|p| matches!(p, Component::ParentDir))
    {
        return Err("The client configuration must have an absolute, normalized path.".into());
    }
    // Check every existing ancestor, including Windows junctions. We never follow
    // redirected configuration paths implicitly, even if a client follows them.
    for ancestor in path.ancestors() {
        match fs::symlink_metadata(ancestor) {
            Ok(meta) => {
                let mut redirected = meta.file_type().is_symlink();
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    redirected |= meta.file_attributes() & 0x400 != 0;
                }
                if redirected {
                    return Err("This configuration path uses a symlink or junction. Use manual setup so its destination stays explicit.".into());
                }
                if ancestor != path && !meta.is_dir() {
                    return Err("A client configuration parent is not a directory.".into());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(format!("Cannot inspect the client configuration path: {e}")),
        }
    }
    Ok(())
}

fn reject_hard_links(file: &File) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) } == 0 {
            return Err("Cannot verify the configuration file identity.".into());
        }
        if info.nNumberOfLinks != 1 {
            return Err("Hard-linked configuration files require manual setup.".into());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if file.metadata().map_err(|e| e.to_string())?.nlink() != 1 {
            return Err("Hard-linked configuration files require manual setup.".into());
        }
    }
    Ok(())
}

fn snapshot(path: &Path) -> Result<Snapshot, String> {
    validate_path(path)?;
    let file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Snapshot {
                bytes: None,
                permissions: None,
            });
        }
        Err(e) => return Err(format!("Cannot read this client configuration: {e}")),
    };
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("The client configuration path is not a regular file.".into());
    }
    if meta.permissions().readonly() {
        return Err("This client configuration is read-only. It has not been changed.".into());
    }
    if meta.len() > MAX_CONFIG_BYTES {
        return Err("This client configuration exceeds the 4 MiB safety limit.".into());
    }
    reject_hard_links(&file)?;
    let mut bytes = Vec::new();
    file.take(MAX_CONFIG_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_CONFIG_BYTES {
        return Err("The client configuration grew beyond the safety limit.".into());
    }
    Ok(Snapshot {
        bytes: Some(bytes),
        permissions: Some(meta.permissions()),
    })
}

fn source_bytes<'a>(snapshot: &'a Snapshot, format: &ConfigFormat) -> &'a [u8] {
    snapshot.bytes.as_deref().unwrap_or(match format {
        ConfigFormat::Toml => b"",
        _ => b"{}\n",
    })
}

fn prepared_servers(target: &TargetSpec, servers: &Map<String, Value>) -> Map<String, Value> {
    let mut servers = servers.clone();
    if target.id == "copilot" {
        for server in servers.values_mut() {
            server["type"] = Value::String("stdio".into());
            server["tools"] = serde_json::json!(["*"]);
        }
    }
    servers
}

fn merge(
    target: &TargetSpec,
    snapshot: &Snapshot,
    servers: &Map<String, Value>,
) -> Result<MergeOutput, String> {
    client_config::merge_config(
        source_bytes(snapshot, &target.format),
        &target.format,
        &prepared_servers(target, servers),
    )
}

fn connection_dir(root: &Path, client_id: &str) -> PathBuf {
    root.join("client-connections").join(client_id)
}

fn latest_record(root: &Path, target: &TargetSpec) -> Result<Option<ConnectionRecord>, String> {
    let path = connection_dir(root, &target.id).join("latest.json");
    if !path.exists() {
        return Ok(None);
    }
    let bytes =
        bounded_read(&path, 128 * 1024).map_err(|_| "Cannot read the last connection receipt.")?;
    let record: ConnectionRecord =
        serde_json::from_slice(&bytes).map_err(|_| "The connection receipt is damaged.")?;
    if record.schema != 1
        || record.client_id != target.id
        || record.config_path != target.config_path
    {
        return Err("The client configuration destination changed since its last connection. The previous backup has been kept.".into());
    }
    if let Some(name) = &record.backup_file {
        if name.contains(['/', '\\', ':']) || !name.ends_with(".backup") {
            return Err("The connection backup reference is invalid.".into());
        }
    }
    Ok(Some(record))
}

fn enrollment_record(root: &Path, target: &TargetSpec) -> Result<Option<EnrollmentRecord>, String> {
    let path = connection_dir(root, &target.id).join("enrollment.json");
    validate_path(&path)?;
    if !path.exists() {
        return Ok(None);
    }
    let record: EnrollmentRecord = serde_json::from_slice(&bounded_read(&path, 128 * 1024)?)
        .map_err(|_| {
            "The saved automatic connection consent is damaged. No client settings were changed."
        })?;
    if record.schema != 1
        || record.client_id != target.id
        || record.config_path != target.config_path
        || record
            .after_operation_id
            .as_ref()
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_err())
    {
        return Err("The automatic connection destination changed or its consent could not be verified. No client settings were changed.".into());
    }
    Ok(Some(record))
}

fn routing_name(name: &str) -> bool {
    name.strip_prefix("xim3k-").is_some_and(|id| {
        !id.is_empty()
            && id.len() <= 80
            && id
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    })
}

fn valid_routing_values(
    excluded: &BTreeSet<String>,
    retired: &BTreeMap<String, BTreeSet<String>>,
) -> bool {
    excluded.len() <= 256
        && retired.len() <= 256
        && excluded.iter().all(|name| routing_name(name))
        && retired.iter().all(|(name, ids)| {
            routing_name(name)
                && ids.len() <= 512
                && ids.iter().all(|id| uuid::Uuid::parse_str(id).is_ok())
        })
}

fn routing_state(
    root: &Path,
    target: &TargetSpec,
    current: &Snapshot,
) -> Result<Option<RoutingState>, String> {
    let path = connection_dir(root, &target.id).join("routing.json");
    validate_path(&path)?;
    if !path.exists() {
        return Ok(None);
    }
    let mut state: RoutingState = serde_json::from_slice(&bounded_read(&path, 512 * 1024)?)
        .map_err(|_| {
            "The workspace connection selection is damaged. No client settings were changed."
        })?;
    if state.schema != 1
        || state.client_id != target.id
        || state.config_path != target.config_path
        || !valid_routing_values(&state.excluded, &state.retired_entries)
    {
        return Err("The workspace connection destination or selection could not be verified. No client settings were changed.".into());
    }
    if let Some(pending) = state.pending.take() {
        if pending
            .before_hash
            .as_ref()
            .is_some_and(|hash| !valid_hash(hash))
            || pending
                .after_hash
                .as_ref()
                .is_some_and(|hash| !valid_hash(hash))
            || !valid_routing_values(&pending.excluded, &pending.retired_entries)
        {
            return Err("The pending workspace connection receipt is damaged. No client settings were changed.".into());
        }
        let actual = current.hash();
        if actual == pending.after_hash {
            state.excluded = pending.excluded;
            state.retired_entries = pending.retired_entries;
        } else if actual != pending.before_hash {
            return Err("A workspace connection change was interrupted and client settings changed afterwards. Its backup was kept; review the connection before continuing.".into());
        }
        // Resolve before any later config operation can change its hash. Only
        // hub metadata is compacted here; the client's file is never rewritten.
        save_routing(root, target, &state)?;
    }
    Ok(Some(state))
}

fn empty_routing(target: &TargetSpec) -> RoutingState {
    RoutingState {
        schema: 1,
        client_id: target.id.clone(),
        config_path: target.config_path.clone(),
        excluded: BTreeSet::new(),
        retired_entries: BTreeMap::new(),
        pending: None,
    }
}

fn save_routing(root: &Path, target: &TargetSpec, state: &RoutingState) -> Result<(), String> {
    let path = connection_dir(root, &target.id).join("routing.json");
    validate_path(&path)?;
    let bytes = serde_json::to_vec_pretty(state)
        .map_err(|_| "Cannot encode workspace connection selection.")?;
    if bytes.len() > 512 * 1024 || !valid_routing_values(&state.excluded, &state.retired_entries) {
        return Err("Workspace connection history reached its safety limit. No client settings were changed.".into());
    }
    io::atomic_write(&path, &bytes)
}

fn entry_retired(routing: Option<&RoutingState>, name: &str, operation: &str) -> bool {
    routing
        .and_then(|state| state.retired_entries.get(name))
        .is_some_and(|ids| ids.contains(operation))
}

fn awaiting_first_addition(
    enrollment: &EnrollmentRecord,
    latest: Option<&ConnectionRecord>,
) -> bool {
    // A new successful addition consumes this initial consent without another
    // write. Later installs use that addition's normal launcher anchors.
    enrollment.after_operation_id.as_deref() == latest.map(|record| record.operation_id.as_str())
}

fn auto_sync_enabled(root: &Path, target: &TargetSpec) -> Result<bool, String> {
    if connection_dir(root, &target.id)
        .join("auto-additions-paused")
        .exists()
    {
        return Ok(false);
    }
    let latest = latest_record(root, target)?;
    let enrollment = enrollment_record(root, target)?;
    if enrollment
        .as_ref()
        .is_some_and(|consent| awaiting_first_addition(consent, latest.as_ref()))
    {
        // A removed latest pointer must not make previously consumed initial
        // consent appear unused again. Validate the bounded ownership ledger.
        ownership_history(root, target, None)?;
        return Ok(true);
    }
    Ok(latest.is_some_and(|record| !record.undone))
}

fn undo_status(
    root: &Path,
    target: &TargetSpec,
    current: Option<&Snapshot>,
) -> (bool, Option<String>, Option<u64>) {
    match latest_record(root, target) {
        Ok(Some(record)) if !record.undone => {
            let same = current.and_then(Snapshot::hash).as_deref() == Some(&record.after_hash);
            (
                same,
                if same {
                    None
                } else {
                    Some("Configuration changed after connection. Undo is blocked to preserve those edits.".into())
                },
                Some(record.created_at),
            )
        }
        Ok(_) => (false, None, None),
        Err(error) => (false, Some(error), None),
    }
}

fn valid_hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn retire_undone_operation(
    root: &Path,
    target: &TargetSpec,
    operation_id: &str,
) -> Result<(), String> {
    let path = connection_dir(root, &target.id).join("disconnect-state.json");
    let mut state = if path.exists() {
        let state: DisconnectState = serde_json::from_slice(&bounded_read(&path, 128 * 1024)?)
            .map_err(|_| "The saved disconnection receipt is damaged.")?;
        if state.schema != 1
            || state.client_id != target.id
            || state.config_path != target.config_path
            || state
                .retired_operations
                .iter()
                .any(|id| uuid::Uuid::parse_str(id).is_err())
        {
            return Err(
                "The saved disconnection destination changed; no ownership was adopted.".into(),
            );
        }
        state
    } else {
        DisconnectState {
            schema: 1,
            client_id: target.id.clone(),
            config_path: target.config_path.clone(),
            retired_operations: BTreeSet::new(),
        }
    };
    state.retired_operations.insert(operation_id.to_owned());
    io::atomic_json(&path, &state)
}

fn validate_record(record: &ConnectionRecord, target: &TargetSpec) -> Result<(), String> {
    if record.schema != 1
        || record.client_id != target.id
        || record.config_path != target.config_path
        || uuid::Uuid::parse_str(&record.operation_id).is_err()
        || !valid_hash(&record.after_hash)
        || record
            .before_hash
            .as_ref()
            .is_some_and(|hash| !valid_hash(hash))
        || record.added.is_empty()
        || record.added.len() > 8
        || record
            .added
            .iter()
            .any(|name| !name.starts_with("xim3k-") || name.len() > 100)
        || record.added.iter().collect::<BTreeSet<_>>().len() != record.added.len()
        || record
            .backup_file
            .as_ref()
            .is_some_and(|name| name != &format!("{}.backup", record.operation_id))
        || record.before_hash.is_some() != record.backup_file.is_some()
    {
        return Err("Saved connection ownership could not be verified. No configuration entries were removed.".into());
    }
    Ok(())
}

fn ownership_history(
    root: &Path,
    target: &TargetSpec,
    current: Option<&Snapshot>,
) -> Result<OwnershipHistory, String> {
    let dir = connection_dir(root, &target.id);
    let latest = latest_record(root, target)?;
    let mut history = OwnershipHistory {
        records: Vec::new(),
        snapshots: BTreeMap::new(),
        retired: BTreeSet::new(),
        stored_bytes: 0,
    };
    if !dir.exists() {
        return Ok(history);
    }
    validate_path(&dir.join("latest.json"))?;
    let state_path = dir.join("disconnect-state.json");
    if state_path.exists() {
        let state: DisconnectState =
            serde_json::from_slice(&bounded_read(&state_path, 128 * 1024)?)
                .map_err(|_| "The disconnection receipt is damaged. No settings were changed.")?;
        if state.schema != 1
            || state.client_id != target.id
            || state.config_path != target.config_path
            || state
                .retired_operations
                .iter()
                .any(|id| uuid::Uuid::parse_str(id).is_err())
        {
            return Err(
                "The disconnection destination could not be verified. No settings were changed."
                    .into(),
            );
        }
        history.retired = state.retired_operations;
    }
    let pending_path = dir.join("disconnect-pending.json");
    if pending_path.exists() {
        let pending: PendingDisconnect =
            serde_json::from_slice(&bounded_read(&pending_path, 128 * 1024)?).map_err(|_| {
                "The pending disconnection receipt is damaged. No settings were changed."
            })?;
        if pending.schema != 1
            || pending.client_id != target.id
            || pending.config_path != target.config_path
            || pending
                .before_hash
                .as_ref()
                .is_some_and(|hash| !valid_hash(hash))
            || pending
                .after_hash
                .as_ref()
                .is_some_and(|hash| !valid_hash(hash))
            || pending
                .retired_operations
                .iter()
                .any(|id| uuid::Uuid::parse_str(id).is_err())
        {
            return Err("The pending disconnection destination could not be verified. No settings were changed.".into());
        }
        let hash = current.and_then(Snapshot::hash);
        if hash == pending.after_hash {
            history.retired.extend(pending.retired_operations);
        } else if hash != pending.before_hash {
            return Err("A previous disconnection was interrupted and the configuration has since changed. Its encrypted backup was retained; review it before disconnecting again.".into());
        }
    }
    let mut total = 0_u64;
    for entry in fs::read_dir(&dir).map_err(|_| "Cannot inspect saved connection ownership.")? {
        let path = entry
            .map_err(|_| "Cannot inspect a connection receipt.")?
            .path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if !name.ends_with(".json")
            || matches!(
                name,
                "latest.json"
                    | "disconnect-state.json"
                    | "disconnect-pending.json"
                    | "enrollment.json"
                    | "restart.json"
                    | "routing.json"
            )
        {
            continue;
        }
        let id = name.strip_suffix(".json").unwrap();
        if uuid::Uuid::parse_str(id).is_err() || history.records.len() >= 512 {
            return Err("Connection history contains an unknown receipt or exceeds its safety limit. No settings were changed.".into());
        }
        let record: ConnectionRecord = serde_json::from_slice(&bounded_read(&path, 128 * 1024)?)
            .map_err(|_| "A historical connection receipt is damaged. No settings were changed.")?;
        validate_record(&record, target)?;
        if record.operation_id != id {
            return Err("A connection receipt identity changed. No settings were changed.".into());
        }
        if let Some(name) = &record.backup_file {
            let bytes = decode_backup(&bounded_read(
                &dir.join(name),
                MAX_CONFIG_BYTES + 128 * 1024,
            )?)?;
            let hash = io::sha256(&bytes);
            if Some(&hash) != record.before_hash.as_ref() {
                return Err("A connection backup did not verify. No settings were changed.".into());
            }
            total += bytes.len() as u64;
            history.snapshots.insert(hash, bytes);
        }
        let proof_path = dir.join(format!("{}.after", record.operation_id));
        if proof_path.exists() {
            let bytes = decode_backup(&bounded_read(&proof_path, MAX_CONFIG_BYTES + 128 * 1024)?)?;
            if io::sha256(&bytes) != record.after_hash {
                return Err(
                    "A committed ownership snapshot did not verify. No settings were changed."
                        .into(),
                );
            }
            total += bytes.len() as u64;
            history.snapshots.insert(record.after_hash.clone(), bytes);
        }
        if total > MAX_HISTORY_BYTES {
            return Err(
                "Connection recovery history exceeds its safety limit. No settings were changed."
                    .into(),
            );
        }
        history.records.push(record);
    }
    if let Some(latest) = latest {
        validate_record(&latest, target)?;
        let historical = history.records.iter().find(|record| record.operation_id == latest.operation_id)
            .ok_or("The latest connection has no immutable ownership receipt. No settings were changed.")?;
        if historical.after_hash != latest.after_hash
            || historical.before_hash != latest.before_hash
            || historical.added != latest.added
        {
            return Err(
                "The latest and historical ownership receipts disagree. No settings were changed."
                    .into(),
            );
        }
        // Undo retires exactly its own last addition, not older connections.
        if latest.undone {
            history.retired.insert(latest.operation_id);
        }
    } else if !history.records.is_empty() {
        return Err(
            "Connection history has no active receipt pointer. No settings were changed.".into(),
        );
    }
    if let Some(bytes) = current.and_then(|snapshot| snapshot.bytes.as_ref()) {
        history.snapshots.insert(io::sha256(bytes), bytes.clone());
    }
    history.stored_bytes = total;
    Ok(history)
}

fn ensure_history_capacity(
    history: &OwnershipHistory,
    before: usize,
    after: usize,
) -> Result<(), String> {
    let projected = history
        .stored_bytes
        .saturating_add(before as u64)
        .saturating_add(after as u64);
    if history.records.len() >= 512 || projected > MAX_HISTORY_BYTES {
        return Err("Connection history reached its safety limit. No client settings were changed; preserve the hub's connection backups before reviewing this client.".into());
    }
    Ok(())
}

fn prove_record_entries(
    target: &TargetSpec,
    record: &ConnectionRecord,
    history: &OwnershipHistory,
    current: &Map<String, Value>,
    known: &Map<String, Value>,
) -> Result<Option<Map<String, Value>>, String> {
    let before = match &record.before_hash {
        Some(hash) => history
            .snapshots
            .get(hash)
            .cloned()
            .ok_or("A saved ownership backup is missing.")?,
        None => source_bytes(
            &Snapshot {
                bytes: None,
                permissions: None,
            },
            &target.format,
        )
        .to_vec(),
    };
    let before_entries = client_config::server_entries(&before, &target.format)?;
    if record
        .added
        .iter()
        .any(|name| before_entries.contains_key(name))
    {
        return Err(
            "A historical receipt claims an entry that already existed. No settings were changed."
                .into(),
        );
    }
    if let Some(after) = history.snapshots.get(&record.after_hash) {
        let entries = client_config::server_entries(after, &target.format)?;
        return record
            .added
            .iter()
            .map(|name| {
                entries
                    .get(name)
                    .cloned()
                    .map(|value| (name.clone(), value))
            })
            .collect::<Option<Map<_, _>>>()
            .map(Some)
            .ok_or_else(|| {
                "A historical ownership snapshot is missing its recorded MCP entry.".into()
            });
    }
    // Legacy receipts predate encrypted post-commit snapshots. Reconstruct the
    // exact historical bytes, never infer ownership from a prefix or executable.
    // At most eight recorded additions and two candidates each => 256 attempts.
    let candidates: Option<Vec<_>> = record
        .added
        .iter()
        .map(|name| {
            let mut values = Vec::new();
            for value in [current.get(name), known.get(name)].into_iter().flatten() {
                if !values.contains(value) {
                    values.push(value.clone());
                }
            }
            if values.is_empty() {
                None
            } else {
                Some((name.clone(), values))
            }
        })
        .collect();
    let Some(candidates) = candidates else {
        return Ok(None);
    };
    for choice in 0..(1_usize << candidates.len()) {
        let entries: Map<_, _> = candidates
            .iter()
            .enumerate()
            .map(|(index, (name, values))| {
                (
                    name.clone(),
                    values[(choice >> index & 1).min(values.len() - 1)].clone(),
                )
            })
            .collect();
        // These values are already in the destination's exact shape (VS Code
        // type and Copilot tools included); merge_config applies the same shape.
        let output = client_config::merge_config(&before, &target.format, &entries)?;
        if io::sha256(&output.bytes) == record.after_hash {
            let exact = client_config::server_entries(&output.bytes, &target.format)?;
            return Ok(Some(
                record
                    .added
                    .iter()
                    .filter_map(|name| exact.get(name).cloned().map(|value| (name.clone(), value)))
                    .collect(),
            ));
        }
    }
    Ok(None)
}

fn owned_entries(
    target: &TargetSpec,
    history: &OwnershipHistory,
    current: &Map<String, Value>,
    known: &Map<String, Value>,
    routing: Option<&RoutingState>,
) -> Result<(Map<String, Value>, BTreeSet<String>), String> {
    let mut owned = Map::new();
    let mut unverified = BTreeSet::new();
    for record in history
        .records
        .iter()
        .filter(|record| !history.retired.contains(&record.operation_id))
    {
        match prove_record_entries(target, record, history, current, known)? {
            Some(entries) => {
                for (name, value) in entries {
                    if entry_retired(routing, &name, &record.operation_id) {
                        continue;
                    }
                    if owned.get(&name).is_some_and(|previous| previous != &value) {
                        unverified.insert(name.clone());
                    }
                    owned.insert(name, value);
                }
            }
            None => {
                unverified.extend(
                    record
                        .added
                        .iter()
                        .filter(|name| {
                            current.contains_key(*name)
                                && !entry_retired(routing, name, &record.operation_id)
                        })
                        .cloned(),
                );
            }
        }
    }
    for name in &unverified {
        owned.remove(name);
    }
    Ok((owned, unverified))
}

pub fn workspace_graph(
    root: &Path,
    servers: &Map<String, Value>,
    known_launchers: &Map<String, Value>,
) -> Result<WorkspaceGraph, String> {
    let _lock = io::locked_file_wait(
        &root.join("client-connections/operation.lock"),
        true,
        Duration::from_secs(15),
    )?;
    let targets = client_registry::discover_targets()?;
    workspace_graph_targets(root, &targets, servers, known_launchers)
}

fn workspace_graph_targets(
    root: &Path,
    targets: &[TargetSpec],
    servers: &Map<String, Value>,
    known_launchers: &Map<String, Value>,
) -> Result<WorkspaceGraph, String> {
    let runtime_snapshot = crate::client_runtime::capture();
    let mut clients = Vec::new();
    for target in targets {
        // Detection is not consent. A manually configured equal launcher is not
        // sufficient either: Connect/enrollment must have succeeded in this hub.
        let enrollment = auto_sync_enabled(root, target);
        if matches!(enrollment, Ok(false)) {
            continue;
        }
        if enrollment.is_err() && !connection_dir(root, &target.id).exists() {
            continue;
        }
        let runtime = crate::client_runtime::view(root, &target.id, &runtime_snapshot);
        let prepared = prepared_servers(target, servers);
        let details = (|| {
            enrollment?;
            if let Some(reason) = &target.unsupported {
                return Err(reason.clone());
            }
            let original = snapshot(&target.config_path)?;
            let routing = routing_state(root, target, &original)?;
            let current = client_config::server_entries(
                source_bytes(&original, &target.format),
                &target.format,
            )?;
            let history = ownership_history(root, target, Some(&original))?;
            let (owned, _) = owned_entries(
                target,
                &history,
                &current,
                &prepared_servers(target, known_launchers),
                routing.as_ref(),
            )?;
            Ok::<_, String>(prepared.iter().map(|(name, expected)| {
                let actual = current.get(name);
                let removable = actual.is_some() && actual == owned.get(name);
                let connected = actual == Some(expected) || removable;
                let conflict = actual.is_some() && !connected;
                let problem = if conflict {
                    Some("This entry was changed outside the hub. It is protected and must be reviewed in the AI client configuration.".into())
                } else if actual.is_some() && !removable {
                    Some("This entry already existed outside the hub. It is connected but protected from removal.".into())
                } else {
                    None
                };
                WorkspaceEdge {
                    mcp_id: name.trim_start_matches("xim3k-").into(),
                    enabled: !routing.as_ref().is_some_and(|state| state.excluded.contains(name)),
                    connected,
                    removable,
                    conflict,
                    problem,
                }
            }).collect::<Vec<_>>())
        })();
        let (edges, problem) = match details {
            Ok(edges) => (edges, None),
            Err(problem) => (Vec::new(), Some(problem)),
        };
        clients.push(WorkspaceClient {
            id: target.id.clone(),
            name: target.name.clone(),
            running: runtime.running,
            state_unknown: runtime.state_unknown,
            restart_required: runtime.restart_required,
            refresh_required: runtime.refresh_required,
            refresh: runtime.refresh,
            refresh_message: runtime.message,
            problem,
            edges,
        });
    }
    clients.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(WorkspaceGraph { clients })
}

pub fn set_workspace_connection(
    root: &Path,
    client_id: &str,
    mcp_id: &str,
    enabled: bool,
    servers: &Map<String, Value>,
    known_launchers: &Map<String, Value>,
) -> Result<WorkspaceConnectionResult, String> {
    let target = select_target(client_id)?;
    let _lock = io::locked_file_wait(
        &root.join("client-connections/operation.lock"),
        true,
        Duration::from_secs(15),
    )?;
    set_workspace_target(root, &target, mcp_id, enabled, servers, known_launchers)
}

fn set_workspace_target(
    root: &Path,
    target: &TargetSpec,
    mcp_id: &str,
    enabled: bool,
    servers: &Map<String, Value>,
    known_launchers: &Map<String, Value>,
) -> Result<WorkspaceConnectionResult, String> {
    let name = format!("xim3k-{mcp_id}");
    let desired = servers
        .get(&name)
        .ok_or("Only an installed MCP can be changed in the workspace.")?;
    if !auto_sync_enabled(root, target)? {
        return Err(
            "Connect this AI client in AI clients before editing its workspace connections.".into(),
        );
    }
    if let Some(reason) = &target.unsupported {
        return Err(reason.clone());
    }
    let original = snapshot(&target.config_path)?;
    let previous = routing_state(root, target, &original)?.unwrap_or_else(|| empty_routing(target));
    let current =
        client_config::server_entries(source_bytes(&original, &target.format), &target.format)?;
    let known = prepared_servers(target, known_launchers);
    let history = ownership_history(root, target, Some(&original))?;
    let (owned, _) = owned_entries(target, &history, &current, &known, Some(&previous))?;
    let mut next = previous.clone();
    let one = Map::from_iter([(name.clone(), desired.clone())]);
    let result_bytes = if enabled {
        let output = merge(target, &original, &one)?;
        if !output.conflicts.is_empty() {
            return Err("An existing client entry conflicts with this MCP. It was kept unchanged; review the AI client configuration first.".into());
        }
        next.excluded.remove(&name);
        output.bytes
    } else {
        if current.contains_key(&name) && current.get(&name) != owned.get(&name) {
            return Err("This MCP entry was edited or created outside the hub. It is protected and was not removed.".into());
        }
        next.excluded.insert(name.clone());
        match &original.bytes {
            Some(bytes) => {
                client_config::remove_config(
                    bytes,
                    &target.format,
                    &Map::from_iter(owned.get(&name).map(|value| (name.clone(), value.clone()))),
                )?
                .bytes
            }
            None => source_bytes(&original, &target.format).to_vec(),
        }
    };
    // Removing an edge or explicitly re-adding an absent edge retires only that
    // name's earlier receipts. Other entries from the same operation stay owned.
    if !enabled || !current.contains_key(&name) {
        for record in history.records.iter().filter(|record| {
            !history.retired.contains(&record.operation_id) && record.added.contains(&name)
        }) {
            next.retired_entries
                .entry(name.clone())
                .or_default()
                .insert(record.operation_id.clone());
        }
    }
    let changed = original
        .bytes
        .as_ref()
        .is_some_and(|bytes| bytes != &result_bytes)
        || (original.bytes.is_none() && enabled);
    let selection_changed =
        previous.excluded != next.excluded || previous.retired_entries != next.retired_entries;
    if !changed {
        if selection_changed {
            save_routing(root, target, &next)?;
        }
        return Ok(WorkspaceConnectionResult {
            client_id: target.id.clone(),
            mcp_id: mcp_id.into(),
            enabled,
            changed: selection_changed,
            message: if selection_changed {
                "Workspace connection preference saved. No AI client configuration changed."
            } else {
                "This workspace connection is already up to date."
            }
            .into(),
            runtime: crate::client_runtime::view(
                root,
                &target.id,
                &crate::client_runtime::capture(),
            ),
        });
    }
    let runtime_before = (!enabled).then(crate::client_runtime::capture);
    let mut pending = previous;
    pending.pending = Some(PendingRouting {
        before_hash: original.hash(),
        after_hash: Some(io::sha256(&result_bytes)),
        excluded: next.excluded.clone(),
        retired_entries: next.retired_entries.clone(),
    });
    // The state journal makes a crash between the config replacement and the
    // final preference write recoverable by exact before/after hashes.
    save_routing(root, target, &pending)?;
    let runtime = if enabled {
        // connect_snapshot already captures process generations before and
        // after its verified write. Reuse that result instead of launching
        // two more Windows process queries for every graph click.
        connect_snapshot(root, target, &one, original)?.runtime
    } else {
        let dir = connection_dir(root, &target.id);
        let backup = dir.join(format!("{}.route.backup", uuid::Uuid::new_v4()));
        let bytes = original.bytes.as_deref().unwrap();
        write_private_new(&backup, &encode_backup(bytes)?)?;
        if decode_backup(&bounded_read(&backup, MAX_CONFIG_BYTES + 128 * 1024)?)? != bytes {
            return Err(
                "Workspace backup verification failed. No configuration entry was removed.".into(),
            );
        }
        commit_config(&target.config_path, &original, &result_bytes)?;
        crate::client_runtime::changed(root, &target.id, runtime_before.as_ref().unwrap())
    };
    // Failure here remains recoverable from the pending journal; do not claim
    // that a committed client change was reverted.
    let saved = save_routing(root, target, &next).is_ok();
    let mut message = if enabled {
        "MCP connected."
    } else {
        "MCP disconnected. Future installations keep this selection."
    }
    .to_string();
    if runtime.refresh_required {
        message.push(' ');
        message.push_str(&runtime.message);
    }
    if !saved {
        message.push_str(
            " The final selection receipt needs recovery; its verified journal was retained.",
        );
    }
    Ok(WorkspaceConnectionResult {
        client_id: target.id.clone(),
        mcp_id: mcp_id.into(),
        enabled,
        changed: true,
        message,
        runtime,
    })
}

pub fn scan(root: &Path, servers: &Map<String, Value>) -> Result<ClientScan, String> {
    // Mounting a connection view can overlap the dashboard's first refresh or
    // another read-only scan. Serialize restart-receipt reconciliation instead
    // of surfacing ordinary scan overlap as a failed client connection.
    let _lock = io::locked_file_wait(
        &root.join("client-connections/operation.lock"),
        true,
        Duration::from_secs(15),
    )?;
    let targets = client_registry::discover_targets()?;
    let runtime_snapshot = crate::client_runtime::capture();
    let mut clients = Vec::new();
    for target in targets {
        let current = snapshot(&target.config_path);
        let routing = current
            .as_ref()
            .map_err(Clone::clone)
            .and_then(|original| routing_state(root, &target, original));
        let excluded = routing
            .as_ref()
            .ok()
            .and_then(Option::as_ref)
            .map(|state| state.excluded.iter().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        let selected: Map<String, Value> = servers
            .iter()
            .filter(|(name, _)| !excluded.contains(name))
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect();
        let output = current
            .as_ref()
            .map_err(Clone::clone)
            .and_then(|s| merge(&target, s, &selected));
        let enrollment = auto_sync_enabled(root, &target);
        let problem = target
            .unsupported
            .clone()
            .or_else(|| output.as_ref().err().cloned())
            .or_else(|| routing.as_ref().err().cloned())
            .or_else(|| enrollment.as_ref().err().cloned());
        let (added, connected, conflicts) = match output {
            Ok(output) => (output.added, output.unchanged, output.conflicts),
            Err(_) => (vec![], vec![], vec![]),
        };
        let runtime = crate::client_runtime::view(root, &target.id, &runtime_snapshot);
        let detected = !target.evidence.is_empty() || runtime.running;
        let auto_sync_enabled = enrollment.unwrap_or(false);
        let (undo_available, undo_problem, last_connected_at) =
            undo_status(root, &target, current.as_ref().ok());
        let (disconnect_available, disconnect_problem) =
            match ownership_history(root, &target, current.as_ref().ok()) {
                Ok(history) => (
                    history
                        .records
                        .iter()
                        .any(|record| !history.retired.contains(&record.operation_id)),
                    None,
                ),
                Err(error) => (false, Some(error)),
            };
        let disconnect_available =
            disconnect_available || (disconnect_problem.is_none() && auto_sync_enabled);
        let can_connect = detected
            && problem.is_none()
            && (!added.is_empty() || (selected.is_empty() && !auto_sync_enabled));
        clients.push(AiClient {
            id: target.id,
            name: target.name,
            description: target.description,
            surfaces: target.surfaces,
            detected,
            evidence: target.evidence,
            config_path: target.config_path.to_string_lossy().into(),
            format: match target.format {
                ConfigFormat::Toml => "TOML",
                ConfigFormat::Jsonc { .. } => "JSONC",
                ConfigFormat::JsonComments { .. } => "JSON with comments",
                _ => "JSON",
            }
            .into(),
            docs_url: target.docs_url,
            restart_hint: target.restart_hint,
            added,
            connected,
            excluded,
            conflicts,
            problem,
            can_connect,
            auto_sync_enabled,
            undo_available,
            undo_problem,
            last_connected_at,
            disconnect_available,
            disconnect_problem,
            runtime,
        });
    }
    clients.sort_by(|a, b| {
        b.detected
            .cmp(&a.detected)
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(ClientScan {
        clients,
        installed_count: servers.len(),
    })
}

fn select_target(client_id: &str) -> Result<TargetSpec, String> {
    client_registry::discover_targets()?
        .into_iter()
        .find(|t| t.id == client_id)
        .ok_or_else(|| "Unknown AI client. Refresh client detection and try again.".into())
}

fn write_private_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    #[cfg(windows)]
    let mut file = create_private_file(path)?;
    #[cfg(not(windows))]
    let mut file = {
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options
            .open(path)
            .map_err(|e| format!("Cannot create the connection backup: {e}"))?
    };
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| format!("Cannot finish the connection backup: {e}"))
}

#[cfg(windows)]
fn create_private_file(path: &Path) -> Result<File, String> {
    use std::os::windows::{ffi::OsStrExt, io::FromRawHandle};
    use windows_sys::Win32::{
        Foundation::{LocalFree, INVALID_HANDLE_VALUE},
        Security::{
            Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SECURITY_ATTRIBUTES,
        },
        Storage::FileSystem::{CreateFileW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_WRITE},
    };
    // Owner, SYSTEM and Administrators only, with inheritance disabled. Apply
    // the DACL at creation, before a single original-config byte is written.
    let descriptor = "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)"
        .encode_utf16()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let mut security_descriptor = std::ptr::null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            descriptor.as_ptr(),
            1,
            &mut security_descriptor,
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err("Windows could not prepare a private configuration file.".into());
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: security_descriptor,
        bInheritHandle: 0,
    };
    let name = path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            FILE_GENERIC_WRITE,
            0,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        )
    };
    let error = std::io::Error::last_os_error();
    unsafe {
        LocalFree(security_descriptor);
    }
    if handle == INVALID_HANDLE_VALUE {
        return Err(format!(
            "Cannot create a private configuration file: {error}"
        ));
    }
    Ok(unsafe { File::from_raw_handle(handle) })
}

fn bounded_read(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    validate_path(path)?;
    let file =
        File::open(path).map_err(|e| format!("Cannot read a connection recovery file: {e}"))?;
    if !file.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err("A connection recovery path is not a regular file.".into());
    }
    reject_hard_links(&file)?;
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit {
        return Err("A connection recovery file exceeds its safety limit.".into());
    }
    Ok(bytes)
}

fn config_read_guard(path: &Path) -> Result<Option<File>, String> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Deny in-place writers while still allowing ReplaceFile's DELETE/READ.
        options.share_mode(0x1 | 0x4);
    }
    match options.open(path) {
        Ok(file) => Ok(Some(file)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("The client configuration is in use or inaccessible. Close its settings editor and retry. {e}")),
    }
}

fn encode_backup(bytes: &[u8]) -> Result<Vec<u8>, String> {
    #[cfg(windows)]
    {
        crate::secrets::protect(bytes, true)
    }
    #[cfg(not(windows))]
    {
        Ok(bytes.to_vec())
    }
}
fn decode_backup(bytes: &[u8]) -> Result<Vec<u8>, String> {
    #[cfg(windows)]
    {
        crate::secrets::protect(bytes, false)
    }
    #[cfg(not(windows))]
    {
        Ok(bytes.to_vec())
    }
}

#[cfg(windows)]
fn replace_config(
    temporary: &Path,
    destination: &Path,
    existed: bool,
    recovery: &Path,
) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, ReplaceFileW, MOVEFILE_WRITE_THROUGH,
    };
    let source = temporary
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let target = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let backup = recovery
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    // ReplaceFile preserves the existing file's ACL. Never enable IGNORE_ACL_ERRORS.
    let success = unsafe {
        if existed {
            ReplaceFileW(
                target.as_ptr(),
                source.as_ptr(),
                backup.as_ptr(),
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        } else {
            // No REPLACE_EXISTING: a file created by another writer wins.
            MoveFileExW(source.as_ptr(), target.as_ptr(), MOVEFILE_WRITE_THROUGH)
        }
    };
    if success == 0 {
        let error = std::io::Error::last_os_error();
        // ReplaceFile can rename the original before failing (1177). Its OS
        // backup keeps all streams/ACLs and must survive cleanup on any error.
        if existed && !destination.exists() && recovery.exists() {
            let restored =
                unsafe { MoveFileExW(backup.as_ptr(), target.as_ptr(), MOVEFILE_WRITE_THROUGH) };
            if restored != 0 {
                return Err(format!("Windows stopped the configuration update ({error}). The original file was restored; retry after closing the client."));
            }
        }
        return Err(format!("Windows could not commit the client configuration: {error}. Recovery files were retained beside the config; the encrypted backup is also retained. Close the client before retrying."));
    }
    Ok(())
}

#[cfg(not(windows))]
fn replace_config(
    temporary: &Path,
    destination: &Path,
    existed: bool,
    recovery: &Path,
) -> Result<(), String> {
    if existed {
        fs::copy(destination, recovery).map_err(|e| e.to_string())?;
        fs::rename(temporary, destination).map_err(|e| e.to_string())
    } else {
        fs::hard_link(temporary, destination).map_err(|e| e.to_string())?;
        fs::remove_file(temporary).map_err(|e| e.to_string())
    }
}

fn commit_config(path: &Path, original: &Snapshot, output: &[u8]) -> Result<(), String> {
    commit_config_before(path, original, output, || {})
}

fn commit_config_before(
    path: &Path,
    original: &Snapshot,
    output: &[u8],
    before_commit: impl FnOnce(),
) -> Result<(), String> {
    commit_config_using(path, original, output, before_commit, replace_config)
}

fn commit_config_using(
    path: &Path,
    original: &Snapshot,
    output: &[u8],
    before_commit: impl FnOnce(),
    replace: impl FnOnce(&Path, &Path, bool, &Path) -> Result<(), String>,
) -> Result<(), String> {
    validate_path(path)?;
    let parent = path.parent().ok_or("Missing client configuration parent")?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("Cannot create the client configuration directory: {e}"))?;
    validate_path(path)?;
    let temporary = parent.join(format!(".xim3k-connect-{}.tmp", uuid::Uuid::new_v4()));
    let recovery = parent.join(format!(".xim3k-original-{}.recovery", uuid::Uuid::new_v4()));
    let mut replace_attempted = false;
    let mut result = (|| {
        write_private_new(&temporary, output)?;
        if let Some(permissions) = original.permissions.clone() {
            fs::set_permissions(&temporary, permissions).map_err(|e| e.to_string())?;
        }
        before_commit();
        let _guard = config_read_guard(path)?;
        let current = snapshot(path)?;
        if current.bytes != original.bytes {
            return Err("Configuration changed while preparing the connection. No prepared changes were applied; retry to merge the latest settings.".into());
        }
        replace_attempted = true;
        replace(&temporary, path, original.bytes.is_some(), &recovery)?;
        // A client that saves via its own atomic rename does not cooperate with
        // a deny-write handle. Inspect the actual OS-captured original, keeping
        // it as recovery if it differs from the prepared snapshot.
        if original.bytes.is_some() {
            let captured = bounded_read(&recovery, MAX_CONFIG_BYTES)?;
            if Some(&captured) != original.bytes.as_ref() {
                let current = snapshot(path)?;
                if current.bytes.as_deref() == Some(output) {
                    let displaced = parent.join(format!(
                        ".xim3k-displaced-{}.recovery",
                        uuid::Uuid::new_v4()
                    ));
                    replace_config(&recovery, path, true, &displaced)?;
                    return Err("Another program replaced the configuration during connection. Its latest file was restored and recovery files were retained. Close the client before retrying.".into());
                }
                return Err(format!("Another program replaced the configuration during connection. Its exact file was retained at {}. Close the client before restoring or retrying; recovery files have not been removed.", recovery.display()));
            }
        }
        Ok(())
    })();
    if result.is_err() && original.bytes.is_some() && !path.exists() && recovery.exists() {
        // Handles partial replacement failures even if the OS recovery attempt
        // failed initially. Never clobber a destination created in the meantime.
        if replace_config(&recovery, path, false, &recovery).is_ok() {
            result = Err("The configuration update was interrupted. The original file was restored; close the client and retry.".into());
        }
    }
    if result.is_ok() || !replace_attempted {
        let _ = fs::remove_file(&temporary);
    }
    if result.is_ok() {
        let _ = fs::remove_file(&recovery);
    }
    result
}

pub fn connect(
    root: &Path,
    client_id: &str,
    servers: &Map<String, Value>,
) -> Result<ConnectionResult, String> {
    let target = select_target(client_id)?;
    connect_target_locked(root, &target, servers)
}

/// A successful, non-undone connection receipt is the persisted enrollment.
/// Only the newly installed server is offered to these clients. In particular,
/// this must not broaden a previous one-MCP selection to every installed MCP.
pub fn sync_new_install(
    root: &Path,
    servers: &Map<String, Value>,
    known_launchers: &Map<String, Value>,
) -> Result<Vec<AutoSyncOutcome>, String> {
    let targets = client_registry::discover_targets()?;
    sync_connected_targets(root, &targets, servers, known_launchers)
}

fn sync_connected_targets(
    root: &Path,
    targets: &[TargetSpec],
    servers: &Map<String, Value>,
    known_launchers: &Map<String, Value>,
) -> Result<Vec<AutoSyncOutcome>, String> {
    // Concurrent installations queue behind a short config commit rather than
    // losing the second package's registration. Connect and Undo use this lock
    // too, so Undo cannot race with enrollment or an automatic addition.
    let _lock = io::locked_file_wait(
        &root.join("client-connections").join("operation.lock"),
        true,
        Duration::from_secs(15),
    )?;
    let mut outcomes = Vec::new();
    for target in targets {
        let result = match sync_connected_target(root, target, servers, known_launchers) {
            Ok(Some(result)) => Ok(result),
            Ok(None) => continue,
            Err(error) => Err(error),
        };
        outcomes.push(AutoSyncOutcome {
            client_name: target.name.clone(),
            restart_hint: target.restart_hint.clone(),
            result,
        });
    }
    Ok(outcomes)
}

fn sync_connected_target(
    root: &Path,
    target: &TargetSpec,
    servers: &Map<String, Value>,
    known_launchers: &Map<String, Value>,
) -> Result<Option<ConnectionResult>, String> {
    if connection_dir(root, &target.id)
        .join("auto-additions-paused")
        .exists()
    {
        return Ok(None);
    }
    let record = latest_record(root, target).map_err(|_| {
        "The saved connection could not be verified. Reconnect this client to confirm its destination."
            .to_string()
    })?;
    let enrollment = enrollment_record(root, target).map_err(|_| {
        "The saved automatic connection consent could not be verified. Review this client in AI clients."
            .to_string()
    })?;
    let initial_consent = enrollment
        .as_ref()
        .filter(|consent| awaiting_first_addition(consent, record.as_ref()));
    if record.as_ref().is_none_or(|record| record.undone) && initial_consent.is_none() {
        return Ok(None);
    }
    validate_connection(root, target).map_err(|_| {
        "The previously connected client is unavailable or its destination is unsupported. Review it in AI clients."
            .to_string()
    })?;
    let original = snapshot(&target.config_path).map_err(|_| {
        "The client configuration could not be safely read. Review it in AI clients before reconnecting."
            .to_string()
    })?;
    let routing = routing_state(root, target, &original)?;
    let selected: Map<_, _> = servers
        .iter()
        .filter(|(name, _)| {
            !routing
                .as_ref()
                .is_some_and(|state| state.excluded.contains(*name))
        })
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    if selected.is_empty() {
        return Ok(None);
    }
    if initial_consent.is_some() {
        ownership_history(root, target, Some(&original)).map_err(|_| {
            "Initial automatic connection consent has inconsistent ownership history. Review this client before reconnecting.".to_string()
        })?;
    }
    if original.bytes.is_none() && initial_consent.is_none_or(|consent| consent.config_existed) {
        return Err("The previously connected configuration was removed. Automatic connection has not recreated it; reconnect explicitly to confirm.".into());
    }
    // The exact post-connect hash also verifies legacy enrollment if the hub
    // executable has moved. It authorizes only this addition; existing launcher
    // commands remain byte-for-byte untouched. No receipt migration is needed.
    if let Some(routing) = &routing {
        // Graph removals can intentionally remove the latest connection anchor,
        // including every existing edge. Verify the remaining owned names, not
        // a stale all-or-nothing operation; consent remains explicit and bound
        // to the original target path even when no edge remains.
        let current =
            client_config::server_entries(source_bytes(&original, &target.format), &target.format)?;
        let history = ownership_history(root, target, Some(&original))?;
        let (owned, unverified) = owned_entries(
            target,
            &history,
            &current,
            &prepared_servers(target, known_launchers),
            Some(routing),
        )?;
        if !unverified.is_empty()
            || owned.iter().any(|(name, value)| {
                !routing.excluded.contains(name) && current.get(name) != Some(value)
            })
        {
            return Err("A workspace launcher was edited or removed outside the hub. Automatic additions are paused; review this client before reconnecting.".into());
        }
    } else if let Some(record) = record.filter(|_| initial_consent.is_none()) {
        if record.added.is_empty() {
            return Err("The saved connection has no verified launcher. Reconnect this client to enable automatic additions.".into());
        }
        if original.hash().as_deref() != Some(&record.after_hash) {
            // Unrelated user edits need not revoke enrollment. Reconstruct every
            // recorded addition from the allowlisted current launchers instead.
            // Removed/edited launchers or an unprovable moved-executable case pause.
            let anchors = record
            .added
            .iter()
            .map(|name| {
                known_launchers
                    .get(name)
                    .cloned()
                    .map(|value| (name.clone(), value))
                    .ok_or_else(|| "A saved launcher is no longer recognized. Reconnect this client to confirm its setup.".to_string())
            })
            .collect::<Result<Map<_, _>, _>>()?;
            let verification = merge(target, &original, &anchors).map_err(|_| {
            "The existing client settings could not be verified. Review them in AI clients before reconnecting."
                .to_string()
        })?;
            if !verification.added.is_empty() || !verification.conflicts.is_empty() {
                return Err("A previously connected launcher was edited or removed. Automatic additions are paused; reconnect explicitly to confirm your choices.".into());
            }
        }
    }
    // Use the exact snapshot whose enrollment anchors were checked. The normal
    // optimistic commit then rejects any intervening external editor save.
    let result = connect_snapshot(root, target, &selected, original).map_err(|_| {
        "The client configuration could not be safely updated. Open AI clients and retry Connect; existing settings and recovery files were retained."
            .to_string()
    })?;
    if result.added.is_empty() && result.conflicts.is_empty() {
        return Ok(None);
    }
    Ok(Some(result))
}

fn connect_target_locked(
    root: &Path,
    target: &TargetSpec,
    servers: &Map<String, Value>,
) -> Result<ConnectionResult, String> {
    let _lock = io::locked_file(
        &root.join("client-connections").join("operation.lock"),
        true,
    )?;
    connect_target(root, target, servers)
}

fn connect_target(
    root: &Path,
    target: &TargetSpec,
    servers: &Map<String, Value>,
) -> Result<ConnectionResult, String> {
    validate_connection(root, target)?;
    let original = snapshot(&target.config_path)?;
    if servers.is_empty() {
        return enroll_empty_target(root, target, original);
    }
    let routing = routing_state(root, target, &original)?;
    let selected: Map<String, Value> = servers
        .iter()
        .filter(|(name, _)| {
            !routing
                .as_ref()
                .is_some_and(|state| state.excluded.contains(*name))
        })
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    if selected.is_empty() {
        return enroll_empty_target(root, target, original);
    }
    connect_snapshot(root, target, &selected, original)
}

fn validate_connection(root: &Path, target: &TargetSpec) -> Result<(), String> {
    if let Some(reason) = &target.unsupported {
        return Err(reason.clone());
    }
    if target.evidence.is_empty()
        && !crate::client_runtime::view(root, &target.id, &crate::client_runtime::capture()).running
    {
        return Err("This client was not detected. Install or open it once, then refresh detection, or use manual setup.".into());
    }
    Ok(())
}

fn enroll_empty_target(
    root: &Path,
    target: &TargetSpec,
    original: Snapshot,
) -> Result<ConnectionResult, String> {
    // Parse existing settings even though no merge is needed. Enrollment must
    // never hide a malformed/read-only/redirected configuration from the UI.
    merge(target, &original, &Map::new())?;
    ownership_history(root, target, Some(&original))?;
    let enabled = auto_sync_enabled(root, target)?;
    if !enabled {
        // Re-check before storing consent; no AI configuration is written.
        if snapshot(&target.config_path)?.hash() != original.hash() {
            return Err("Client settings changed while connecting. No settings were changed; retry Connect.".into());
        }
        let latest = latest_record(root, target)?;
        enrollment_record(root, target)?;
        let dir = connection_dir(root, &target.id);
        validate_path(&dir.join("enrollment.json"))?;
        fs::create_dir_all(&dir).map_err(|_| "Cannot save automatic connection consent.")?;
        io::atomic_json(
            &dir.join("enrollment.json"),
            &EnrollmentRecord {
                schema: 1,
                client_id: target.id.clone(),
                config_path: target.config_path.clone(),
                config_existed: original.bytes.is_some(),
                after_operation_id: latest.map(|record| record.operation_id),
                created_at: now(),
            },
        )?;
        let pause = dir.join("auto-additions-paused");
        if pause.exists() {
            fs::remove_file(pause).map_err(|_| "Automatic connection consent was saved, but additions remain paused. Retry Connect.")?;
        }
    }
    Ok(ConnectionResult {
        client_id: target.id.clone(),
        added: vec![], unchanged: vec![], conflicts: vec![],
        backup_path: None, operation_id: None,
        message: "Connected to the hub. Newly installed MCPs will be added automatically. No client settings were changed.".into(),
        runtime: crate::client_runtime::view(root, &target.id, &crate::client_runtime::capture()),
    })
}

fn connect_snapshot(
    root: &Path,
    target: &TargetSpec,
    servers: &Map<String, Value>,
    original: Snapshot,
) -> Result<ConnectionResult, String> {
    let runtime_before = crate::client_runtime::capture();
    let output = merge(target, &original, servers)?;
    if output.added.is_empty() {
        let message = if output.conflicts.is_empty() {
            "No configuration changes were needed. Existing server entries were kept.".into()
        } else {
            format!(
                "No entries were added. {} existing server name{} conflict with the hub launchers and {} kept unchanged. Open Details to review them.",
                output.conflicts.len(),
                if output.conflicts.len() == 1 { "" } else { "s" },
                if output.conflicts.len() == 1 { "was" } else { "were" },
            )
        };
        return Ok(ConnectionResult {
            client_id: target.id.clone(),
            added: vec![],
            unchanged: output.unchanged,
            conflicts: output.conflicts,
            backup_path: None,
            operation_id: None,
            message,
            runtime: crate::client_runtime::view(root, &target.id, &runtime_before),
        });
    }
    // Graph editing makes repeated additions a normal user action. Refuse a new
    // receipt before the existing bounded ownership ledger would become unreadable.
    ensure_history_capacity(
        &ownership_history(root, target, Some(&original))?,
        original.bytes.as_ref().map_or(0, Vec::len),
        output.bytes.len(),
    )?;
    let dir = connection_dir(root, &target.id);
    validate_path(&dir.join("latest.json"))?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Preserve legacy Undo's latest-pointer state before replacing that pointer.
    // Otherwise a later connection could re-adopt a manually re-added old entry.
    if let Some(previous) = latest_record(root, target)?.filter(|record| record.undone) {
        retire_undone_operation(root, target, &previous.operation_id)?;
    }
    let operation_id = uuid::Uuid::new_v4().to_string();
    let backup_file = original
        .bytes
        .as_ref()
        .map(|_| format!("{operation_id}.backup"));
    if let (Some(name), Some(bytes)) = (&backup_file, &original.bytes) {
        let encoded = encode_backup(bytes)?;
        write_private_new(&dir.join(name), &encoded)?;
        let stored = bounded_read(&dir.join(name), MAX_CONFIG_BYTES + 128 * 1024)?;
        if decode_backup(&stored)? != *bytes {
            return Err(
                "Backup verification failed. The client configuration has not been changed.".into(),
            );
        }
    }
    let record = ConnectionRecord {
        schema: 1,
        operation_id: operation_id.clone(),
        client_id: target.id.clone(),
        config_path: target.config_path.clone(),
        before_hash: original.hash(),
        after_hash: io::sha256(&output.bytes),
        backup_file: backup_file.clone(),
        added: output.added.clone(),
        created_at: now(),
        undone: false,
    };
    // The immutable receipt and latest pointer precede the write. After a crash,
    // Undo is offered only if the actual config exactly matches after_hash.
    let receipt = serde_json::to_vec_pretty(&record).map_err(|e| e.to_string())?;
    write_private_new(&dir.join(format!("{operation_id}.json")), &receipt)?;
    let previous = if dir.join("latest.json").exists() {
        Some(bounded_read(&dir.join("latest.json"), 128 * 1024)?)
    } else {
        None
    };
    io::atomic_write(&dir.join("latest.json"), &receipt)?;
    if let Err(error) = commit_config(&target.config_path, &original, &output.bytes) {
        // Keep the planned receipt if replacement did happen despite an error.
        let applied = snapshot(&target.config_path)
            .ok()
            .and_then(|s| s.hash())
            .as_deref()
            == Some(&record.after_hash);
        if !applied {
            match previous {
                Some(bytes) => {
                    let _ = io::atomic_write(&dir.join("latest.json"), &bytes);
                }
                None => {
                    let _ = fs::remove_file(dir.join("latest.json"));
                }
            }
        } else {
            // A post-replacement error must still remember running clients.
            let _ = crate::client_runtime::changed(root, &target.id, &runtime_before);
        }
        return Err(error);
    }
    let runtime = crate::client_runtime::changed(root, &target.id, &runtime_before);
    // Keep an encrypted exact ownership witness after a successful commit.
    // Legacy receipts remain schema 1; this sidecar cannot disclose client keys.
    // A missing sidecar only limits future disconnection proof, never invalidates
    // an installation/configuration that has already been committed safely.
    let ownership_saved = encode_backup(&output.bytes)
        .and_then(|bytes| write_private_new(&dir.join(format!("{operation_id}.after")), &bytes))
        .is_ok();
    // Only a newly committed explicit connection can resume a disconnected
    // client. Exact no-op Connect calls never enroll preexisting user entries.
    let pause_path = dir.join("auto-additions-paused");
    if pause_path.exists() {
        fs::remove_file(pause_path).map_err(|_| "Connection was saved, but automatic additions remain paused because its pause receipt could not be cleared.")?;
    }
    let mut message = format!(
        "Connected {} MCP{}. {}",
        output.added.len(),
        if output.added.len() == 1 { "" } else { "s" },
        runtime.message
    );
    if !ownership_saved {
        message.push_str(" The extended ownership receipt could not be saved; disconnect may require a manual review.");
    }
    if !output.conflicts.is_empty() {
        message.push_str(&format!(
            " {} conflicting server name{} kept unchanged; open Details to review.",
            output.conflicts.len(),
            if output.conflicts.len() == 1 {
                " was"
            } else {
                "s were"
            },
        ));
    }
    Ok(ConnectionResult {
        client_id: target.id.clone(),
        added: output.added,
        unchanged: output.unchanged,
        conflicts: output.conflicts,
        backup_path: backup_file.map(|name| dir.join(name).to_string_lossy().into()),
        operation_id: Some(operation_id),
        message,
        runtime,
    })
}

pub fn disconnect(
    root: &Path,
    client_id: &str,
    known_launchers: &Map<String, Value>,
) -> Result<DisconnectResult, String> {
    let target = select_target(client_id)?;
    disconnect_target_locked(root, &target, known_launchers)
}

fn disconnect_target_locked(
    root: &Path,
    target: &TargetSpec,
    known_launchers: &Map<String, Value>,
) -> Result<DisconnectResult, String> {
    let _lock = io::locked_file(
        &root.join("client-connections").join("operation.lock"),
        true,
    )?;
    disconnect_target(root, target, known_launchers)
}

fn disconnect_target(
    root: &Path,
    target: &TargetSpec,
    known_launchers: &Map<String, Value>,
) -> Result<DisconnectResult, String> {
    if let Some(reason) = &target.unsupported {
        return Err(reason.clone());
    }
    let runtime_before = crate::client_runtime::capture();
    let original = snapshot(&target.config_path)?;
    let routing = routing_state(root, target, &original)?;
    let history = ownership_history(root, target, Some(&original))?;
    let active: Vec<_> = history
        .records
        .iter()
        .filter(|record| !history.retired.contains(&record.operation_id))
        .collect();
    let current = match &original.bytes {
        Some(bytes) => client_config::server_entries(bytes, &target.format)?,
        None => Map::new(),
    };
    let known = prepared_servers(target, known_launchers);
    let (owned, unverified) = owned_entries(target, &history, &current, &known, routing.as_ref())?;
    let removal = match &original.bytes {
        Some(bytes) => client_config::remove_config(bytes, &target.format, &owned)?,
        None => client_config::RemovalOutput {
            bytes: vec![],
            removed: vec![],
            retained: vec![],
        },
    };
    let retained: Vec<_> = unverified
        .into_iter()
        .chain(removal.retained)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let dir = connection_dir(root, &target.id);
    if active.is_empty() {
        if auto_sync_enabled(root, target)? {
            io::atomic_write(&dir.join("auto-additions-paused"), b"1\n")?;
        }
        return Ok(DisconnectResult {
            client_id: target.id.clone(),
            removed: vec![],
            retained,
            message:
                "Automatic additions are paused. This client has no active hub-owned connections. No configuration was changed."
                    .into(),
        });
    }
    // Pause future additions before any config edit. Failed writes remain paused,
    // and the unretired ownership evidence permits a safe explicit retry.
    io::atomic_write(&dir.join("auto-additions-paused"), b"1\n")?;
    let mut retired = history.retired;
    retired.extend(active.iter().map(|record| record.operation_id.clone()));
    let changed = original
        .bytes
        .as_ref()
        .is_some_and(|bytes| bytes != &removal.bytes);
    if changed {
        let backup_name = format!("{}.disconnect.backup", uuid::Uuid::new_v4());
        let encoded = encode_backup(original.bytes.as_deref().unwrap())?;
        write_private_new(&dir.join(&backup_name), &encoded)?;
        if decode_backup(&bounded_read(
            &dir.join(backup_name),
            MAX_CONFIG_BYTES + 128 * 1024,
        )?)? != *original.bytes.as_ref().unwrap()
        {
            return Err("The disconnect backup did not verify. No configuration entries were removed; automatic additions are paused.".into());
        }
    }
    let after_hash = original.bytes.as_ref().map(|_| io::sha256(&removal.bytes));
    io::atomic_json(
        &dir.join("disconnect-pending.json"),
        &PendingDisconnect {
            schema: 1,
            client_id: target.id.clone(),
            config_path: target.config_path.clone(),
            before_hash: original.hash(),
            after_hash,
            retired_operations: retired.clone(),
        },
    )?;
    if changed {
        commit_config(&target.config_path, &original, &removal.bytes)?;
        // Removing configuration does not unload an already running process.
        // Track that generation just as for additions, without terminating it.
        let _ = crate::client_runtime::changed(root, &target.id, &runtime_before);
    }
    io::atomic_json(
        &dir.join("disconnect-state.json"),
        &DisconnectState {
            schema: 1,
            client_id: target.id.clone(),
            config_path: target.config_path.clone(),
            retired_operations: retired,
        },
    )?;
    fs::remove_file(dir.join("disconnect-pending.json")).map_err(|_| "Disconnection was saved, but its temporary receipt could not be cleared. Automatic additions remain paused.")?;
    let message = format!(
        "Disconnected {} unchanged hub MCP entr{}. Automatic additions are paused. Existing MCP connections may stay open until the client refreshes its servers; configuration removal does not stop calls. {}{}",
        removal.removed.len(),
        if removal.removed.len() == 1 {
            "y"
        } else {
            "ies"
        },
        if retained.is_empty() {
            String::new()
        } else {
            format!(
                "{} edited or unverified entr{} kept for manual review. ",
                retained.len(),
                if retained.len() == 1 {
                    "y was"
                } else {
                    "ies were"
                }
            )
        },
        crate::client_refresh::policy(&target.id).instructions
    );
    Ok(DisconnectResult {
        client_id: target.id.clone(),
        removed: removal.removed,
        retained,
        message,
    })
}

pub fn undo(root: &Path, client_id: &str) -> Result<UndoResult, String> {
    let _lock = io::locked_file(
        &root.join("client-connections").join("operation.lock"),
        true,
    )?;
    let target = select_target(client_id)?;
    undo_target(root, &target)
}

fn undo_target(root: &Path, target: &TargetSpec) -> Result<UndoResult, String> {
    let mut record = latest_record(root, target)?.ok_or("No previous connection to undo.")?;
    if record.undone {
        return Err("This connection has already been undone.".into());
    }
    let current = snapshot(&target.config_path)?;
    if current.hash().as_deref() != Some(&record.after_hash) {
        return Err("Configuration changed after connection. Undo stopped to preserve those edits. The original encrypted backup is still available.".into());
    }
    // Undo must opt out initial consent too, before changing any config bytes.
    io::atomic_write(
        &connection_dir(root, &target.id).join("auto-additions-paused"),
        b"1\n",
    )?;
    match &record.backup_file {
        Some(name) => {
            let encoded = bounded_read(
                &connection_dir(root, &target.id).join(name),
                MAX_CONFIG_BYTES + 128 * 1024,
            )
            .map_err(|_| "Cannot read the original configuration backup.")?;
            let bytes = decode_backup(&encoded)?;
            if Some(io::sha256(&bytes)) != record.before_hash {
                return Err(
                    "Original backup verification failed. No configuration has been changed."
                        .into(),
                );
            }
            commit_config(&target.config_path, &current, &bytes)?;
        }
        None if record.before_hash.is_none() => {
            // Move first, then inspect the actual displaced file. A competing
            // atomic save can never have its new path deleted by our Undo.
            let path = &target.config_path;
            let _guard = config_read_guard(path)?;
            let recovery = path
                .parent()
                .ok_or("Missing configuration parent")?
                .join(format!(".xim3k-undo-{}.recovery", uuid::Uuid::new_v4()));
            replace_config(path, &recovery, false, &recovery)?;
            let captured = bounded_read(&recovery, MAX_CONFIG_BYTES)?;
            if io::sha256(&captured) != record.after_hash {
                if !path.exists() {
                    replace_config(&recovery, path, false, &recovery)?;
                }
                return Err("Configuration changed during Undo. Its contents were preserved; close the client and inspect any recovery file beside the config before retrying.".into());
            }
            fs::remove_file(recovery).map_err(|e| e.to_string())?;
        }
        None => {
            return Err(
                "The original configuration backup is missing. No configuration has been changed."
                    .into(),
            )
        }
    }
    record.undone = true;
    io::atomic_json(
        &connection_dir(root, &target.id).join("latest.json"),
        &record,
    )?;
    retire_undone_operation(root, target, &record.operation_id)?;
    Ok(UndoResult {
        client_id: target.id.clone(),
        message: format!(
            "Restored the exact configuration from before the last connection. {}",
            crate::client_refresh::policy(&target.id).instructions
        ),
    })
}

pub fn open_config_folder(client_id: &str) -> Result<(), String> {
    let target = select_target(client_id)?;
    validate_path(&target.config_path)?;
    let parent = target
        .config_path
        .parent()
        .ok_or("Missing configuration directory")?;
    let existing = parent
        .ancestors()
        .find(|p| p.is_dir())
        .ok_or("No accessible configuration parent directory")?;
    open::that(existing).map_err(|e| format!("Cannot open the configuration directory: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn target(path: PathBuf) -> TargetSpec {
        TargetSpec {
            id: "test-client".into(),
            name: "Test client".into(),
            description: "fixture".into(),
            surfaces: vec!["CLI".into()],
            config_path: path,
            format: ConfigFormat::Jsonc {
                server_key: "mcpServers".into(),
                vscode: false,
            },
            docs_url: String::new(),
            restart_hint: "Start a new session.".into(),
            evidence: vec!["test fixture".into()],
            unsupported: None,
        }
    }
    fn servers() -> Map<String, Value> {
        serde_json::from_value(serde_json::json!({"xim3k-reddit":{"command":"C:\\Program Files\\xim3k hub\\xim3k-hub.exe","args":["--mcp","reddit"]}})).unwrap()
    }
    fn launcher(id: &str) -> Map<String, Value> {
        let mut value = servers()["xim3k-reddit"].clone();
        value["args"] = serde_json::json!(["--mcp", id]);
        Map::from_iter([(format!("xim3k-{id}"), value)])
    }

    #[test]
    fn workspace_detection_never_implies_connection_consent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        let spec = target(path.clone());
        fs::write(&path, b"{\"personal\":true}").unwrap();
        let found = workspace_graph_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &servers(),
            &servers(),
        )
        .unwrap();
        assert!(found.clients.is_empty());
        assert!(
            set_workspace_target(dir.path(), &spec, "reddit", true, &servers(), &servers())
                .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), b"{\"personal\":true}");
        connect_target(dir.path(), &spec, &Map::new()).unwrap();
        let found = workspace_graph_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &Map::new(),
            &servers(),
        )
        .unwrap();
        assert_eq!(found.clients.len(), 1);
        assert!(found.clients[0].edges.is_empty());
        disconnect_target(dir.path(), &spec, &servers()).unwrap();
        assert!(
            workspace_graph_targets(dir.path(), &[spec], &servers(), &servers())
                .unwrap()
                .clients
                .is_empty()
        );
    }

    #[test]
    fn workspace_selective_roundtrip_preserves_other_settings_in_every_format() {
        for (format, original) in [
            (ConfigFormat::Json { server_key: "mcpServers".into(), vscode: false }, "{\"personal\":\"KEEP-EXACT\",\"mcpServers\":{\"other\":{\"command\":\"private-user-server\"}}}"),
            (ConfigFormat::Jsonc { server_key: "mcpServers".into(), vscode: false }, "{\n// KEEP-EXACT\n\"personal\":true,\"mcpServers\":{\"other\":{\"command\":\"private-user-server\"},},}\n"),
            (ConfigFormat::Toml, "# KEEP-EXACT\nmodel='personal'\n[mcp_servers.other]\ncommand='private-user-server'\n"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("client-config");
            fs::write(&path, original).unwrap();
            let mut spec = target(path.clone());
            spec.format = format;
            let mut all = servers();
            all.extend(launcher("elhacker"));
            connect_target(dir.path(), &spec, &all).unwrap();
            let removed = set_workspace_target(dir.path(), &spec, "reddit", false, &all, &all).unwrap();
            assert!(removed.changed);
            let after_remove = fs::read(&path).unwrap();
            let entries = client_config::server_entries(&after_remove, &spec.format).unwrap();
            assert!(!entries.contains_key("xim3k-reddit"));
            assert!(entries.contains_key("xim3k-elhacker"));
            assert_eq!(entries["other"]["command"], "private-user-server");
            assert!(String::from_utf8_lossy(&after_remove).contains("KEEP-EXACT"));
            let duplicate = set_workspace_target(dir.path(), &spec, "reddit", false, &all, &all).unwrap();
            assert!(!duplicate.changed);
            assert_eq!(fs::read(&path).unwrap(), after_remove);
            connect_target(dir.path(), &spec, &all).unwrap();
            assert_eq!(fs::read(&path).unwrap(), after_remove, "Connect must honor exclusions");
            let graph = workspace_graph_targets(dir.path(), std::slice::from_ref(&spec), &all, &all).unwrap();
            let reddit = graph.clients[0].edges.iter().find(|edge| edge.mcp_id == "reddit").unwrap();
            assert!(!reddit.enabled && !reddit.connected);
            let restored = set_workspace_target(dir.path(), &spec, "reddit", true, &all, &all).unwrap();
            assert!(restored.changed);
            let after_add = fs::read(&path).unwrap();
            assert!(client_config::server_entries(&after_add, &spec.format).unwrap().contains_key("xim3k-reddit"));
            assert!(!set_workspace_target(dir.path(), &spec, "reddit", true, &all, &all).unwrap().changed);
            assert_eq!(fs::read(&path).unwrap(), after_add);
            disconnect_target(dir.path(), &spec, &all).unwrap();
            let final_entries = client_config::server_entries(&fs::read(&path).unwrap(), &spec.format).unwrap();
            assert_eq!(final_entries.len(), 1);
            assert!(final_entries.contains_key("other"));
        }
    }

    #[test]
    fn workspace_exclusions_survive_all_edges_removed_and_future_installs() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{\"personal\":true}").unwrap();
        let spec = target(path.clone());
        connect_target(dir.path(), &spec, &servers()).unwrap();
        let mut all = servers();
        all.extend(launcher("elhacker"));
        set_workspace_target(dir.path(), &spec, "reddit", false, &servers(), &all).unwrap();
        let no_edges = fs::read(&path).unwrap();
        assert!(
            sync_connected_targets(dir.path(), std::slice::from_ref(&spec), &servers(), &all)
                .unwrap()
                .is_empty()
        );
        assert_eq!(fs::read(&path).unwrap(), no_edges);
        let outcomes = sync_connected_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &launcher("elhacker"),
            &all,
        )
        .unwrap();
        assert_eq!(outcomes.len(), 1);
        assert!(outcomes[0].result.is_ok());
        let entries =
            client_config::server_entries(&fs::read(&path).unwrap(), &spec.format).unwrap();
        assert!(!entries.contains_key("xim3k-reddit"));
        assert!(entries.contains_key("xim3k-elhacker"));
        let routing = routing_state(dir.path(), &spec, &snapshot(&path).unwrap())
            .unwrap()
            .unwrap();
        assert!(routing.excluded.contains("xim3k-reddit"));
        disconnect_target(dir.path(), &spec, &all).unwrap();
        assert!(set_workspace_target(dir.path(), &spec, "reddit", true, &all, &all).is_err());
        let disconnected = fs::read(&path).unwrap();
        assert!(sync_connected_targets(dir.path(), &[spec], &all, &all)
            .unwrap()
            .is_empty());
        assert_eq!(fs::read(&path).unwrap(), disconnected);
    }

    #[test]
    fn workspace_all_excluded_client_can_reenroll_without_rewriting_settings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{\"personal\":true}").unwrap();
        let spec = target(path.clone());
        let installed = servers();
        connect_target(dir.path(), &spec, &installed).unwrap();
        set_workspace_target(dir.path(), &spec, "reddit", false, &installed, &installed).unwrap();
        disconnect_target(dir.path(), &spec, &installed).unwrap();
        assert!(!auto_sync_enabled(dir.path(), &spec).unwrap());
        let before = fs::read(&path).unwrap();
        let reconnected = connect_target(dir.path(), &spec, &installed).unwrap();
        assert!(reconnected.added.is_empty());
        assert!(auto_sync_enabled(dir.path(), &spec).unwrap());
        assert_eq!(fs::read(&path).unwrap(), before);
        let graph = workspace_graph_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &installed,
            &installed,
        )
        .unwrap();
        assert_eq!(graph.clients.len(), 1);
        assert!(!graph.clients[0].edges[0].enabled);
        assert!(!graph.clients[0].edges[0].connected);
        set_workspace_target(dir.path(), &spec, "reddit", true, &installed, &installed).unwrap();
        let graph = workspace_graph_targets(dir.path(), &[spec], &installed, &installed).unwrap();
        assert!(graph.clients[0].edges[0].connected);
        assert!(graph.clients[0].edges[0].removable);
    }

    #[test]
    fn workspace_never_removes_edited_or_preexisting_entries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{}").unwrap();
        let spec = target(path.clone());
        connect_target(dir.path(), &spec, &Map::new()).unwrap();
        let manual = client_config::merge_config(b"{}", &spec.format, &servers())
            .unwrap()
            .bytes;
        fs::write(&path, &manual).unwrap();
        let graph = workspace_graph_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &servers(),
            &servers(),
        )
        .unwrap();
        assert!(graph.clients[0].edges[0].connected);
        assert!(!graph.clients[0].edges[0].removable);
        assert!(
            set_workspace_target(dir.path(), &spec, "reddit", false, &servers(), &servers())
                .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), manual);
        fs::write(&path, b"{}").unwrap();
        connect_target(dir.path(), &spec, &servers()).unwrap();
        let edited = fs::read_to_string(&path)
            .unwrap()
            .replace("Program Files", "Personal Files");
        fs::write(&path, &edited).unwrap();
        let graph = workspace_graph_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &servers(),
            &servers(),
        )
        .unwrap();
        assert!(graph.clients[0].edges[0].conflict);
        assert!(!graph.clients[0].edges[0].removable);
        assert!(
            set_workspace_target(dir.path(), &spec, "reddit", false, &servers(), &servers())
                .is_err()
        );
        assert!(
            set_workspace_target(dir.path(), &spec, "reddit", true, &servers(), &servers())
                .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), edited.as_bytes());
    }

    #[test]
    fn workspace_retired_name_does_not_poison_other_entries_in_same_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{}").unwrap();
        let spec = target(path.clone());
        let mut all = servers();
        all.extend(launcher("elhacker"));
        connect_target(dir.path(), &spec, &all).unwrap();
        set_workspace_target(dir.path(), &spec, "reddit", false, &all, &all).unwrap();
        let mut moved = all.clone();
        moved.get_mut("xim3k-reddit").unwrap()["command"] =
            Value::String("C:\\Moved Hub\\xim3k-hub.exe".into());
        set_workspace_target(dir.path(), &spec, "reddit", true, &moved, &moved).unwrap();
        let result = disconnect_target(dir.path(), &spec, &moved).unwrap();
        assert_eq!(result.removed.len(), 2);
        assert!(result.retained.is_empty());
        assert!(
            client_config::server_entries(&fs::read(&path).unwrap(), &spec.format)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn workspace_pending_routing_recovers_only_exact_before_or_after_state() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{}").unwrap();
        let spec = target(path.clone());
        connect_target(dir.path(), &spec, &servers()).unwrap();
        let before = snapshot(&path).unwrap();
        let after = client_config::remove_config(
            before.bytes.as_deref().unwrap(),
            &spec.format,
            &servers(),
        )
        .unwrap()
        .bytes;
        let mut pending = empty_routing(&spec);
        pending.pending = Some(PendingRouting {
            before_hash: before.hash(),
            after_hash: Some(io::sha256(&after)),
            excluded: BTreeSet::from(["xim3k-reddit".into()]),
            retired_entries: BTreeMap::new(),
        });
        save_routing(dir.path(), &spec, &pending).unwrap();
        assert!(routing_state(dir.path(), &spec, &before)
            .unwrap()
            .unwrap()
            .excluded
            .is_empty());
        save_routing(dir.path(), &spec, &pending).unwrap();
        fs::write(&path, &after).unwrap();
        assert!(routing_state(dir.path(), &spec, &snapshot(&path).unwrap())
            .unwrap()
            .unwrap()
            .excluded
            .contains("xim3k-reddit"));
        let resolved: RoutingState = serde_json::from_slice(
            &fs::read(connection_dir(dir.path(), &spec.id).join("routing.json")).unwrap(),
        )
        .unwrap();
        assert!(resolved.pending.is_none());
        save_routing(dir.path(), &spec, &pending).unwrap();
        fs::write(&path, b"{\"external\":true}").unwrap();
        assert!(routing_state(dir.path(), &spec, &snapshot(&path).unwrap()).is_err());
        assert!(
            set_workspace_target(dir.path(), &spec, "reddit", true, &servers(), &servers())
                .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), b"{\"external\":true}");
    }

    #[test]
    fn workspace_selection_does_not_weaken_external_launcher_edit_checks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{}").unwrap();
        let spec = target(path.clone());
        let mut all = servers();
        all.extend(launcher("elhacker"));
        all.extend(launcher("underc0de"));
        let mut initial = servers();
        initial.extend(launcher("elhacker"));
        connect_target(dir.path(), &spec, &initial).unwrap();
        set_workspace_target(dir.path(), &spec, "reddit", false, &initial, &all).unwrap();
        let edited = fs::read_to_string(&path)
            .unwrap()
            .replace("Program Files", "Edited Files");
        fs::write(&path, &edited).unwrap();
        let result = sync_connected_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &launcher("underc0de"),
            &all,
        )
        .unwrap();
        assert_eq!(result.len(), 1);
        assert!(result[0].result.is_err());
        assert_eq!(fs::read(&path).unwrap(), edited.as_bytes());
        fs::write(
            connection_dir(dir.path(), &spec.id).join("routing.json"),
            b"{bad}",
        )
        .unwrap();
        assert!(disconnect_target(dir.path(), &spec, &all).is_err());
        assert!(set_workspace_target(dir.path(), &spec, "reddit", true, &all, &all).is_err());
        let graph = workspace_graph_targets(dir.path(), &[spec], &all, &all).unwrap();
        assert!(graph.clients[0].problem.is_some());
        assert!(graph.clients[0].edges.is_empty());
        assert_eq!(fs::read(&path).unwrap(), edited.as_bytes());
    }

    #[test]
    fn workspace_history_capacity_counts_each_stored_snapshot_before_new_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{\"personal\":true}").unwrap();
        let spec = target(path.clone());
        connect_target(dir.path(), &spec, &servers()).unwrap();
        let record = latest_record(dir.path(), &spec).unwrap().unwrap();
        let mut copy = record.clone();
        copy.operation_id = uuid::Uuid::new_v4().to_string();
        let connection = connection_dir(dir.path(), &spec.id);
        copy.backup_file = Some(format!("{}.backup", copy.operation_id));
        fs::copy(
            connection.join(record.backup_file.as_ref().unwrap()),
            connection.join(copy.backup_file.as_ref().unwrap()),
        )
        .unwrap();
        fs::copy(
            connection.join(format!("{}.after", record.operation_id)),
            connection.join(format!("{}.after", copy.operation_id)),
        )
        .unwrap();
        io::atomic_json(
            &connection.join(format!("{}.json", copy.operation_id)),
            &copy,
        )
        .unwrap();
        let original = snapshot(&path).unwrap();
        let mut history = ownership_history(dir.path(), &spec, Some(&original)).unwrap();
        let one =
            b"{\"personal\":true}".len() as u64 + original.bytes.as_ref().unwrap().len() as u64;
        assert_eq!(
            history.stored_bytes,
            one * 2,
            "identical content hashes do not deduplicate files on disk"
        );
        history.stored_bytes = MAX_HISTORY_BYTES - 100;
        assert!(ensure_history_capacity(&history, 40, 60).is_ok());
        assert!(ensure_history_capacity(&history, 40, 61).is_err());
        assert!(ensure_history_capacity(&history, usize::MAX, usize::MAX).is_err());
        assert_eq!(fs::read(&path).unwrap(), original.bytes.unwrap());
    }

    #[test]
    fn workspace_repeated_additions_cannot_overflow_the_ownership_ledger() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        let spec = target(path.clone());
        connect_target(dir.path(), &spec, &servers()).unwrap();
        let original = fs::read(&path).unwrap();
        let record = latest_record(dir.path(), &spec).unwrap().unwrap();
        for _ in 1..512 {
            let mut copy = record.clone();
            copy.operation_id = uuid::Uuid::new_v4().to_string();
            io::atomic_json(
                &connection_dir(dir.path(), &spec.id).join(format!("{}.json", copy.operation_id)),
                &copy,
            )
            .unwrap();
        }
        assert_eq!(
            ownership_history(dir.path(), &spec, Some(&snapshot(&path).unwrap()))
                .unwrap()
                .records
                .len(),
            512
        );
        assert!(set_workspace_target(
            dir.path(),
            &spec,
            "elhacker",
            true,
            &launcher("elhacker"),
            &launcher("elhacker")
        )
        .is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(
            ownership_history(dir.path(), &spec, Some(&snapshot(&path).unwrap()))
                .unwrap()
                .records
                .len(),
            512
        );
    }

    #[test]
    fn empty_connect_enrolls_without_creating_or_rewriting_client_config() {
        for initial in [
            None,
            Some(
                b"{\r\n // exact personal comment\r\n \"theme\":\"personal\",\r\n}\r\n".as_slice(),
            ),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("client.json");
            let spec = target(path.clone());
            if let Some(bytes) = initial {
                fs::write(&path, bytes).unwrap();
            }
            let result = connect_target_locked(dir.path(), &spec, &Map::new()).unwrap();
            assert!(result.added.is_empty());
            assert!(result.operation_id.is_none());
            assert!(!result.runtime.restart_required);
            assert_eq!(fs::read(&path).ok().as_deref(), initial);
            assert!(auto_sync_enabled(dir.path(), &spec).unwrap());
            assert!(latest_record(dir.path(), &spec).unwrap().is_none());
            let consent =
                fs::read(connection_dir(dir.path(), &spec.id).join("enrollment.json")).unwrap();
            connect_target_locked(dir.path(), &spec, &Map::new()).unwrap();
            assert_eq!(
                fs::read(connection_dir(dir.path(), &spec.id).join("enrollment.json")).unwrap(),
                consent
            );
        }
    }

    #[test]
    fn runtime_restart_receipt_is_not_misread_as_connection_ownership() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        let spec = target(path.clone());
        fs::write(&path, b"{\"personal\":true}").unwrap();
        connect_target_locked(dir.path(), &spec, &servers()).unwrap();
        // The runtime module stores restart generations beside connection
        // receipts. Its synthetic PID is absent from the isolated runtime;
        // disconnect may now reconcile that stale receipt, never own its data.
        let mut known = servers();
        known.extend(launcher("elhacker"));
        connect_target_locked(dir.path(), &spec, &launcher("elhacker")).unwrap();
        fs::write(
            connection_dir(dir.path(), &spec.id).join("restart.json"),
            b"{\"schema\":1,\"processes\":[{\"pid\":7,\"birth\":1,\"imageHash\":\"fixture\"}],\"unknown\":false}",
        )
        .unwrap();
        let result = disconnect_target_locked(dir.path(), &spec, &known).unwrap();
        assert_eq!(result.removed, ["xim3k-elhacker", "xim3k-reddit"]);
        assert!(path.exists());
        assert!(!connection_dir(dir.path(), &spec.id)
            .join("restart.json")
            .exists());
    }

    #[test]
    fn first_and_later_installs_follow_empty_consent_in_every_config_format() {
        let fixtures = [
            (
                ConfigFormat::Json {
                    server_key: "mcpServers".into(),
                    vscode: false,
                },
                "{\"theme\":\"personal\"}\n",
            ),
            (
                ConfigFormat::Jsonc {
                    server_key: "servers".into(),
                    vscode: true,
                },
                "{\n // keep comment\n \"theme\":\"personal\",\n}\n",
            ),
            (
                ConfigFormat::JsonComments {
                    server_key: "mcpServers".into(),
                    vscode: false,
                },
                "{\n // keep comment\n \"theme\":\"personal\"\n}\n",
            ),
            (
                ConfigFormat::Toml,
                "# keep comment\r\nmodel='personal' # exact spacing\r\n",
            ),
        ];
        for (format, initial) in fixtures {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("client-config");
            let mut spec = target(path.clone());
            spec.format = format;
            fs::write(&path, initial).unwrap();
            connect_target_locked(dir.path(), &spec, &Map::new()).unwrap();
            let edited = initial.replace("personal", "external-edit");
            fs::write(&path, &edited).unwrap();
            let mut known = servers();
            known.extend(launcher("elhacker"));
            let first =
                sync_connected_targets(dir.path(), std::slice::from_ref(&spec), &servers(), &known)
                    .unwrap();
            assert_eq!(first.len(), 1);
            assert_eq!(first[0].result.as_ref().unwrap().added, ["xim3k-reddit"]);
            assert!(fs::read_to_string(&path).unwrap().contains("external-edit"));
            let second = sync_connected_targets(
                dir.path(),
                std::slice::from_ref(&spec),
                &launcher("elhacker"),
                &known,
            )
            .unwrap();
            assert_eq!(second[0].result.as_ref().unwrap().added, ["xim3k-elhacker"]);
            let disconnected = disconnect_target_locked(dir.path(), &spec, &known).unwrap();
            assert_eq!(disconnected.removed, ["xim3k-elhacker", "xim3k-reddit"]);
            assert!(fs::read_to_string(&path).unwrap().contains("external-edit"));
            assert!(!auto_sync_enabled(dir.path(), &spec).unwrap());
        }
    }

    #[test]
    fn empty_consent_can_create_first_config_but_never_recreate_an_existing_deleted_one() {
        for existed in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("client.json");
            let spec = target(path.clone());
            if existed {
                fs::write(&path, b"{}").unwrap();
            }
            connect_target_locked(dir.path(), &spec, &Map::new()).unwrap();
            if existed {
                fs::remove_file(&path).unwrap();
            }
            let outcomes =
                sync_connected_targets(dir.path(), &[spec], &servers(), &servers()).unwrap();
            assert_eq!(outcomes.len(), 1);
            assert_eq!(outcomes[0].result.is_ok(), !existed);
            assert_eq!(path.exists(), !existed);
        }
    }

    #[test]
    fn disconnect_empty_consent_and_explicit_reenrollment_work_without_config_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        let spec = target(path.clone());
        connect_target_locked(dir.path(), &spec, &Map::new()).unwrap();
        let off = disconnect_target_locked(dir.path(), &spec, &servers()).unwrap();
        assert!(off.removed.is_empty());
        assert!(!path.exists());
        assert!(!auto_sync_enabled(dir.path(), &spec).unwrap());
        assert!(sync_connected_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &servers(),
            &servers()
        )
        .unwrap()
        .is_empty());
        connect_target_locked(dir.path(), &spec, &Map::new()).unwrap();
        assert!(auto_sync_enabled(dir.path(), &spec).unwrap());
        assert!(!path.exists());
        let result = sync_connected_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &servers(),
            &servers(),
        )
        .unwrap();
        assert!(result[0].result.is_ok());
        disconnect_target_locked(dir.path(), &spec, &servers()).unwrap();
        // Latest ownership is retired, but fresh explicit empty consent can
        // authorize the next installation without adopting a retired entry.
        connect_target_locked(dir.path(), &spec, &Map::new()).unwrap();
        let result = sync_connected_targets(
            dir.path(),
            &[spec],
            &launcher("elhacker"),
            &launcher("elhacker"),
        )
        .unwrap();
        assert_eq!(result[0].result.as_ref().unwrap().added, ["xim3k-elhacker"]);
    }

    #[test]
    fn undo_first_install_opts_out_empty_consent_until_explicit_reconnect() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        let spec = target(path.clone());
        connect_target_locked(dir.path(), &spec, &Map::new()).unwrap();
        sync_connected_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &servers(),
            &servers(),
        )
        .unwrap();
        undo_target(dir.path(), &spec).unwrap();
        assert!(!path.exists());
        assert!(!auto_sync_enabled(dir.path(), &spec).unwrap());
        assert!(sync_connected_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &launcher("elhacker"),
            &servers()
        )
        .unwrap()
        .is_empty());
        connect_target_locked(dir.path(), &spec, &Map::new()).unwrap();
        let result = sync_connected_targets(
            dir.path(),
            &[spec],
            &launcher("elhacker"),
            &launcher("elhacker"),
        )
        .unwrap();
        assert!(result[0].result.is_ok());
    }

    #[test]
    fn initial_consent_does_not_bypass_later_launcher_anchor_checks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        let spec = target(path.clone());
        connect_target_locked(dir.path(), &spec, &Map::new()).unwrap();
        sync_connected_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &servers(),
            &servers(),
        )
        .unwrap();
        fs::write(&path, b"{\"personal\":true}").unwrap();
        let before = fs::read(&path).unwrap();
        let mut known = servers();
        known.extend(launcher("elhacker"));
        let result =
            sync_connected_targets(dir.path(), &[spec], &launcher("elhacker"), &known).unwrap();
        assert!(result[0].result.is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
    }

    #[test]
    fn consumed_initial_consent_cannot_revive_when_latest_receipt_is_removed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        let spec = target(path.clone());
        connect_target_locked(dir.path(), &spec, &Map::new()).unwrap();
        sync_connected_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &servers(),
            &servers(),
        )
        .unwrap();
        fs::remove_file(connection_dir(dir.path(), &spec.id).join("latest.json")).unwrap();
        fs::write(&path, b"{\"personal\":true}").unwrap();
        let before = fs::read(&path).unwrap();
        assert!(auto_sync_enabled(dir.path(), &spec).is_err());
        let result = sync_connected_targets(
            dir.path(),
            &[spec],
            &launcher("elhacker"),
            &launcher("elhacker"),
        )
        .unwrap();
        assert!(result[0].result.is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
    }

    #[test]
    fn empty_consent_rejects_invalid_settings_and_moved_or_damaged_consent() {
        for change in ["malformed", "readonly", "moved", "damaged"] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("client.json");
            let mut spec = target(path.clone());
            fs::write(&path, b"{\"personal\":true}").unwrap();
            let original_permissions = fs::metadata(&path).unwrap().permissions();
            connect_target_locked(dir.path(), &spec, &Map::new()).unwrap();
            match change {
                "malformed" => fs::write(&path, b"invalid settings").unwrap(),
                "readonly" => {
                    let mut permissions = fs::metadata(&path).unwrap().permissions();
                    permissions.set_readonly(true);
                    fs::set_permissions(&path, permissions).unwrap();
                }
                "moved" => {
                    spec.config_path = dir.path().join("other.json");
                    fs::write(&spec.config_path, b"{}").unwrap();
                }
                "damaged" => fs::write(
                    connection_dir(dir.path(), &spec.id).join("enrollment.json"),
                    b"invalid consent",
                )
                .unwrap(),
                _ => unreachable!(),
            }
            let before = fs::read(&path).unwrap();
            assert!(
                connect_target_locked(dir.path(), &spec, &Map::new()).is_err(),
                "{change}"
            );
            let result =
                sync_connected_targets(dir.path(), &[spec], &servers(), &servers()).unwrap();
            assert_eq!(result.len(), 1);
            assert!(result[0].result.is_err(), "{change}");
            assert_eq!(fs::read(&path).unwrap(), before);
            if change == "readonly" {
                fs::set_permissions(&path, original_permissions).unwrap();
            }
        }
    }

    #[test]
    fn disconnect_all_incremental_connections_preserves_external_settings_in_every_format() {
        let fixtures = [
            (ConfigFormat::Json { server_key: "mcpServers".into(), vscode: false }, "{\"theme\":\"custom\",\"mcpServers\":{\"personal\":{\"command\":\"keep-original\"}}}\n"),
            (ConfigFormat::Jsonc { server_key: "servers".into(), vscode: true }, "{\r\n // personal comment\r\n \"theme\":\"custom\",\r\n \"servers\":{\"personal\":{\"command\":\"keep-original\"},},\r\n}\r\n"),
            (ConfigFormat::JsonComments { server_key: "mcpServers".into(), vscode: false }, "{\n // personal comment\n \"theme\":\"custom\",\n \"mcpServers\":{\"personal\":{\"command\":\"keep-original\"}}\n}\n"),
            (ConfigFormat::Toml, "# personal comment\r\nmodel='custom' # exact spacing\r\n[mcp_servers.personal]\r\ncommand='keep-original'\r\n"),
        ];
        for (format, original) in fixtures {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("config");
            let mut spec = target(path.clone());
            spec.format = format;
            fs::write(&path, original).unwrap();
            connect_target_locked(dir.path(), &spec, &servers()).unwrap();
            let changed = fs::read_to_string(&path)
                .unwrap()
                .replace("custom", "external-edit");
            fs::write(&path, changed).unwrap();
            let mut known = servers();
            known.extend(launcher("elhacker"));
            sync_connected_targets(
                dir.path(),
                std::slice::from_ref(&spec),
                &launcher("elhacker"),
                &known,
            )
            .unwrap();
            let before = fs::read(&path).unwrap();
            let result = disconnect_target_locked(dir.path(), &spec, &known).unwrap();
            assert_eq!(result.removed, ["xim3k-elhacker", "xim3k-reddit"]);
            assert!(result.retained.is_empty());
            let after = fs::read_to_string(&path).unwrap();
            assert!(after.contains("external-edit"));
            assert!(after.contains("keep-original"));
            if original.contains("personal comment") {
                assert!(after.contains("personal comment"));
            }
            if original.contains("exact spacing") {
                assert!(after.contains("model='external-edit' # exact spacing\r\n"));
            }
            let backups: Vec<_> = fs::read_dir(connection_dir(dir.path(), &spec.id))
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .filter(|path| path.to_string_lossy().ends_with(".disconnect.backup"))
                .collect();
            assert_eq!(backups.len(), 1);
            assert_eq!(
                decode_backup(&fs::read(&backups[0]).unwrap()).unwrap(),
                before
            );
            assert!(sync_connected_targets(
                dir.path(),
                std::slice::from_ref(&spec),
                &launcher("underc0de"),
                &known
            )
            .unwrap()
            .is_empty());
            let bytes = fs::read(&path).unwrap();
            let repeat = disconnect_target_locked(dir.path(), &spec, &known).unwrap();
            assert!(repeat.removed.is_empty());
            assert_eq!(fs::read(&path).unwrap(), bytes);
        }
    }

    #[test]
    fn disconnect_retains_edited_entries_and_never_owns_preexisting_identical_servers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let spec = target(path.clone());
        let initial = serde_json::json!({"personal":true,"mcpServers":servers()});
        fs::write(&path, serde_json::to_vec(&initial).unwrap()).unwrap();
        let mut all = servers();
        all.extend(launcher("elhacker"));
        all.extend(launcher("underc0de"));
        let connected = connect_target_locked(dir.path(), &spec, &all).unwrap();
        assert_eq!(connected.added, ["xim3k-elhacker", "xim3k-underc0de"]);
        let edited = fs::read_to_string(&path)
            .unwrap()
            .replace("\"underc0de\"", "\"personal-wrapper\"");
        fs::write(&path, edited).unwrap();
        let result = disconnect_target_locked(dir.path(), &spec, &all).unwrap();
        assert_eq!(result.removed, ["xim3k-elhacker"]);
        assert_eq!(result.retained, ["xim3k-underc0de"]);
        let map = client_config::server_entries(&fs::read(&path).unwrap(), &spec.format).unwrap();
        assert_eq!(map["xim3k-reddit"], servers()["xim3k-reddit"]);
        assert_eq!(map["xim3k-underc0de"]["args"][1], "personal-wrapper");
        assert!(
            sync_connected_targets(dir.path(), &[spec], &launcher("bugbounty-forum"), &all)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn disconnect_verifies_legacy_receipts_after_unrelated_edits_and_executable_move() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let spec = target(path.clone());
        fs::write(&path, b"{\"theme\":\"first\"}").unwrap();
        connect_target_locked(dir.path(), &spec, &servers()).unwrap();
        let changed = fs::read_to_string(&path)
            .unwrap()
            .replace("first", "second");
        fs::write(&path, changed).unwrap();
        connect_target_locked(dir.path(), &spec, &launcher("elhacker")).unwrap();
        for file in fs::read_dir(connection_dir(dir.path(), &spec.id)).unwrap() {
            let path = file.unwrap().path();
            if path
                .extension()
                .is_some_and(|extension| extension == "after")
            {
                fs::remove_file(path).unwrap();
            }
        }
        let changed = fs::read_to_string(&path)
            .unwrap()
            .replace("second", "third");
        fs::write(&path, changed).unwrap();
        let mut moved = servers();
        moved.extend(launcher("elhacker"));
        for value in moved.values_mut() {
            value["command"] = Value::String("C:\\New Hub\\xim3k-hub.exe".into());
        }
        let result = disconnect_target_locked(dir.path(), &spec, &moved).unwrap();
        assert_eq!(result.removed, ["xim3k-elhacker", "xim3k-reddit"]);
        assert!(result.retained.is_empty());
        assert!(fs::read_to_string(path).unwrap().contains("third"));
    }

    #[test]
    fn disconnect_after_incremental_undo_removes_earlier_connections_only() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let spec = target(path.clone());
        fs::write(&path, b"{\"personal\":true}").unwrap();
        connect_target_locked(dir.path(), &spec, &servers()).unwrap();
        connect_target_locked(dir.path(), &spec, &launcher("elhacker")).unwrap();
        undo_target(dir.path(), &spec).unwrap();
        let mut all = servers();
        all.extend(launcher("elhacker"));
        let result = disconnect_target_locked(dir.path(), &spec, &all).unwrap();
        assert_eq!(result.removed, ["xim3k-reddit"]);
        assert!(result.retained.is_empty());
        assert!(
            client_config::server_entries(&fs::read(path).unwrap(), &spec.format)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn disconnect_after_undo_and_reconnect_never_readopts_a_manual_identical_entry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let spec = target(path.clone());
        fs::write(&path, b"{}").unwrap();
        connect_target_locked(dir.path(), &spec, &servers()).unwrap();
        undo_target(dir.path(), &spec).unwrap();
        let manual =
            client_config::merge_config(&fs::read(&path).unwrap(), &spec.format, &servers())
                .unwrap()
                .bytes;
        fs::write(&path, manual).unwrap();
        connect_target_locked(dir.path(), &spec, &launcher("elhacker")).unwrap();
        let mut known = servers();
        known.extend(launcher("elhacker"));
        let result = disconnect_target_locked(dir.path(), &spec, &known).unwrap();
        assert_eq!(result.removed, ["xim3k-elhacker"]);
        assert_eq!(
            client_config::server_entries(&fs::read(&path).unwrap(), &spec.format).unwrap()
                ["xim3k-reddit"],
            servers()["xim3k-reddit"]
        );
    }

    #[test]
    fn disconnect_corrupt_receipts_foreign_destinations_and_backups_fail_closed() {
        for defect in [
            "historical-json",
            "latest-json",
            "unknown-receipt",
            "backup",
            "after",
            "destination",
            "state",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("config.json");
            let spec = target(path.clone());
            fs::write(&path, b"{\"personal\":true}").unwrap();
            let result = connect_target_locked(dir.path(), &spec, &servers()).unwrap();
            let id = result.operation_id.unwrap();
            let records = connection_dir(dir.path(), &spec.id);
            match defect {
                "historical-json" => {
                    fs::write(records.join(format!("{id}.json")), b"broken").unwrap()
                }
                "latest-json" => fs::write(records.join("latest.json"), b"broken").unwrap(),
                "unknown-receipt" => fs::write(records.join("foreign.json"), b"{}").unwrap(),
                "backup" => {
                    fs::write(records.join(format!("{id}.backup")), b"not-original").unwrap()
                }
                "after" => fs::write(records.join(format!("{id}.after")), b"not-proof").unwrap(),
                "state" => fs::write(records.join("disconnect-state.json"), b"{}").unwrap(),
                "destination" => {
                    let mut record = latest_record(dir.path(), &spec).unwrap().unwrap();
                    record.config_path = dir.path().join("elsewhere");
                    io::atomic_json(&records.join("latest.json"), &record).unwrap();
                }
                _ => unreachable!(),
            }
            let before = fs::read(&path).unwrap();
            assert!(
                disconnect_target_locked(dir.path(), &spec, &servers()).is_err(),
                "{defect}"
            );
            assert_eq!(fs::read(&path).unwrap(), before, "{defect}");
        }
    }

    #[test]
    fn disconnect_missing_config_does_not_recreate_it_and_connections_can_resume_explicitly() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let spec = target(path.clone());
        connect_target_locked(dir.path(), &spec, &servers()).unwrap();
        fs::remove_file(&path).unwrap();
        let result = disconnect_target_locked(dir.path(), &spec, &servers()).unwrap();
        assert!(result.removed.is_empty());
        assert!(!path.exists());
        connect_target_locked(dir.path(), &spec, &launcher("elhacker")).unwrap();
        assert!(!connection_dir(dir.path(), &spec.id)
            .join("auto-additions-paused")
            .exists());
        let mut known = launcher("elhacker");
        known.extend(launcher("underc0de"));
        assert_eq!(
            sync_connected_targets(dir.path(), &[spec], &launcher("underc0de"), &known)
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn disconnect_does_not_adopt_manual_readditions_or_race_client_operations() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let spec = target(path.clone());
        connect_target_locked(dir.path(), &spec, &servers()).unwrap();
        let lock =
            io::locked_file(&dir.path().join("client-connections/operation.lock"), true).unwrap();
        let before = fs::read(&path).unwrap();
        assert!(disconnect_target_locked(dir.path(), &spec, &servers()).is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        drop(lock);
        disconnect_target_locked(dir.path(), &spec, &servers()).unwrap();
        let manual =
            client_config::merge_config(&fs::read(&path).unwrap(), &spec.format, &servers())
                .unwrap()
                .bytes;
        fs::write(&path, &manual).unwrap();
        assert!(disconnect_target_locked(dir.path(), &spec, &servers())
            .unwrap()
            .removed
            .is_empty());
        assert_eq!(fs::read(&path).unwrap(), manual);
    }

    #[test]
    fn disconnect_interrupted_receipt_refuses_unknown_external_state() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let spec = target(path.clone());
        connect_target_locked(dir.path(), &spec, &servers()).unwrap();
        let record = latest_record(dir.path(), &spec).unwrap().unwrap();
        io::atomic_json(
            &connection_dir(dir.path(), &spec.id).join("disconnect-pending.json"),
            &PendingDisconnect {
                schema: 1,
                client_id: spec.id.clone(),
                config_path: path.clone(),
                before_hash: Some(record.after_hash),
                after_hash: Some("0".repeat(64)),
                retired_operations: BTreeSet::from([record.operation_id]),
            },
        )
        .unwrap();
        let changed = fs::read_to_string(&path)
            .unwrap()
            .replace("--mcp", "--user-change");
        fs::write(&path, &changed).unwrap();
        assert!(disconnect_target_locked(dir.path(), &spec, &servers()).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), changed);
    }

    #[test]
    fn automatic_additions_preserve_prior_selection_external_edits_and_legacy_receipts() {
        let formats = [
            (ConfigFormat::Json { server_key: "mcpServers".into(), vscode: false }, "{\"theme\":\"custom\",\"mcpServers\":{\"personal\":{\"command\":\"keep-original\"}}}\n"),
            (ConfigFormat::Jsonc { server_key: "servers".into(), vscode: true }, "{\r\n // personal preferences\r\n \"theme\":\"custom\",\r\n \"servers\":{\"personal\":{\"command\":\"keep-original\"},},\r\n}\r\n"),
            (ConfigFormat::JsonComments { server_key: "mcpServers".into(), vscode: false }, "{\n // personal preferences\n \"theme\":\"custom\",\n \"mcpServers\":{\"personal\":{\"command\":\"keep-original\"}}\n}\n"),
            (ConfigFormat::Toml, "# personal preferences\r\nmodel = 'custom'\r\n[mcp_servers.personal]\r\ncommand = 'keep-original'\r\n"),
        ];
        for (format, original) in formats {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("client-config");
            fs::write(&path, original).unwrap();
            let mut spec = target(path.clone());
            spec.format = format;
            connect_target_locked(dir.path(), &spec, &servers()).unwrap();
            let receipt: Value = serde_json::from_slice(
                &fs::read(connection_dir(dir.path(), &spec.id).join("latest.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(receipt["schema"], 1);
            // Existing v0.3.0 receipts remain sufficient and readable; no new
            // receipt fields or configuration rewrite migration are introduced.
            assert_eq!(receipt.as_object().unwrap().len(), 10);
            let changed = String::from_utf8(fs::read(&path).unwrap())
                .unwrap()
                .replace("custom", "external-edit");
            fs::write(&path, changed).unwrap();
            let before = fs::read(&path).unwrap();
            let mut known = servers();
            known.extend(launcher("elhacker"));
            known.extend(launcher("underc0de")); // Already installed, never selected.
            let outcomes = sync_connected_targets(
                dir.path(),
                std::slice::from_ref(&spec),
                &launcher("elhacker"),
                &known,
            )
            .unwrap();
            assert_eq!(outcomes.len(), 1);
            assert_eq!(
                outcomes[0].result.as_ref().unwrap().added,
                ["xim3k-elhacker"]
            );
            // The updated file's exact pre-auto-add bytes are its Undo backup.
            let stored = outcomes[0]
                .result
                .as_ref()
                .unwrap()
                .backup_path
                .as_ref()
                .unwrap();
            assert_eq!(decode_backup(&fs::read(stored).unwrap()).unwrap(), before);
            let text = fs::read_to_string(&path).unwrap();
            assert!(text.contains("external-edit"));
            assert!(text.contains("keep-original"));
            assert!(text.contains("xim3k-reddit"));
            assert!(text.contains("xim3k-elhacker"));
            assert!(!text.contains("xim3k-underc0de"));
            let after = fs::read(&path).unwrap();
            let receipt =
                fs::read(connection_dir(dir.path(), &spec.id).join("latest.json")).unwrap();
            assert!(sync_connected_targets(
                dir.path(),
                std::slice::from_ref(&spec),
                &launcher("elhacker"),
                &known
            )
            .unwrap()
            .is_empty());
            assert_eq!(fs::read(&path).unwrap(), after);
            assert_eq!(
                fs::read(connection_dir(dir.path(), &spec.id).join("latest.json")).unwrap(),
                receipt
            );
            undo_target(dir.path(), &spec).unwrap();
            assert_eq!(fs::read(&path).unwrap(), before);
            assert!(
                sync_connected_targets(dir.path(), &[spec], &launcher("underc0de"), &known)
                    .unwrap()
                    .is_empty()
            );
            assert_eq!(fs::read(&path).unwrap(), before);
        }
    }

    #[test]
    fn automatic_additions_never_enroll_an_unconnected_client() {
        let dir = tempfile::tempdir().unwrap();
        let enrolled_path = dir.path().join("enrolled.json");
        let other_path = dir.path().join("never-connected.json");
        fs::write(&enrolled_path, b"{}").unwrap();
        fs::write(&other_path, b"{\"personal\":true}").unwrap();
        let enrolled = target(enrolled_path.clone());
        let mut other = target(other_path.clone());
        other.id = "unconnected-client".into();
        connect_target_locked(dir.path(), &enrolled, &servers()).unwrap();
        let mut known = servers();
        known.extend(launcher("elhacker"));
        let outcomes = sync_connected_targets(
            dir.path(),
            &[enrolled, other],
            &launcher("elhacker"),
            &known,
        )
        .unwrap();
        assert_eq!(outcomes.len(), 1);
        assert_eq!(fs::read(&other_path).unwrap(), b"{\"personal\":true}");
        assert!(!connection_dir(dir.path(), "unconnected-client").exists());
    }

    #[test]
    fn removed_moved_or_edited_connections_are_never_implicitly_recreated() {
        for change in [
            "missing",
            "moved",
            "removed-anchor",
            "changed-anchor",
            "new-executable",
            "corrupt-receipt",
            "malformed-config",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("client.json");
            fs::write(&path, b"{}").unwrap();
            let mut spec = target(path.clone());
            connect_target_locked(dir.path(), &spec, &servers()).unwrap();
            let mut known = servers();
            known.extend(launcher("elhacker"));
            match change {
                "missing" => fs::remove_file(&path).unwrap(),
                "moved" => {
                    spec.config_path = dir.path().join("moved.json");
                    fs::write(&spec.config_path, b"{\"personal\":true}").unwrap();
                }
                "removed-anchor" => fs::write(&path, b"{\"personal\":true}").unwrap(),
                "changed-anchor" => fs::write(
                    &path,
                    b"{\"mcpServers\":{\"xim3k-reddit\":{\"command\":\"personal-launcher\"}}}",
                )
                .unwrap(),
                "new-executable" => {
                    known.get_mut("xim3k-reddit").unwrap()["command"] =
                        Value::String("different-hub-location".into());
                    let changed = fs::read_to_string(&path).unwrap().replacen(
                        '{',
                        "{\"new-personal-setting\":true,",
                        1,
                    );
                    fs::write(&path, changed).unwrap();
                }
                "corrupt-receipt" => fs::write(
                    connection_dir(dir.path(), &spec.id).join("latest.json"),
                    b"not-json",
                )
                .unwrap(),
                "malformed-config" => fs::write(&path, b"{invalid json: private-fixture}").unwrap(),
                _ => unreachable!(),
            }
            let original = fs::read(&path).ok();
            let destination = fs::read(&spec.config_path).ok();
            let receipt =
                fs::read(connection_dir(dir.path(), &spec.id).join("latest.json")).unwrap();
            let outcomes = sync_connected_targets(
                dir.path(),
                std::slice::from_ref(&spec),
                &launcher("elhacker"),
                &known,
            )
            .unwrap();
            assert_eq!(outcomes.len(), 1, "{change}");
            assert!(outcomes[0].result.is_err(), "{change}");
            let message = outcomes[0].result.as_ref().err().unwrap();
            assert!(!message.contains("private-fixture"));
            assert!(!message.contains(&dir.path().to_string_lossy().to_string()));
            assert_eq!(fs::read(&path).ok(), original, "{change}");
            assert_eq!(fs::read(&spec.config_path).ok(), destination, "{change}");
            assert_eq!(
                fs::read(connection_dir(dir.path(), &spec.id).join("latest.json")).unwrap(),
                receipt,
                "{change}"
            );
        }
    }

    #[test]
    fn automatic_addition_keeps_a_conflicting_new_name_and_its_receipt_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(
            &path,
            b"{\"mcpServers\":{\"xim3k-elhacker\":{\"command\":\"personal-launcher\"}}}",
        )
        .unwrap();
        let spec = target(path.clone());
        connect_target_locked(dir.path(), &spec, &servers()).unwrap();
        let before = fs::read(&path).unwrap();
        let receipt = fs::read(connection_dir(dir.path(), &spec.id).join("latest.json")).unwrap();
        let mut known = servers();
        known.extend(launcher("elhacker"));
        let outcomes = sync_connected_targets(
            dir.path(),
            std::slice::from_ref(&spec),
            &launcher("elhacker"),
            &known,
        )
        .unwrap();
        assert_eq!(outcomes.len(), 1);
        let result = outcomes[0].result.as_ref().unwrap();
        assert!(result.added.is_empty());
        assert_eq!(result.conflicts, ["xim3k-elhacker"]);
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(
            fs::read(connection_dir(dir.path(), &spec.id).join("latest.json")).unwrap(),
            receipt
        );
    }

    #[test]
    fn unchanged_legacy_receipt_allows_moved_hub_without_rewriting_old_launchers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{\"personal\":true}").unwrap();
        let spec = target(path.clone());
        connect_target_locked(dir.path(), &spec, &servers()).unwrap();
        let original: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let mut known = servers();
        known.extend(launcher("elhacker"));
        for server in known.values_mut() {
            server["command"] = Value::String("new-hub-executable".into());
        }
        let addition = Map::from_iter([("xim3k-elhacker".into(), known["xim3k-elhacker"].clone())]);
        let outcomes = sync_connected_targets(dir.path(), &[spec], &addition, &known).unwrap();
        assert_eq!(outcomes.len(), 1);
        assert_eq!(
            outcomes[0].result.as_ref().unwrap().added,
            ["xim3k-elhacker"]
        );
        let updated: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            updated["mcpServers"]["xim3k-reddit"],
            original["mcpServers"]["xim3k-reddit"]
        );
        assert_eq!(
            updated["mcpServers"]["xim3k-elhacker"]["command"],
            "new-hub-executable"
        );
        assert_eq!(updated["personal"], true);
    }

    #[test]
    fn concurrent_installs_queue_config_commits_without_losing_either_addition() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{\"personal\":\"kept\"}").unwrap();
        connect_target_locked(dir.path(), &target(path.clone()), &servers()).unwrap();
        let mut known = servers();
        known.extend(launcher("elhacker"));
        known.extend(launcher("underc0de"));
        let ready = std::sync::Arc::new(std::sync::Barrier::new(3));
        let mut workers = Vec::new();
        for id in ["elhacker", "underc0de"] {
            let root = dir.path().to_path_buf();
            let path = path.clone();
            let known = known.clone();
            let ready = ready.clone();
            workers.push(std::thread::spawn(move || {
                ready.wait();
                sync_connected_targets(&root, &[target(path)], &launcher(id), &known)
            }));
        }
        ready.wait();
        for worker in workers {
            let outcomes = worker.join().unwrap().unwrap();
            assert_eq!(outcomes.len(), 1);
            assert_eq!(outcomes[0].result.as_ref().unwrap().added.len(), 1);
        }
        let spec = target(path.clone());
        let verified = merge(&spec, &snapshot(&path).unwrap(), &known).unwrap();
        assert_eq!(verified.unchanged.len(), 3);
        assert!(verified.added.is_empty());
        assert!(fs::read_to_string(&path)
            .unwrap()
            .contains("\"personal\":\"kept\""));
        undo_target(dir.path(), &spec).unwrap();
        assert!(
            sync_connected_targets(dir.path(), &[spec], &launcher("elhacker"), &known)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn automatic_additions_leave_undetected_clients_and_failed_peers_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let mut targets = Vec::new();
        let mut known = servers();
        known.extend(launcher("elhacker"));
        for id in ["undetected", "malformed", "working"] {
            let path = dir.path().join(format!("{id}.json"));
            fs::write(&path, b"{}").unwrap();
            let mut spec = target(path.clone());
            spec.id = id.into();
            connect_target_locked(dir.path(), &spec, &servers()).unwrap();
            match id {
                "undetected" => spec.evidence.clear(),
                "malformed" => fs::write(&path, b"{invalid: personal-fixture}").unwrap(),
                _ => (),
            }
            targets.push(spec);
        }
        let before = fs::read(&targets[0].config_path).unwrap();
        let outcomes =
            sync_connected_targets(dir.path(), &targets, &launcher("elhacker"), &known).unwrap();
        assert_eq!(outcomes.len(), 3);
        assert!(outcomes[0].result.is_err());
        assert!(outcomes[1].result.is_err());
        assert_eq!(
            outcomes[2].result.as_ref().unwrap().added,
            ["xim3k-elhacker"]
        );
        assert_eq!(fs::read(&targets[0].config_path).unwrap(), before);
        assert_eq!(
            fs::read(&targets[1].config_path).unwrap(),
            b"{invalid: personal-fixture}"
        );
    }
    #[test]
    fn encrypted_backup_undo_and_idempotent_connect_preserve_every_original_byte() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        let original = b"\xef\xbb\xbf{\r\n // personal settings\r\n \"theme\":\"dark\", \"token\":\"private-fixture\",\r\n \"mcpServers\":{\"existing\":{\"command\":\"keep me\"}}\r\n}\r\n";
        fs::write(&path, original).unwrap();
        let spec = target(path.clone());
        let result = connect_target(dir.path(), &spec, &servers()).unwrap();
        assert_eq!(result.added, ["xim3k-reddit"]);
        let after = fs::read(&path).unwrap();
        let backup = fs::read(result.backup_path.unwrap()).unwrap();
        #[cfg(windows)]
        assert!(!String::from_utf8_lossy(&backup).contains("private-fixture"));
        assert_eq!(decode_backup(&backup).unwrap(), original);
        let repeated = connect_target(dir.path(), &spec, &servers()).unwrap();
        assert!(repeated.added.is_empty());
        assert_eq!(fs::read(&path).unwrap(), after);
        undo_target(dir.path(), &spec).unwrap();
        assert_eq!(fs::read(&path).unwrap(), original);
    }
    #[test]
    fn undo_refuses_external_edits_and_keeps_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{\"mcpServers\":{}}").unwrap();
        let spec = target(path.clone());
        let result = connect_target(dir.path(), &spec, &servers()).unwrap();
        let external = b"{\"new_external_setting\":true}";
        fs::write(&path, external).unwrap();
        assert!(undo_target(dir.path(), &spec).is_err());
        assert_eq!(fs::read(&path).unwrap(), external);
        assert!(Path::new(&result.backup_path.unwrap()).exists());
    }
    #[test]
    fn malformed_config_is_never_backed_up_or_changed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        let invalid = b"{bad: private-fixture}";
        fs::write(&path, invalid).unwrap();
        assert!(connect_target(dir.path(), &target(path.clone()), &servers()).is_err());
        assert_eq!(fs::read(&path).unwrap(), invalid);
        assert!(!dir.path().join("client-connections").exists());
    }
    #[test]
    fn existing_empty_json_is_refused_without_creating_a_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"").unwrap();
        assert!(connect_target(dir.path(), &target(path.clone()), &servers()).is_err());
        assert!(fs::read(&path).unwrap().is_empty());
        assert!(!dir.path().join("client-connections").exists());
    }
    #[test]
    fn partial_replace_failure_restores_original_and_preserves_recovery_data() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        let original = b"{\"personal\":\"keep me\"}";
        fs::write(&path, original).unwrap();
        let before = snapshot(&path).unwrap();
        let result = commit_config_using(
            &path,
            &before,
            b"{\"ours\":true}",
            || {},
            |_temp, target, _, backup| {
                fs::rename(target, backup).unwrap();
                Err("Injected ReplaceFile partial failure".into())
            },
        );
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
    }
    #[test]
    fn atomic_external_replacement_is_restored_from_the_os_captured_original() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{}").unwrap();
        let before = snapshot(&path).unwrap();
        let external = b"{\"latest external edit\":true}";
        let result = commit_config_using(
            &path,
            &before,
            b"{\"ours\":true}",
            || {},
            |temp, destination, existed, backup| {
                let external_file = dir.path().join("external.json");
                fs::write(&external_file, external).unwrap();
                let intermediate = dir.path().join("external-replaced.json");
                replace_config(&external_file, destination, true, &intermediate).unwrap();
                replace_config(temp, destination, existed, backup)
            },
        );
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), external);
    }
    #[cfg(windows)]
    #[test]
    fn windows_preserves_ntfs_alternate_data_streams() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{}").unwrap();
        let stream = PathBuf::from(format!("{}:personal-notes", path.display()));
        fs::write(&stream, b"keep alternate stream").unwrap();
        let spec = target(path.clone());
        connect_target(dir.path(), &spec, &servers()).unwrap();
        assert_eq!(fs::read(&stream).unwrap(), b"keep alternate stream");
        undo_target(dir.path(), &spec).unwrap();
        assert_eq!(fs::read(&stream).unwrap(), b"keep alternate stream");
        connect_target(dir.path(), &spec, &servers()).unwrap();
        disconnect_target_locked(dir.path(), &spec, &servers()).unwrap();
        assert_eq!(fs::read(&stream).unwrap(), b"keep alternate stream");
    }
    #[cfg(windows)]
    #[test]
    fn in_place_external_writer_blocks_connection_without_touching_config() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{}").unwrap();
        let _writer = OpenOptions::new().write(true).open(&path).unwrap();
        assert!(connect_target(dir.path(), &target(path.clone()), &servers()).is_err());
        assert_eq!(fs::read(path).unwrap(), b"{}");
    }
    #[cfg(windows)]
    #[test]
    fn restrictive_windows_dacl_survives_connect_and_undo() {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Security::{
            GetFileSecurityW, GetSecurityDescriptorDacl, DACL_SECURITY_INFORMATION,
        };
        fn dacl(path: &Path) -> (bool, Vec<u8>) {
            let name = path
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect::<Vec<_>>();
            let mut size = 0;
            unsafe {
                GetFileSecurityW(
                    name.as_ptr(),
                    DACL_SECURITY_INFORMATION,
                    std::ptr::null_mut(),
                    0,
                    &mut size,
                );
            }
            assert!(size > 0);
            let mut bytes = vec![0; size as usize];
            assert_ne!(
                unsafe {
                    GetFileSecurityW(
                        name.as_ptr(),
                        DACL_SECURITY_INFORMATION,
                        bytes.as_mut_ptr() as _,
                        size,
                        &mut size,
                    )
                },
                0
            );
            let mut present = 0;
            let mut defaulted = 0;
            let mut acl = std::ptr::null_mut();
            assert_ne!(
                unsafe {
                    GetSecurityDescriptorDacl(
                        bytes.as_ptr() as _,
                        &mut present,
                        &mut acl,
                        &mut defaulted,
                    )
                },
                0
            );
            assert_ne!(present, 0);
            assert!(!acl.is_null());
            // Compare actual ACEs and inheritance protection. Windows may set
            // SE_DACL_AUTO_INHERITED while merging an otherwise identical DACL.
            let protected = u16::from_le_bytes([bytes[2], bytes[3]]) & 0x1000 != 0;
            (
                protected,
                unsafe { std::slice::from_raw_parts(acl as *const u8, (*acl).AclSize as usize) }
                    .to_vec(),
            )
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("private.json");
        write_private_new(&path, b"{}").unwrap();
        let before = dacl(&path);
        let spec = target(path.clone());
        connect_target(dir.path(), &spec, &servers()).unwrap();
        assert_eq!(dacl(&path), before);
        undo_target(dir.path(), &spec).unwrap();
        assert_eq!(dacl(&path), before);
        connect_target(dir.path(), &spec, &servers()).unwrap();
        disconnect_target_locked(dir.path(), &spec, &servers()).unwrap();
        assert_eq!(dacl(&path), before);
    }
    #[test]
    fn conflict_keeps_existing_entry_while_adding_nonconflicting_server() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(
            &path,
            b"{\"mcpServers\":{\"xim3k-reddit\":{\"command\":\"my-own-launcher\"}}}",
        )
        .unwrap();
        let mut requested = servers();
        requested.insert(
            "xim3k-elhacker".into(),
            serde_json::json!({"command":"test","args":["--mcp","elhacker"]}),
        );
        let result = connect_target(dir.path(), &target(path.clone()), &requested).unwrap();
        assert_eq!(result.conflicts, ["xim3k-reddit"]);
        assert_eq!(result.added, ["xim3k-elhacker"]);
        assert!(result
            .message
            .contains("conflicting server name was kept unchanged"));
        let value: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(
            value["mcpServers"]["xim3k-reddit"]["command"],
            "my-own-launcher"
        );
    }
    #[test]
    fn incremental_installs_connect_additively_and_undo_only_the_latest_addition() {
        let formats = [
            (
                ConfigFormat::Json { server_key: "mcpServers".into(), vscode: false },
                "{\"theme\":\"custom\",\"mcpServers\":{\"personal\":{\"command\":\"keep-original\"}}}\n",
            ),
            (
                ConfigFormat::Jsonc { server_key: "servers".into(), vscode: true },
                "{\r\n // personal preferences\r\n \"theme\":\"custom\",\r\n \"servers\":{\"personal\":{\"command\":\"keep-original\"},},\r\n}\r\n",
            ),
            (
                ConfigFormat::Toml,
                "# personal preferences\r\nmodel = 'custom'\r\n[mcp_servers.personal]\r\ncommand = 'keep-original'\r\n",
            ),
        ];
        for (format, original) in formats {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("client-config");
            fs::write(&path, original).unwrap();
            let mut spec = target(path.clone());
            spec.format = format;
            let first = servers();
            let first_result = connect_target_locked(dir.path(), &spec, &first).unwrap();
            assert_eq!(first_result.added, ["xim3k-reddit"]);
            // The user edits an unrelated preference between installations.
            let changed = String::from_utf8(fs::read(&path).unwrap())
                .unwrap()
                .replace("custom", "external-edit");
            fs::write(&path, changed.as_bytes()).unwrap();
            let before_second = fs::read(&path).unwrap();
            let mut second_only = Map::new();
            second_only.insert(
                "xim3k-elhacker".into(),
                serde_json::json!({"command":"hub-launcher","args":["--mcp","elhacker"]}),
            );
            let second = connect_target_locked(dir.path(), &spec, &second_only).unwrap();
            assert_eq!(second.added, ["xim3k-elhacker"]);
            let mut combined = first.clone();
            combined.extend(second_only);
            let after_second = fs::read(&path).unwrap();
            let parsed = merge(&spec, &snapshot(&path).unwrap(), &combined).unwrap();
            assert_eq!(parsed.unchanged.len(), 2);
            assert!(parsed.conflicts.is_empty());
            let text = String::from_utf8(after_second.clone()).unwrap();
            assert!(text.contains("external-edit"));
            assert!(text.contains("keep-original"));
            assert_eq!(parsed.bytes, after_second);
            let receipt_before_repeat =
                fs::read(connection_dir(dir.path(), &spec.id).join("latest.json")).unwrap();
            let repeated = connect_target_locked(dir.path(), &spec, &combined).unwrap();
            assert!(repeated.added.is_empty());
            assert!(repeated.operation_id.is_none());
            assert_eq!(repeated.unchanged.len(), 2);
            assert_eq!(fs::read(&path).unwrap(), after_second);
            assert_eq!(
                fs::read(connection_dir(dir.path(), &spec.id).join("latest.json")).unwrap(),
                receipt_before_repeat
            );
            undo_target(dir.path(), &spec).unwrap();
            assert_eq!(fs::read(&path).unwrap(), before_second);
            let remaining = merge(&spec, &snapshot(&path).unwrap(), &combined).unwrap();
            assert_eq!(remaining.unchanged, ["xim3k-reddit"]);
            assert_eq!(remaining.added, ["xim3k-elhacker"]);
        }
    }
    #[test]
    fn competing_client_write_is_refused_without_changing_config_or_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        fs::write(&path, b"{}").unwrap();
        let spec = target(path.clone());
        let lock = io::locked_file(
            &dir.path().join("client-connections").join("operation.lock"),
            true,
        )
        .unwrap();
        let error = connect_target_locked(dir.path(), &spec, &servers())
            .err()
            .unwrap();
        assert!(error.contains("Another operation"));
        assert_eq!(fs::read(&path).unwrap(), b"{}");
        assert!(!connection_dir(dir.path(), &spec.id)
            .join("latest.json")
            .exists());
        drop(lock);
        assert!(connect_target_locked(dir.path(), &spec, &servers()).is_ok());
    }
    #[test]
    fn conflict_only_result_reports_attention_without_claiming_configuration_is_current() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.json");
        let original = b"{\"mcpServers\":{\"xim3k-reddit\":{\"command\":\"personal-launcher\"}}}";
        fs::write(&path, original).unwrap();
        let result = connect_target(dir.path(), &target(path.clone()), &servers()).unwrap();
        assert!(result.added.is_empty());
        assert_eq!(result.conflicts, ["xim3k-reddit"]);
        assert!(result.message.contains("conflict"));
        assert!(!result
            .message
            .contains("No configuration changes were needed"));
        assert_eq!(fs::read(&path).unwrap(), original);
    }
    #[test]
    fn concurrent_change_aborts_before_atomic_replace() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        fs::write(&path, b"{}").unwrap();
        let original = snapshot(&path).unwrap();
        let changed = b"{\"external\":true}";
        let outcome = commit_config_before(&path, &original, b"{\"ours\":true}", || {
            fs::write(&path, changed).unwrap()
        });
        assert!(outcome.is_err());
        assert_eq!(fs::read(&path).unwrap(), changed);
    }
    #[test]
    fn new_configuration_can_be_undone_to_absence() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("client.json");
        let spec = target(path.clone());
        connect_target(dir.path(), &spec, &servers()).unwrap();
        assert!(path.exists());
        undo_target(dir.path(), &spec).unwrap();
        assert!(!path.exists());
    }
    #[test]
    fn hardlinks_and_readonly_configs_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let link = dir.path().join("linked.json");
        fs::write(&path, b"{}").unwrap();
        fs::hard_link(&path, &link).unwrap();
        assert!(snapshot(&path).is_err());
        fs::remove_file(link).unwrap();
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&path, permissions).unwrap();
        assert!(snapshot(&path).is_err());
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        fs::set_permissions(&path, permissions).unwrap();
    }
}
