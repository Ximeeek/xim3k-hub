use crate::{
    catalog::{self, CatalogEntry, ConfigField, Manifest},
    health, io,
    runtime::{self, RuntimeInfo},
};
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

fn timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    pub auto_update: bool,
}
impl Default for Preferences {
    fn default() -> Self {
        Self { auto_update: true }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub id: String,
    pub timestamp: u64,
    pub kind: String,
    pub message: String,
    pub mcp_id: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Revision {
    pub commit: String,
    pub version: String,
    pub installed_at: u64,
    pub tool_count: usize,
    pub node_path: String,
    pub source_sha256: String,
    pub manifest: Manifest,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<crate::setup::SetupSpec>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Installation {
    pub current: Revision,
    pub previous: Option<Revision>,
    #[serde(default)]
    pub blocked_commit: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct RemoteRevision {
    pub commit: String,
    #[serde(default)]
    pub etag: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub schema_version: u32,
    pub preferences: Preferences,
    pub installed: BTreeMap<String, Installation>,
    pub latest: BTreeMap<String, RemoteRevision>,
    pub errors: BTreeMap<String, String>,
    #[serde(default)]
    pub source_errors: BTreeMap<String, String>,
    pub activity: Vec<Activity>,
    pub last_checked: Option<u64>,
}
impl Default for State {
    fn default() -> Self {
        Self {
            schema_version: 1,
            preferences: Preferences::default(),
            installed: BTreeMap::new(),
            latest: BTreeMap::new(),
            errors: BTreeMap::new(),
            source_errors: BTreeMap::new(),
            activity: Vec::new(),
            last_checked: None,
        }
    }
}
impl State {
    fn add_activity(&mut self, id: Option<&str>, kind: &str, message: String) {
        self.activity.insert(
            0,
            Activity {
                id: uuid::Uuid::new_v4().to_string(),
                timestamp: timestamp(),
                kind: kind.into(),
                message,
                mcp_id: id.map(str::to_owned),
            },
        );
        self.activity.truncate(100);
    }
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpView {
    pub id: String,
    pub name: String,
    pub repository: String,
    pub description: String,
    pub category: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub maturity: Option<String>,
    pub tags: Vec<String>,
    pub transport: String,
    pub installed: bool,
    pub installed_version: Option<String>,
    pub installed_commit: Option<String>,
    pub latest_commit: Option<String>,
    pub update_available: bool,
    pub installed_at: Option<u64>,
    pub tool_count: Option<usize>,
    pub previous_commit: Option<String>,
    pub can_rollback: bool,
    pub config_fields: Vec<ConfigField>,
    pub setup: Option<crate::setup::SetupSpec>,
    pub error: Option<String>,
    /// "github" (downloaded and managed here) or "system" (already on disk).
    pub source: &'static str,
    /// System sources only: "ready" when the launcher exists, else "missing".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_status: Option<&'static str>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Dashboard {
    pub catalog: Vec<McpView>,
    pub preferences: Preferences,
    pub runtime: RuntimeInfo,
    pub activity: Vec<Activity>,
    pub busy: Vec<BusyOperation>,
    pub last_checked: Option<u64>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
pub enum BusyOperation {
    Other(String),
    Installation(crate::install_jobs::JobView),
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub id: String,
    pub stage: String,
    pub message: String,
    pub percent: Option<u8>,
    pub operation_id: Option<String>,
    pub cancellable: bool,
}
type Reporter = Arc<dyn Fn(Progress) + Send + Sync>;
#[derive(Clone, Copy)]
enum InstallMode<'a> {
    Explicit,
    Automatic(&'a str),
}
impl InstallMode<'_> {
    fn applicable(self, state: &State, id: &str) -> bool {
        match self {
            Self::Explicit => true,
            Self::Automatic(candidate) => {
                state.preferences.auto_update
                    && state
                        .installed
                        .get(id)
                        .zip(state.latest.get(id))
                        .map(|(installation, remote)| {
                            remote.commit == candidate && should_auto_update(installation, remote)
                        })
                        .unwrap_or(false)
            }
        }
    }
}
#[derive(Clone)]
pub struct Manager {
    pub root: PathBuf,
    pub client: Client,
    busy: Arc<Mutex<Vec<String>>>,
    runtime: Arc<Mutex<RuntimeInfo>>,
    reporter: Arc<Mutex<Option<Reporter>>>,
    install_jobs: crate::install_jobs::InstallJobs,
    /// Roblox Studio's launcher location; a field so tests can point elsewhere.
    studio_launcher: Option<PathBuf>,
}
struct BusyGuard {
    busy: Arc<Mutex<Vec<String>>>,
    id: String,
    _operation: fs::File,
}
impl Drop for BusyGuard {
    fn drop(&mut self) {
        if let Ok(mut busy) = self.busy.lock() {
            busy.retain(|s| s != &self.id);
        }
    }
}

impl Manager {
    pub fn new() -> Result<Self, String> {
        let root = if let Some(path) = std::env::var_os("XIM3K_HUB_DATA_DIR") {
            let path = PathBuf::from(path);
            if !path.is_absolute() || path.parent().is_none() {
                return Err("XIM3K_HUB_DATA_DIR must be an absolute, dedicated directory.".into());
            }
            path
        } else {
            dirs::data_local_dir()
                .ok_or("Cannot find application data directory")?
                .join("xim3k-hub")
        };
        fs::create_dir_all(&root).map_err(|e| format!("Cannot create application storage: {e}"))?;
        let available = runtime::discover(&root);
        Ok(Self {
            root,
            client: io::http_client()?,
            busy: Default::default(),
            install_jobs: Default::default(),
            runtime: Arc::new(Mutex::new(available)),
            reporter: Default::default(),
            studio_launcher: catalog::studio_launcher(),
        })
    }
    /// The launcher file if this system source is present on this computer.
    fn system_launcher(&self, id: &str) -> Option<&Path> {
        self.studio_launcher
            .as_deref()
            .filter(|p| id == catalog::ROBLOX_STUDIO && p.is_file())
    }
    pub fn set_reporter(&self, reporter: Reporter) {
        if let Ok(mut value) = self.reporter.lock() {
            *value = Some(reporter);
        }
    }
    fn progress(&self, id: &str, stage: &str, message: &str, percent: u8) {
        let job = self.install_jobs.progress(id, stage);
        if let Ok(reporter) = self.reporter.lock() {
            if let Some(reporter) = reporter.as_ref() {
                reporter(Progress {
                    id: id.into(),
                    stage: stage.into(),
                    message: message.into(),
                    percent: Some(percent),
                    operation_id: job.as_ref().map(|job| job.operation_id.clone()),
                    cancellable: job.is_some_and(|job| job.cancellable),
                });
            }
        }
    }
    pub fn read_state(&self) -> Result<State, String> {
        let path = self.root.join("state.json");
        if !path.exists() {
            return Ok(State::default());
        }
        let bytes = fs::read(&path).map_err(|e| e.to_string())?;
        if bytes.len() > 4 * 1024 * 1024 {
            return Err("Saved hub state exceeds its size limit.".into());
        }
        let mut state: State = serde_json::from_slice(&bytes).map_err(|e| {
            format!("Saved hub state is damaged; no installations have been changed. {e}")
        })?;
        if state.schema_version != 1 {
            return Err("Saved hub state requires a newer hub.".into());
        }
        // Old versions mixed lookup failures with installation failures. Migrate
        // only the exact legacy rate-limit error; leave real package errors alone.
        let limited = state
            .errors
            .iter()
            .filter(|(_, error)| {
                error.as_str() ==
            "GitHub API rate limit reached. Try again later; installed servers keep working."
            })
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in limited {
            if let Some(error) = state.errors.remove(&id) {
                state.source_errors.entry(id).or_insert(error);
            }
        }
        // Older hubs persisted arbitrary package-manager output in errors and
        // activity. Suppress it on read; the next normal save removes it on disk.
        for message in state.errors.values_mut().chain(
            state
                .activity
                .iter_mut()
                .map(|activity| &mut activity.message),
        ) {
            if message.contains("Installation process failed (") {
                *message = "An installation process failed. Its output is withheld for privacy. Retry using the current hub.".into();
            }
        }
        Ok(state)
    }
    fn save(&self, state: &State) -> Result<(), String> {
        io::atomic_json(&self.root.join("state.json"), state)
    }
    fn write_lock(&self) -> Result<fs::File, String> {
        io::locked_file_wait(
            &self.root.join("operation.lock"),
            true,
            Duration::from_secs(10),
        )
    }
    fn busy_guard(&self, id: &str) -> Result<BusyGuard, String> {
        let mut busy = self.busy.lock().map_err(|_| "Operation lock failed")?;
        if busy.iter().any(|current| current == id) {
            return Err("This MCP already has an operation in progress.".into());
        }
        let operation = io::locked_file(
            &self
                .root
                .join("locks/operations")
                .join(format!("{id}.lock")),
            true,
        )?;
        busy.push(id.into());
        Ok(BusyGuard {
            busy: self.busy.clone(),
            id: id.into(),
            _operation: operation,
        })
    }
    pub fn dashboard(&self) -> Result<Dashboard, String> {
        let state = self.read_state()?;
        let catalog=catalog::catalog().into_iter().map(|e|{
            let installed=state.installed.get(e.id);let current=installed.map(|i|&i.current);let latest=state.latest.get(e.id);let previous=installed.and_then(|i|i.previous.as_ref());
            McpView{id:e.id.into(),name:e.name.into(),repository:format!("https://github.com/Ximeeek/{}",e.repo),description:e.description.into(),category:"hacking-mcp".into(),maturity:(e.id == "stackoverflow").then(|| "development".into()),tags:e.tags.iter().map(|s|s.to_string()).collect(),transport:"stdio".into(),installed:current.is_some(),installed_version:current.map(|r|r.version.clone()),installed_commit:current.map(|r|r.commit.clone()),latest_commit:latest.map(|r|r.commit.clone()),update_available:matches!((current,latest),(Some(a),Some(b))if a.commit!=b.commit),installed_at:current.map(|r|r.installed_at),tool_count:current.map(|r|r.tool_count),previous_commit:previous.map(|r|r.commit.clone()),can_rollback:previous.is_some(),config_fields:current.and_then(|r|r.setup.as_ref()).map(|s|s.fields.clone()).or_else(||crate::setup::legacy(&e).map(|s|s.fields)).unwrap_or_else(||catalog::config_fields(&e)),setup:current.and_then(|r|r.setup.clone()).or_else(||crate::setup::legacy(&e)),error:state.errors.get(e.id).or_else(||state.source_errors.get(e.id)).cloned(),source:"github",system_status:None}
        }).chain(catalog::SYSTEM_SOURCES.iter().map(|s| {
            let ready = self.system_launcher(s.id).is_some();
            McpView {
                id: s.id.into(),
                name: s.name.into(),
                repository: s.repository.into(),
                description: s.description.into(),
                category: s.category.into(),
                maturity: None,
                tags: s.tags.iter().map(|t| t.to_string()).collect(),
                transport: "stdio".into(),
                installed: ready,
                installed_version: None,
                installed_commit: None,
                latest_commit: None,
                update_available: false,
                installed_at: None,
                tool_count: None,
                previous_commit: None,
                can_rollback: false,
                config_fields: Vec::new(),
                setup: None,
                error: None,
                source: "system",
                system_status: Some(if ready { "ready" } else { "missing" }),
            }
        })).collect();
        Ok(Dashboard {
            catalog,
            preferences: state.preferences,
            runtime: self
                .runtime
                .lock()
                .map_err(|_| "Runtime lock failed")?
                .clone(),
            activity: state.activity,
            busy: self
                .busy
                .lock()
                .map_err(|_| "Operation lock failed")?
                .iter()
                .map(|id| {
                    self.install_jobs.view(id).map_or_else(
                        || BusyOperation::Other(id.clone()),
                        BusyOperation::Installation,
                    )
                })
                .collect(),
            last_checked: state.last_checked,
        })
    }
    pub fn mcp_usage(&self) -> Result<Vec<crate::mcp_usage::UsageView>, String> {
        let state = self.read_state()?;
        catalog::source_ids()
            .map(|id| {
                let mut commits = std::collections::BTreeSet::new();
                if let Some(installation) = state.installed.get(id) {
                    commits.insert(installation.current.commit.clone());
                    if let Some(previous) = &installation.previous {
                        commits.insert(previous.commit.clone());
                    }
                }
                // Retained revisions can still have old clients attached.
                let locks = self.root.join("locks").join(id);
                if locks.is_dir() {
                    for file in
                        fs::read_dir(locks).map_err(|_| "Cannot inspect MCP revision leases.")?
                    {
                        let file = file.map_err(|_| "Cannot inspect MCP revision lease.")?;
                        if let Some(commit) = file
                            .path()
                            .file_stem()
                            .and_then(|s| s.to_str())
                            .filter(|s| catalog::valid_commit(s))
                        {
                            commits.insert(commit.into());
                        }
                    }
                }
                crate::mcp_usage::snapshot(&self.root, id, &commits.into_iter().collect::<Vec<_>>())
            })
            .collect()
    }
    fn remote(
        &self,
        e: &CatalogEntry,
        prior: Option<&RemoteRevision>,
    ) -> Result<RemoteRevision, String> {
        crate::repository::resolve(&self.root, &self.client, e, prior)
    }
    pub fn refresh(&self) -> Result<Dashboard, String> {
        self.refresh_with(|entry, prior| self.remote(entry, prior))
    }
    fn refresh_with(
        &self,
        mut resolve: impl FnMut(
            &CatalogEntry,
            Option<&RemoteRevision>,
        ) -> Result<RemoteRevision, String>,
    ) -> Result<Dashboard, String> {
        let entries = catalog::catalog();
        let total = entries.len();
        let mut successful = 0;
        let mut first_failure = None;
        {
            let _busy = self.busy_guard("catalog")?;
            let snapshot = self.read_state()?;
            let mut results = Vec::new();
            for (index, e) in entries.iter().enumerate() {
                self.progress(
                    "catalog",
                    "checking",
                    "Checking GitHub for updates…",
                    (index * 100 / total.max(1)) as u8,
                );
                let result = resolve(e, snapshot.latest.get(e.id));
                if result.is_ok() {
                    successful += 1;
                } else if first_failure.is_none() {
                    first_failure = result.as_ref().err().cloned();
                }
                results.push((e.id, result));
            }
            // Network requests never own the state lock. Merge against the latest
            // state so a completed install or settings change cannot be overwritten.
            let _lock = self.write_lock()?;
            let mut state = self.read_state()?;
            for (id, result) in results {
                match result {
                    Ok(remote) => {
                        // An install may have resolved a newer revision during
                        // this scan. Do not replace that result with our snapshot.
                        if state.latest.get(id) == snapshot.latest.get(id) {
                            state.latest.insert(id.into(), remote);
                        }
                        if state.source_errors.get(id) == snapshot.source_errors.get(id) {
                            state.source_errors.remove(id);
                        }
                    }
                    Err(err) => {
                        if state.latest.get(id) == snapshot.latest.get(id)
                            && state.source_errors.get(id) == snapshot.source_errors.get(id)
                        {
                            state.source_errors.insert(id.into(), err);
                        }
                    }
                }
            }
            if successful > 0 {
                state.last_checked = Some(timestamp());
            }
            state.add_activity(
                None,
                if successful == total {
                    "check"
                } else {
                    "warning"
                },
                format!("Checked {successful} of {total} repositories for updates."),
            );
            self.save(&state)?;
            self.progress(
                "catalog",
                if first_failure.is_some() {
                    "error"
                } else {
                    "complete"
                },
                "Update check finished.",
                100,
            );
        }
        if let Some(error) = first_failure {
            return Err(format!(
                "Checked {successful} of {total} repositories. {error}"
            ));
        }
        self.dashboard()
    }
    pub fn get_config(&self, id: &str) -> Result<BTreeMap<String, String>, String> {
        // System sources have no settings file, so they read as empty.
        catalog::known_source(id)?;
        let path = self.root.join("config").join(format!("{id}.json"));
        if !path.exists() {
            return Ok(BTreeMap::new());
        }
        let bytes = fs::read(path).map_err(|e| e.to_string())?;
        if bytes.len() > 512 * 1024 {
            return Err("MCP environment configuration exceeds its size limit.".into());
        }
        crate::secrets::decode(&bytes)
    }
    pub fn save_setup(
        &self,
        id: &str,
        profile_id: &str,
        env: BTreeMap<String, String>,
    ) -> Result<Dashboard, String> {
        let entry = catalog::entry(id)?;
        let state = self.read_state()?;
        let spec = state
            .installed
            .get(id)
            .and_then(|r| r.current.setup.clone())
            .or_else(|| crate::setup::legacy(&entry))
            .ok_or("This MCP has no guided setup.")?;
        crate::setup::validate(&spec, &entry)?;
        crate::setup::validate_profile(&spec, profile_id, &env)?;
        self.save_config(id, env)
    }
    pub fn save_config(
        &self,
        id: &str,
        env: BTreeMap<String, String>,
    ) -> Result<Dashboard, String> {
        let entry = catalog::entry(id)?;
        if env.len() > 100 {
            return Err("Too many environment settings.".into());
        }
        for (key, value) in &env {
            if !catalog::allowed_env(&entry, key) || value.len() > 16384 || value.contains('\0') {
                return Err(format!("Invalid environment setting: {key}"));
            }
            if key == "TRANSPORT_TYPE" && value != "stdio" {
                return Err("Hub-managed MCP servers always use stdio transport.".into());
            }
        }
        {
            let _lock = self.write_lock()?;
            let cleaned = env
                .into_iter()
                .filter(|(_, v)| !v.is_empty())
                .collect::<BTreeMap<_, _>>();
            health::effective_env(
                &self.root,
                &entry,
                &catalog::legacy_manifest(&entry),
                &cleaned,
            )?;
            io::atomic_write(
                &self.root.join("config").join(format!("{id}.json")),
                &crate::secrets::encode(&cleaned)?,
            )?;
            let mut state = self.read_state()?;
            state.add_activity(
                Some(id),
                "configuration",
                format!(
                    "Saved {} configuration. New MCP sessions use these settings.",
                    entry.name
                ),
            );
            self.save(&state)?;
        }
        self.dashboard()
    }
    pub fn preferences(&self, preferences: Preferences) -> Result<Dashboard, String> {
        {
            let _lock = self.write_lock()?;
            let mut state = self.read_state()?;
            state.preferences = preferences;
            self.save(&state)?;
        }
        self.dashboard()
    }
    fn revision_dir(&self, id: &str, revision: &Revision) -> Result<PathBuf, String> {
        catalog::entry(id)?;
        if !catalog::valid_commit(&revision.commit) {
            return Err("Saved MCP revision is invalid.".into());
        }
        Ok(self.root.join("packages").join(id).join(&revision.commit))
    }
    fn usage_path(&self, id: &str, commit: &str) -> PathBuf {
        self.root
            .join("locks")
            .join(id)
            .join(format!("{commit}.lock"))
    }
    pub fn cancel_install(
        &self,
        id: &str,
        operation_id: &str,
    ) -> Result<crate::install_jobs::CancelResult, String> {
        catalog::entry(id)?;
        self.install_jobs.cancel(id, operation_id)
    }
    pub fn install(&self, id: &str) -> Result<Dashboard, String> {
        self.install_with_mode(id, InstallMode::Explicit)
    }
    fn install_with_mode(&self, id: &str, mode: InstallMode<'_>) -> Result<Dashboard, String> {
        let entry = catalog::entry(id)?;
        {
            let busy = self.busy_guard(id)?;
            let _job = self.install_jobs.begin(id, &self.root)?;
            let snapshot = self.read_state()?;
            // The scheduler's candidate list can outlive an uninstall, rollback,
            // preference change, or newer refresh. Validate only after owning
            // the same per-MCP lock used by every lifecycle mutation.
            if !mode.applicable(&snapshot, id) {
                drop(busy);
                return self.dashboard();
            }
            self.progress(id, "checking", "Resolving the latest source revision…", 3);
            let mut source_failure = false;
            let outcome: Result<Option<(RemoteRevision, Option<Revision>)>, String> = (|| {
                let remote = self
                    .remote(&entry, snapshot.latest.get(id))
                    .inspect_err(|_| {
                        source_failure = true;
                    })?;
                if matches!(mode, InstallMode::Automatic(_))
                    && !snapshot
                        .installed
                        .get(id)
                        .map(|installation| should_auto_update(installation, &remote))
                        .unwrap_or(false)
                {
                    return Ok(None);
                }
                let revision = self.prepare_install(&entry, &snapshot, &remote)?;
                Ok(Some((remote, revision)))
            })(
            );
            // Activation errors, including a cancellation won between preparation
            // and the atomic commit gate, use the same terminal reporting path.
            let outcome = outcome.and_then(|prepared| match prepared {
                Some((remote, revision)) => self
                    .activate_prepared(&entry, remote, revision, mode)
                    .map(Some),
                None => {
                    crate::install_jobs::begin_commit()?;
                    Ok(None)
                }
            });
            let was_cancelled = _job.job.finish();
            let outcome = if was_cancelled {
                Err(crate::install_jobs::CANCELLED.into())
            } else {
                outcome
            };
            match outcome {
                Ok(Some(activated)) => {
                    if activated && !snapshot.installed.contains_key(id) {
                        self.progress(
                            id,
                            "connecting",
                            "Adding this MCP to previously connected AI clients…",
                            96,
                        );
                        self.synchronize_new_install(id, entry.name);
                    }
                    self.progress(
                        id,
                        "complete",
                        if activated {
                            "MCP installed and verified."
                        } else {
                            "Automatic update skipped. Your current choices were kept."
                        },
                        100,
                    );
                }
                Ok(None) => {
                    self.progress(id, "complete", "No automatic update is needed.", 100);
                }
                Err(error) => {
                    if was_cancelled {
                        let _lock = self.write_lock()?;
                        let mut state = self.read_state()?;
                        state.add_activity(Some(id), "cancelled", format!("{} installation cancelled before activation. The existing version and settings were kept.", entry.name));
                        self.save(&state)?;
                        self.progress(id, "cancelled", crate::install_jobs::CANCELLED, 0);
                        return Err(crate::install_jobs::CANCELLED.into());
                    }
                    let _lock = self.write_lock()?;
                    let mut state = self.read_state()?;
                    if source_failure {
                        state.source_errors.insert(id.into(), error.clone());
                    } else {
                        state.errors.insert(id.into(), error.clone());
                    }
                    state.add_activity(
                        Some(id),
                        "error",
                        format!("{} installation was not activated. {error}", entry.name),
                    );
                    self.save(&state)?;
                    self.progress(id, "error", &error, 0);
                    return Err(error);
                }
            }
        }
        self.cleanup();
        self.dashboard()
    }
    fn activate_prepared(
        &self,
        entry: &CatalogEntry,
        remote: RemoteRevision,
        revision: Option<Revision>,
        mode: InstallMode<'_>,
    ) -> Result<bool, String> {
        let _lock = self.write_lock()?;
        let mut state = self.read_state()?;
        // Preferences can change during a download/build. Recheck inside the
        // state commit as well, before making an automatic revision active.
        if !mode.applicable(&state, entry.id) {
            return Ok(false);
        }
        crate::install_jobs::begin_commit()?;
        self.progress(
            entry.id,
            "activating",
            "Activating the verified MCP revision...",
            94,
        );
        state.latest.insert(entry.id.into(), remote);
        if let Some(revision) = revision {
            let previous = state.installed.get(entry.id).map(|i| i.current.clone());
            state.add_activity(
                Some(entry.id),
                "installed",
                format!(
                    "{} v{} activated after verifying {} MCP tools.",
                    entry.name, revision.version, revision.tool_count
                ),
            );
            state.installed.insert(
                entry.id.into(),
                Installation {
                    current: revision,
                    previous,
                    blocked_commit: None,
                },
            );
        }
        state.errors.remove(entry.id);
        state.source_errors.remove(entry.id);
        self.save(&state)?;
        Ok(true)
    }
    fn prepare_install(
        &self,
        e: &CatalogEntry,
        snapshot: &State,
        remote: &RemoteRevision,
    ) -> Result<Option<Revision>, String> {
        if snapshot.installed.get(e.id).map(|i| &i.current.commit) == Some(&remote.commit) {
            self.progress(
                e.id,
                "verifying",
                "Already on the latest verified revision.",
                90,
            );
            return Ok(None);
        }
        let packages = self.root.join("packages").join(e.id);
        fs::create_dir_all(&packages).map_err(|e| e.to_string())?;
        let stage = packages.join(format!(".stage-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&stage).map_err(|e| e.to_string())?;
        let result = (|| {
            self.progress(
                e.id,
                "downloading",
                "Downloading the exact GitHub source revision…",
                12,
            );
            let archive = io::download_with_progress(
                &self.client,
                &format!(
                    "https://codeload.github.com/Ximeeek/{}/zip/{}",
                    e.repo, remote.commit
                ),
                64 * 1024 * 1024,
                |received, total| {
                    let percent = total
                        .filter(|total| *total > 0)
                        .map(|total| 12 + ((received.saturating_mul(12) / total).min(12) as u8))
                        .unwrap_or(12);
                    let message = match total {
                        Some(total) => format!(
                            "Downloading source… {:.1} / {:.1} MB",
                            received as f64 / 1_048_576.0,
                            total as f64 / 1_048_576.0
                        ),
                        None => format!(
                            "Downloading source… {:.1} MB",
                            received as f64 / 1_048_576.0
                        ),
                    };
                    self.progress(e.id, "downloading", &message, percent);
                },
            )?;
            let source_sha256 = io::sha256(&archive);
            let _lane = crate::install_jobs::heavy_lane(&self.root, || {
                self.progress(
                    e.id,
                    "waiting",
                    "Source downloaded. Waiting for a shared installation worker...",
                    24,
                )
            })?;
            io::extract_zip(&archive, &stage, true, 256 * 1024 * 1024)?;
            drop(archive);
            crate::install_jobs::check()?;
            let manifest_path = stage.join("xim3k-hub.json");
            let manifest: Manifest = if manifest_path.exists() {
                let data = fs::read(&manifest_path).map_err(|e| e.to_string())?;
                if data.len() > 128 * 1024 {
                    return Err("Repository manifest exceeds size limit.".into());
                }
                serde_json::from_slice(&data).map_err(|e| format!("Invalid xim3k-hub.json: {e}"))?
            } else {
                catalog::legacy_manifest(e)
            };
            catalog::validate_manifest(&manifest, e)?;
            let setup_path = stage.join("xim3k-hub.setup.json");
            let setup = if setup_path.exists() {
                let bytes = fs::read(&setup_path).map_err(|_| "Cannot read MCP setup metadata.")?;
                if bytes.len() > 64 * 1024 {
                    return Err("MCP setup metadata exceeds 64 KiB.".into());
                }
                let spec =
                    serde_json::from_slice::<crate::setup::SetupSpec>(&bytes).map_err(|_| {
                        "Invalid xim3k-hub.setup.json. Check the repository setup contract."
                    })?;
                crate::setup::validate(&spec, e)?;
                Some(spec)
            } else {
                crate::setup::legacy(e)
            };
            let package: Value = serde_json::from_slice(
                &fs::read(stage.join("package.json"))
                    .map_err(|_| "Repository is missing package.json.")?,
            )
            .map_err(|_| "Repository package.json is invalid.")?;
            let version = package
                .get("version")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty() && v.len() < 100)
                .ok_or("Repository package version is missing.")?
                .to_string();
            let runtime = runtime::ensure(
                &self.client,
                &self.root,
                manifest.runtime.minimum_major,
                |message| self.progress(e.id, "runtime", message, 25),
            )?;
            *self.runtime.lock().map_err(|_| "Runtime lock failed")? = runtime.clone();
            self.progress(
                e.id,
                "installing",
                "Installing locked dependencies into an isolated version…",
                35,
            );
            let mut install = io::command(runtime.node()?);
            if manifest.install.package_manager == "npm" {
                if !stage.join("package-lock.json").is_file() {
                    return Err(
                        "A frozen npm installation requires package-lock.json in GitHub.".into(),
                    );
                }
                install.arg(runtime.npm()?).args([
                    "ci",
                    "--include=dev",
                    "--no-audit",
                    "--no-fund",
                ]);
            } else {
                if !stage.join("pnpm-lock.yaml").is_file() {
                    return Err(
                        "A frozen pnpm installation requires pnpm-lock.yaml in GitHub.".into(),
                    );
                }
                let manager = runtime::package_manager(
                    &self.client,
                    &self.root,
                    &runtime,
                    manifest
                        .install
                        .package_manager_version
                        .as_deref()
                        .ok_or("pnpm version is missing")?,
                )?;
                install
                    .arg(manager)
                    .args([
                        "install",
                        "--frozen-lockfile",
                        "--prod=false",
                        "--prefer-offline",
                        "--network-concurrency=8",
                        "--child-concurrency=2",
                    ])
                    .arg("--store-dir")
                    .arg(self.root.join("cache/pnpm"));
            }
            runtime::with_node_path(&mut install, &runtime)?;
            crate::install_jobs::configure_cache(&mut install)?;
            install
                .current_dir(&stage)
                .env_remove("NODE_ENV")
                .env("CI", "true");
            io::run_process(install, Duration::from_secs(900))?;
            self.progress(e.id, "building", "Building the MCP server…", 65);
            let mut build = io::command(runtime.node()?);
            build
                .arg(runtime.npm()?)
                .args(["run", &manifest.install.build_script])
                .current_dir(&stage)
                .env_remove("NODE_ENV");
            runtime::with_node_path(&mut build, &runtime)?;
            crate::install_jobs::configure_cache(&mut build)?;
            io::run_process(build, Duration::from_secs(600))?;
            self.progress(
                e.id,
                "verifying",
                "Verifying MCP initialization and the tool catalog…",
                85,
            );
            let env = self.get_config(e.id)?;
            let tool_count =
                health::probe(&self.root, e, &manifest, &stage, &runtime.node()?, &env)?;
            let revision = Revision {
                commit: remote.commit.clone(),
                version,
                installed_at: timestamp(),
                tool_count,
                node_path: runtime.node()?.to_string_lossy().into(),
                source_sha256,
                manifest,
                setup,
            };
            let destination = packages.join(&remote.commit);
            if destination.exists() {
                // A retained immutable revision can be used only after independently verifying its entrypoint.
                let _usage = io::locked_file(&self.usage_path(e.id, &remote.commit), false)?;
                let existing_manifest = fs::read(destination.join(".hub-revision.json"))
                    .ok()
                    .and_then(|b| serde_json::from_slice::<Revision>(&b).ok());
                if existing_manifest.as_ref().map(|r| r.source_sha256.as_str())
                    != Some(revision.source_sha256.as_str())
                {
                    return Err("An existing revision directory does not match the verified download. It was left untouched.".into());
                }
                health::probe(
                    &self.root,
                    e,
                    &revision.manifest,
                    &destination,
                    Path::new(&revision.node_path),
                    &env,
                )?;
                fs::remove_dir_all(&stage).map_err(|e| e.to_string())?;
            } else {
                io::atomic_json(&stage.join(".hub-revision.json"), &revision)?;
                fs::rename(&stage, &destination)
                    .map_err(|e| format!("Cannot finalize staged installation: {e}"))?;
                // Verify the final location: package managers and build tools can embed
                // absolute staging paths. The active pointer still references the old version.
                let _usage = io::locked_file(&self.usage_path(e.id, &remote.commit), true)?;
                if let Err(error) = health::probe(
                    &self.root,
                    e,
                    &revision.manifest,
                    &destination,
                    Path::new(&revision.node_path),
                    &env,
                ) {
                    let _ = fs::remove_dir_all(&destination);
                    return Err(format!("Final installation verification failed: {error}"));
                }
            }
            Ok(Some(revision))
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&stage);
        }
        result
    }
    pub fn probe(&self, id: &str) -> Result<Value, String> {
        let entry = catalog::entry(id)?;
        let state = self.read_state()?;
        let installation = state.installed.get(id).ok_or("Install this MCP first.")?;
        let revision = &installation.current;
        let directory = self.revision_dir(id, revision)?;
        let _usage = io::locked_file(&self.usage_path(id, &revision.commit), false)?;
        if !self.read_state()?.installed.contains_key(id) {
            return Err("This MCP has been uninstalled.".into());
        }
        let count = health::probe(
            &self.root,
            &entry,
            &revision.manifest,
            &directory,
            Path::new(&revision.node_path),
            &self.get_config(id)?,
        )?;
        Ok(json!({"id":id,"ok":true,"toolCount":count,"commit":revision.commit}))
    }
    pub fn rollback(&self, id: &str) -> Result<Dashboard, String> {
        let entry = catalog::entry(id)?;
        {
            let _busy = self.busy_guard(id)?;
            let snapshot = self.read_state()?;
            let mut install = snapshot
                .installed
                .get(id)
                .cloned()
                .ok_or("This MCP is not installed.")?;
            let previous = install
                .previous
                .take()
                .ok_or("No previous verified revision is available.")?;
            let directory = self.revision_dir(id, &previous)?;
            let _usage = io::locked_file(&self.usage_path(id, &previous.commit), false)?;
            health::probe(
                &self.root,
                &entry,
                &previous.manifest,
                &directory,
                Path::new(&previous.node_path),
                &self.get_config(id)?,
            )?;
            install.blocked_commit = Some(install.current.commit.clone());
            install.previous = Some(install.current);
            install.current = previous;
            let _lock = self.write_lock()?;
            let mut state = self.read_state()?;
            state.installed.insert(id.into(), install);
            state.errors.remove(id);
            state.add_activity(Some(id),"rollback",format!("{} restored to its previous verified revision. This rejected revision is excluded from automatic updates.",entry.name));
            self.save(&state)?;
        }
        self.cleanup();
        self.dashboard()
    }
    fn prune_versions(&self) {
        for entry in catalog::catalog() {
            // A prepared revision may not be active yet. Never prune a package
            // while another thread/process is staging, activating, or removing it.
            let _operation = match io::locked_file(
                &self
                    .root
                    .join("locks/operations")
                    .join(format!("{}.lock", entry.id)),
                true,
            ) {
                Ok(operation) => operation,
                Err(_) => continue,
            };
            let state = match self.read_state() {
                Ok(state) => state,
                Err(_) => continue,
            };
            let parent = self.root.join("packages").join(entry.id);
            let files = match fs::read_dir(&parent) {
                Ok(files) => files,
                Err(_) => continue,
            };
            for file in files.flatten() {
                let kind = match file.file_type() {
                    Ok(kind) => kind,
                    Err(_) => continue,
                };
                if !kind.is_dir() || kind.is_symlink() {
                    continue;
                }
                let commit = match file.file_name().to_str() {
                    Some(value) if catalog::valid_commit(value) => value.to_owned(),
                    _ => continue,
                };
                if state
                    .installed
                    .get(entry.id)
                    .map(|i| {
                        i.current.commit == commit
                            || i.previous
                                .as_ref()
                                .map(|r| r.commit == commit)
                                .unwrap_or(false)
                    })
                    .unwrap_or(false)
                {
                    continue;
                }
                // An older MCP session can still be using this revision. Never interrupt it.
                if let Ok(_unused) = io::locked_file(&self.usage_path(entry.id, &commit), true) {
                    let _ = fs::remove_dir_all(file.path());
                }
            }
        }
    }
    fn cleanup(&self) {
        self.prune_versions();
    }
    pub fn uninstall(&self, id: &str) -> Result<Dashboard, String> {
        let entry = catalog::entry(id)?;
        {
            let _busy = self.busy_guard(id)?;
            // This gate protects request lifetimes, unlike package leases, which
            // intentionally outlive requests while an AI client stays open.
            let _idle = io::locked_file(&crate::mcp_usage::gate_path(&self.root,id), true)
                .map_err(|_| "This MCP has an unfinished request or is negotiating its connection. Wait for the request to finish, then retry. No files or client settings were changed.".to_string())?;
            let packages = self.root.join("packages").join(id);
            if fs::symlink_metadata(&packages)
                .map(|metadata| metadata.file_type().is_symlink())
                .unwrap_or(false)
            {
                return Err("The package directory is redirected. It was left untouched.".into());
            }
            // Only monitored, demonstrably idle launchers obey this token. They
            // close their own child job; AI clients and other MCPs are untouched.
            crate::mcp_usage::retire_idle(&self.root, id)?;
            let mut held = Vec::new();
            let deadline = std::time::Instant::now() + Duration::from_secs(4);
            if packages.exists() {
                for item in fs::read_dir(&packages).map_err(|e| e.to_string())? {
                    let path = item.map_err(|e| e.to_string())?.path();
                    if path.is_dir() {
                        if let Some(commit) = path
                            .file_name()
                            .and_then(|n| n.to_str())
                            .filter(|c| catalog::valid_commit(c))
                        {
                            held.push(
                                io::locked_file_wait(&self.usage_path(id, commit), true, deadline.saturating_duration_since(std::time::Instant::now()))
                                    .map_err(|_| "An older or unmonitored MCP session is still running. Removing a client configuration does not close its cached processes. Restart that AI client once to enable live activity tracking, then retry. No package files or client settings were removed.".to_string())?,
                            );
                        }
                    }
                }
            }
            // Usage locks are outside packages and remain held through deletion. Launchers recheck the atomic pointer after acquiring one.
            {
                let _lock = self.write_lock()?;
                let mut state = self.read_state()?;
                let removed = state.installed.remove(id).is_some();
                state.errors.remove(id);
                if removed {
                    state.add_activity(
                        Some(id),
                        "uninstalled",
                        format!(
                            "{} uninstalled. Data, settings, and AI client entries were kept; reinstall to use those entries again.",
                            entry.name
                        ),
                    );
                }
                self.save(&state)?;
            }
            if packages.exists() {
                fs::remove_dir_all(&packages).map_err(|e| {
                    format!("MCP is disconnected, but some package files could not be removed: {e}")
                })?;
            }
            drop(held);
        }
        self.dashboard()
    }
    pub fn client_config(&self, id: Option<&str>) -> Result<String, String> {
        if let Some(id) = id {
            catalog::known_source(id)?;
        }
        let state = self.read_state()?;
        let mut servers = self.known_ai_client_launchers()?;
        servers.retain(|name, _| {
            let Some(server_id) = name.strip_prefix("xim3k-") else {
                return false;
            };
            !id.map(|id| id != server_id).unwrap_or(false)
                && (state.installed.contains_key(server_id)
                    || self.system_launcher(server_id).is_some())
        });
        serde_json::to_string_pretty(&json!({"mcpServers":servers})).map_err(|e| e.to_string())
    }
    fn known_ai_client_launchers(&self) -> Result<serde_json::Map<String, Value>, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut servers = serde_json::Map::new();
        for id in catalog::source_ids() {
            let mut server = json!({"command":exe.to_string_lossy(),"args":["--mcp",id]});
            if std::env::var_os("XIM3K_HUB_DATA_DIR").is_some() {
                server["env"] = json!({"XIM3K_HUB_DATA_DIR":self.root.to_string_lossy()});
            }
            servers.insert(format!("xim3k-{id}"), server);
        }
        Ok(servers)
    }
    fn synchronize_new_install(&self, id: &str, mcp_name: &str) {
        self.synchronize_new_install_with(id, mcp_name, || {
            crate::clients::sync_new_install(
                &self.root,
                &self.ai_client_servers(Some(id))?,
                &self.known_ai_client_launchers()?,
            )
        });
    }
    fn synchronize_new_install_with(
        &self,
        id: &str,
        mcp_name: &str,
        synchronize: impl FnOnce() -> Result<Vec<crate::clients::AutoSyncOutcome>, String>,
    ) {
        // Client registration is a follow-up to successful package activation.
        // A locked/malformed/external client config must not turn that verified
        // installation into an error or roll back another completed install.
        let messages = match synchronize() {
            Ok(outcomes) => outcomes
                .into_iter()
                .map(|outcome| match outcome.result {
                    Ok(result) if result.conflicts.is_empty() => {
                        let refresh = if result.runtime.message.is_empty() {
                            outcome.restart_hint
                        } else {
                            result.runtime.message
                        };
                        (
                            "client-sync",
                            format!(
                                "{mcp_name} was automatically connected to {}. {refresh}",
                                outcome.client_name
                            ),
                        )
                    }
                    Ok(_) => (
                        "client-sync-error",
                        format!(
                            "{mcp_name} is installed, but an existing server name in {} conflicts with the hub launcher and was kept unchanged. Open AI clients to review.",
                            outcome.client_name
                        ),
                    ),
                    Err(reason) => (
                        "client-sync-error",
                        format!(
                            "{mcp_name} is installed; automatic connection to {} needs attention. {reason}",
                            outcome.client_name
                        ),
                    ),
                })
                .collect::<Vec<_>>(),
            Err(_) => vec![(
                "client-sync-error",
                format!("{mcp_name} is installed. Automatic client synchronization could not finish; open AI clients and retry Connect. Existing settings were kept."),
            )],
        };
        if messages.is_empty() {
            return;
        }
        // Merge activity into fresh state after releasing the config lock. The
        // package/config/state lock ordering must not depend on another install.
        let recorded = (|| {
            let _lock = self.write_lock()?;
            let mut state = self.read_state()?;
            for (kind, message) in messages {
                state.add_activity(Some(id), kind, message);
            }
            self.save(&state)
        })();
        if recorded.is_err() {
            self.progress(
                id,
                "client-sync-warning",
                "MCP installed. Client connection activity could not be saved; review AI clients.",
                99,
            );
        }
    }
    fn ai_client_servers(
        &self,
        id: Option<&str>,
    ) -> Result<serde_json::Map<String, Value>, String> {
        let config: Value =
            serde_json::from_str(&self.client_config(id)?).map_err(|e| e.to_string())?;
        config["mcpServers"]
            .as_object()
            .cloned()
            .ok_or_else(|| "Cannot prepare MCP launchers.".into())
    }
    pub fn detect_ai_clients(
        &self,
        id: Option<&str>,
    ) -> Result<crate::clients::ClientScan, String> {
        crate::clients::scan(&self.root, &self.ai_client_servers(id)?)
    }
    pub fn connect_ai_client(
        &self,
        client_id: &str,
        id: Option<&str>,
    ) -> Result<crate::clients::ConnectionResult, String> {
        crate::clients::connect(&self.root, client_id, &self.ai_client_servers(id)?)
    }
    pub fn workspace_graph(&self) -> Result<crate::clients::WorkspaceGraph, String> {
        crate::clients::workspace_graph(
            &self.root,
            &self.ai_client_servers(None)?,
            &self.known_ai_client_launchers()?,
        )
    }
    pub fn set_workspace_connection(
        &self,
        client_id: &str,
        mcp_id: &str,
        enabled: bool,
    ) -> Result<crate::clients::WorkspaceConnectionResult, String> {
        catalog::known_source(mcp_id)?;
        // MCP calls hold a shared activity gate for their full lifetime. Taking
        // it exclusively makes graph disconnects fail fast during a live call
        // and prevents a new call from racing the config write.
        let _activity_gate = if enabled {
            None
        } else {
            Some(crate::io::locked_file(
                &crate::mcp_usage::gate_path(&self.root, mcp_id),
                true,
            ).map_err(|_| "This MCP is handling a request. Disconnect is locked until the call finishes.".to_string())?)
        };
        if !enabled {
            let usage = self.mcp_usage()?.into_iter().find(|usage| usage.id == mcp_id)
                .ok_or("MCP activity could not be verified. Disconnect is locked until its session closes.")?;
            if usage.untracked_session
                || usage
                    .sessions
                    .iter()
                    .any(|session| session.active_requests > 0)
            {
                return Err("MCP activity is active or cannot be verified. Disconnect is locked until the session is idle.".into());
            }
        }
        crate::clients::set_workspace_connection(
            &self.root,
            client_id,
            mcp_id,
            enabled,
            &self.ai_client_servers(None)?,
            &self.known_ai_client_launchers()?,
        )
    }
    pub fn undo_ai_client(&self, client_id: &str) -> Result<crate::clients::UndoResult, String> {
        crate::clients::undo(&self.root, client_id)
    }
    pub fn restart_ai_client(
        &self,
        client_id: &str,
    ) -> Result<crate::client_runtime::RestartResult, String> {
        if !crate::client_registry::discover_targets()?
            .iter()
            .any(|target| target.id == client_id)
        {
            return Err("Unknown AI client. Refresh detection and try again.".into());
        }
        let _config_lock =
            io::locked_file(&self.root.join("client-connections/operation.lock"), true)?;
        // Refuse already-running or untracked work. Release the short preflight
        // gates before requesting app closure so a slow unsaved-work prompt
        // cannot block other AI clients' MCP requests for the close timeout.
        let mut gates = Vec::new();
        for id in catalog::source_ids() {
            gates.push(io::locked_file(&crate::mcp_usage::gate_path(&self.root, id), true)
                .map_err(|_| "An MCP request is in progress. Finish active work before restarting a client; no process was stopped.")?);
        }
        if self.mcp_usage()?.iter().any(|usage| {
            usage.untracked_session
                || usage
                    .sessions
                    .iter()
                    .any(|session| session.active_requests > 0)
        }) {
            return Err("MCP activity is running or cannot be verified. Finish active work and restart the client manually; no process was stopped.".into());
        }
        drop(gates);
        crate::client_runtime::restart(&self.root, client_id)
    }
    pub fn disconnect_ai_client(
        &self,
        client_id: &str,
    ) -> Result<crate::clients::DisconnectResult, String> {
        crate::clients::disconnect(&self.root, client_id, &self.ai_client_servers(None)?)
    }
    /// Hold every operation/request/revision lease until an update is launched
    /// or cancelled. Idle monitored relays retire their own child jobs; active
    /// requests and legacy processes are never stopped to replace the launcher.
    pub fn app_update_leases(&self) -> Result<Vec<fs::File>, String> {
        let mut held = Vec::new();
        for entry in catalog::catalog() {
            held.push(io::locked_file(&self.root.join("locks/operations").join(format!("{}.lock", entry.id)), true)
                .map_err(|_| "An MCP installation, update, or removal is running. Wait for it to finish before updating the app.")?);
        }
        held.push(io::locked_file(&self.root.join("client-connections/operation.lock"), true)
            .map_err(|_| "An AI client configuration change is running. Wait for it to finish before updating the app.")?);
        held.push(
            io::locked_file(&self.root.join("operation.lock"), true).map_err(|_| {
                "Workspace settings are being saved. Retry the app update when that finishes."
            })?,
        );
        // A revision lease lasts as long as an AI client's cached MCP process,
        // not as long as a call. Freeze request/startup gates before inspecting
        // activity so an idle connection cannot become busy during retirement.
        for id in catalog::source_ids() {
            held.push(io::locked_file(&crate::mcp_usage::gate_path(&self.root, id), true)
                .map_err(|_| "An MCP request or connection handshake is unfinished. Wait for it to finish before updating the app; no active work was stopped.")?);
        }
        let state = self.read_state()?;
        let mut revisions = Vec::new();
        for id in catalog::source_ids() {
            let mut commits = std::collections::BTreeSet::new();
            if let Some(installation) = state.installed.get(id) {
                commits.insert(installation.current.commit.clone());
                if let Some(previous) = &installation.previous {
                    commits.insert(previous.commit.clone());
                }
            }
            // Include old retained sessions, not just the current pointer.
            for parent in [
                self.root.join("packages").join(id),
                self.root.join("locks").join(id),
            ] {
                for ancestor in parent
                    .ancestors()
                    .take_while(|ancestor| ancestor.starts_with(&self.root))
                {
                    if let Ok(metadata) = fs::symlink_metadata(ancestor) {
                        let mut redirected = metadata.file_type().is_symlink();
                        #[cfg(windows)]
                        {
                            use std::os::windows::fs::MetadataExt;
                            redirected |= metadata.file_attributes() & 0x400 != 0;
                        }
                        if redirected {
                            return Err("A package/session path is redirected. Review it before updating the app.".into());
                        }
                    }
                }
                let files = match fs::read_dir(&parent) {
                    Ok(files) => files,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(_) => {
                        return Err(
                            "Cannot verify retained MCP sessions before updating the app.".into(),
                        )
                    }
                };
                for (index, file) in files.enumerate() {
                    if index >= 512 {
                        return Err("Too many retained MCP revisions to verify safely. Review the workspace before updating the app.".into());
                    }
                    let file = file.map_err(|_| "Cannot inspect a retained MCP session.")?;
                    let name = file.file_name();
                    let Some(name) = name.to_str() else {
                        continue;
                    };
                    let commit = name.strip_suffix(".lock").unwrap_or(name);
                    if catalog::valid_commit(commit) {
                        commits.insert(commit.to_owned());
                    }
                }
            }
            for commit in &commits {
                if !catalog::valid_commit(commit) {
                    return Err("A saved MCP revision is invalid. Review the workspace before updating the app.".into());
                }
            }
            let commits = commits.into_iter().collect::<Vec<_>>();
            let usage = crate::mcp_usage::snapshot(&self.root, id, &commits)?;
            if usage.untracked_session {
                return Err("An older or unmonitored MCP process is still running. Configuration removal does not close cached connections. Restart its AI client, then retry the app update; no process was stopped.".into());
            }
            if usage
                .sessions
                .iter()
                .any(|session| session.active_requests > 0)
            {
                return Err("An MCP request is unfinished. Wait for it to finish before updating the app; no active work was stopped.".into());
            }
            revisions.push((id, commits, !usage.sessions.is_empty()));
        }
        // Complete every preflight first. A blocker in another MCP must not
        // cause unrelated idle connections to close on a refused update.
        for (id, _, has_sessions) in &revisions {
            if *has_sessions {
                crate::mcp_usage::retire_idle(&self.root, id)?;
            }
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(4);
        for (id, commits, _) in revisions {
            for commit in commits {
                held.push(io::locked_file_wait(&self.usage_path(id, &commit), true, deadline.saturating_duration_since(std::time::Instant::now()))
                    .map_err(|_| "An MCP connection did not close cleanly. Restart its AI client, then retry the app update. Installed packages and client settings were kept.".to_string())?);
            }
        }
        Ok(held)
    }
    pub fn diagnostics(&self) -> Result<Value, String> {
        let state = self.read_state()?;
        let runtime = self.runtime.lock().map_err(|_| "Runtime lock failed")?;
        // This allowlist is also the clipboard/export surface. Never serialize
        // storage, executable paths, configuration, activity, or child output.
        Ok(json!({
            "hubVersion": env!("CARGO_PKG_VERSION"),
            "platform": std::env::consts::OS,
            "architecture": std::env::consts::ARCH,
            "runtime": {
                "ready": runtime.ready,
                "nodeVersion": runtime.node_version,
                "managed": runtime.managed
            },
            "installedCount": state.installed.len(),
            "catalogOwner": "Ximeeek",
            "updateSource": "GitHub main commits; exact revision downloads",
            "secretsIncluded": false,
            "pathsRedacted": true
        }))
    }
    pub fn auto_cycle(&self) {
        self.cleanup();
        if self.refresh().is_err() {
            return;
        }
        let state = match self.read_state() {
            Ok(s) => s,
            Err(_) => return,
        };
        if !state.preferences.auto_update {
            return;
        }
        let candidates = state
            .installed
            .iter()
            .filter(|(id, i)| {
                state
                    .latest
                    .get(*id)
                    .map(|r| should_auto_update(i, r))
                    .unwrap_or(false)
            })
            .filter_map(|(id, _)| {
                state
                    .latest
                    .get(id)
                    .map(|remote| (id.clone(), remote.commit.clone()))
            })
            .collect::<Vec<_>>();
        for (id, candidate) in candidates {
            let _ = self.install_with_mode(&id, InstallMode::Automatic(&candidate));
        }
    }
    pub fn launch(&self, id: &str) -> Result<i32, String> {
        if catalog::system_source(id).is_some() {
            let startup = io::locked_file(&crate::mcp_usage::gate_path(&self.root, id), false)?;
            let launcher = self.system_launcher(id).ok_or(
                "Roblox Studio was not found. Install Roblox Studio and enable Studio as MCP server.",
            )?;
            return crate::mcp_usage::relay(
                &self.root,
                id,
                catalog::SYSTEM_REVISION,
                catalog::launcher_command(launcher),
                startup,
            );
        }
        let entry = catalog::entry(id)?;
        let startup = io::locked_file(&crate::mcp_usage::gate_path(&self.root, id), false)?;
        let state = self.read_state()?;
        let revision = state
            .installed
            .get(id)
            .ok_or("This MCP is not installed. Open xim3k hub to install it.")?
            .current
            .clone();
        let directory = self.revision_dir(id, &revision)?;
        let _usage = crate::mcp_usage::revision_lease(&self.usage_path(id, &revision.commit))?;
        if !self.read_state()?.installed.contains_key(id) {
            return Err(
                "This MCP has been uninstalled. Open xim3k hub to install it again.".into(),
            );
        }
        let cmd = health::launch_command(
            &self.root,
            &entry,
            &revision.manifest,
            &directory,
            Path::new(&revision.node_path),
            &self.get_config(id)?,
        )?;
        crate::mcp_usage::relay(&self.root, id, &revision.commit, cmd, startup)
    }
}

fn should_auto_update(installation: &Installation, remote: &RemoteRevision) -> bool {
    remote.commit != installation.current.commit
        && installation.blocked_commit.as_deref() != Some(&remote.commit)
}

fn allowed_external_url(value: &str) -> bool {
    // Keep the launcher limited to compiled project pages and issue drafts.
    // Text fields never choose the host, repository, action or query names.
    if value.len() > 32768
        || !value.starts_with("https://github.com/")
        || value.chars().any(|c| c.is_control() || c == '\\')
    {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(value) else {
        return false;
    };
    if url.scheme() != "https"
        || url.host_str() != Some("github.com")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    if url.path() == "/Ximeeek" {
        return url.query().is_none();
    }
    let repositories = catalog::catalog();
    let known_path = |path: &str| {
        path == "/Ximeeek/xim3k-hub"
            || repositories
                .iter()
                .any(|entry| path == format!("/Ximeeek/{}", entry.repo))
    };
    if known_path(url.path()) {
        return url.query().is_none();
    }
    let Some(repository_path) = url.path().strip_suffix("/issues/new") else {
        return false;
    };
    if !known_path(repository_path) {
        return false;
    }
    let mut seen = std::collections::BTreeSet::new();
    url.query_pairs().all(|(key, value)| {
        let limit = match key.as_ref() {
            "title" => 120,
            "body" => 6000,
            _ => return false,
        };
        seen.insert(key.into_owned()) && value.chars().count() <= limit
    })
}

pub fn open_external(url: &str) -> Result<(), String> {
    if !allowed_external_url(url) {
        return Err("Only verified catalog GitHub pages can be opened from the hub.".into());
    }
    open::that(url).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_pages_and_issue_drafts_stay_inside_the_compiled_catalog() {
        assert!(allowed_external_url("https://github.com/Ximeeek"));
        assert!(allowed_external_url("https://github.com/Ximeeek/xim3k-hub"));
        for entry in catalog::catalog() {
            let repository = format!("https://github.com/Ximeeek/{}", entry.repo);
            assert!(allowed_external_url(&repository));
            let mut draft = reqwest::Url::parse(&format!("{repository}/issues/new")).unwrap();
            draft
                .query_pairs_mut()
                .append_pair("title", "Unicode Łączenie & title=other")
                .append_pair("body", "first line\nsecond & assignee=someone");
            assert!(allowed_external_url(draft.as_str()));
        }
        for denied in [
            "https://github.com.evil/Ximeeek/xim3k-hub/issues/new",
            "https://github.com@evil.example/Ximeeek/xim3k-hub/issues/new",
            "https://github.com:443/Ximeeek/xim3k-hub/issues/new",
            "http://github.com/Ximeeek/xim3k-hub/issues/new",
            "https://github.com/other/xim3k-hub/issues/new",
            "https://github.com/Ximeeek/unknown-project/issues/new",
            "https://github.com/Ximeeek/xim3k-hub/issues/new#anything",
            "https://github.com/Ximeeek/xim3k-hub/issues/new?assignee=someone",
            "https://github.com/Ximeeek/xim3k-hub/issues/new?title=a&title=b",
            "https://github.com/Ximeeek/xim3k-hub/issues/new?body=a&body=b",
            "https://github.com/Ximeeek/xim3k-hub?title=a",
            "https://github.com/Ximeeek/xim3k-hub/settings",
            "file:///anything",
        ] {
            assert!(!allowed_external_url(denied), "{denied}");
        }
        let mut oversized =
            reqwest::Url::parse("https://github.com/Ximeeek/xim3k-hub/issues/new").unwrap();
        oversized
            .query_pairs_mut()
            .append_pair("title", &"a".repeat(121));
        assert!(!allowed_external_url(oversized.as_str()));
        oversized.set_query(None);
        oversized
            .query_pairs_mut()
            .append_pair("body", &"a".repeat(6001));
        assert!(!allowed_external_url(oversized.as_str()));
    }

    fn fixture_manager(root: &Path) -> Manager {
        Manager {
            root: root.to_path_buf(),
            client: io::http_client().unwrap(),
            busy: Default::default(),
            install_jobs: Default::default(),
            runtime: Default::default(),
            reporter: Default::default(),
            studio_launcher: None,
        }
    }

    fn fixture_revision(id: &str, commit: char) -> Revision {
        Revision {
            commit: commit.to_string().repeat(40),
            version: "1.0.0".into(),
            installed_at: 1,
            tool_count: 1,
            node_path: "node".into(),
            source_sha256: "0".repeat(64),
            manifest: catalog::legacy_manifest(&catalog::entry(id).unwrap()),
            setup: None,
        }
    }

    #[test]
    fn catalog_refresh_counts_current_entries_and_clears_legacy_source_failures_only() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let mut state = State::default();
        state
            .errors
            .insert("reddit".into(), "A package health check failed.".into());
        state.errors.insert(
            "underc0de".into(),
            "GitHub API rate limit reached. Try again later; installed servers keep working."
                .into(),
        );
        manager.save(&state).unwrap();
        let migrated = manager.read_state().unwrap();
        assert!(migrated.source_errors.contains_key("underc0de"));
        assert!(!migrated.errors.contains_key("underc0de"));
        let dashboard = manager
            .refresh_with(|_, _| {
                Ok(RemoteRevision {
                    commit: "a".repeat(40),
                    etag: None,
                })
            })
            .unwrap();
        assert_eq!(dashboard.activity[0].kind, "check");
        assert_eq!(
            dashboard.activity[0].message,
            format!(
                "Checked {} of {} repositories for updates.",
                catalog::catalog().len(),
                catalog::catalog().len()
            )
        );
        assert!(dashboard
            .catalog
            .iter()
            .find(|entry| entry.id == "underc0de")
            .unwrap()
            .error
            .is_none());
        assert!(dashboard
            .catalog
            .iter()
            .find(|entry| entry.id == "reddit")
            .unwrap()
            .error
            .as_ref()
            .unwrap()
            .contains("health check"));
        assert!(manager.read_state().unwrap().source_errors.is_empty());
    }

    #[test]
    fn failed_or_partial_refresh_is_not_reported_as_success_or_fresh_data() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let mut state = State {
            last_checked: Some(123),
            ..Default::default()
        };
        state.latest.insert(
            "reddit".into(),
            RemoteRevision {
                commit: "a".repeat(40),
                etag: None,
            },
        );
        manager.save(&state).unwrap();
        let error = manager
            .refresh_with(|_, _| Err("Update source is offline.".into()))
            .unwrap_err();
        assert!(error.starts_with(&format!("Checked 0 of {}", catalog::catalog().len())));
        let state = manager.read_state().unwrap();
        assert_eq!(state.last_checked, Some(123));
        assert_eq!(state.latest["reddit"].commit, "a".repeat(40));
        assert_eq!(state.source_errors.len(), catalog::catalog().len());
        assert_eq!(state.activity[0].kind, "warning");
        assert!(manager
            .refresh_with(|entry, _| if entry.id == "reddit" {
                Ok(RemoteRevision {
                    commit: "b".repeat(40),
                    etag: None,
                })
            } else {
                Err("Update source is offline.".into())
            })
            .unwrap_err()
            .starts_with("Checked 1 of"));
        assert_eq!(
            manager.read_state().unwrap().latest["reddit"].commit,
            "b".repeat(40)
        );
    }

    #[test]
    fn an_install_lookup_failure_clears_after_source_recovery_without_reinstalling() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        io::atomic_json(
            &directory.path().join("repository-cache/reddit.json"),
            &json!({
                "revision":null,"checked_at":0,"retry_at":timestamp()+60,
                "error":"GitHub temporarily limited update checks."
            }),
        )
        .unwrap();
        assert!(manager
            .install("reddit")
            .unwrap_err()
            .contains("temporarily limited"));
        let state = manager.read_state().unwrap();
        assert!(state.errors.is_empty());
        assert!(state.source_errors.contains_key("reddit"));
        assert!(state.installed.is_empty());
        let dashboard = manager
            .refresh_with(|_, _| {
                Ok(RemoteRevision {
                    commit: "a".repeat(40),
                    etag: None,
                })
            })
            .unwrap();
        assert!(dashboard
            .catalog
            .iter()
            .find(|entry| entry.id == "reddit")
            .unwrap()
            .error
            .is_none());
        assert!(manager.read_state().unwrap().installed.is_empty());
    }

    #[test]
    fn guided_setup_validates_before_writing_and_encrypts_only_local_configuration() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let spec = crate::setup::legacy(&catalog::entry("reddit").unwrap()).unwrap();
        let mut env = spec.profiles[2].values.clone();
        env.insert("REDDIT_CLIENT_ID".into(), "fixture-application".into());
        env.insert(
            "REDDIT_CLIENT_SECRET".into(),
            "fixture-private-value".into(),
        );
        env.insert("REDDIT_TIMEOUT_MS".into(), "15000".into());
        manager
            .save_setup("reddit", "oauth-app", env.clone())
            .unwrap();
        assert_eq!(manager.get_config("reddit").unwrap(), env);
        let config_path = directory.path().join("config/reddit.json");
        let original = fs::read(&config_path).unwrap();
        #[cfg(windows)]
        assert!(!String::from_utf8_lossy(&original).contains("fixture-private-value"));
        let state_before = manager.read_state().unwrap();
        assert!(!serde_json::to_string(&state_before)
            .unwrap()
            .contains("fixture-private-value"));

        let mut missing = env.clone();
        missing.remove("REDDIT_CLIENT_SECRET");
        assert!(manager.save_setup("reddit", "oauth-app", missing).is_err());
        assert!(manager
            .save_setup("reddit", "unknown", env.clone())
            .is_err());
        assert!(manager.save_setup("reddit", "archive", env).is_err());
        assert_eq!(fs::read(&config_path).unwrap(), original);
        assert_eq!(
            serde_json::to_value(manager.read_state().unwrap()).unwrap(),
            serde_json::to_value(state_before).unwrap()
        );

        let mut archive = spec.profiles[0].values.clone();
        archive.insert("REDDIT_TIMEOUT_MS".into(), "15000".into());
        manager
            .save_setup("reddit", "archive", archive.clone())
            .unwrap();
        assert_eq!(manager.get_config("reddit").unwrap(), archive);
        assert!(!manager
            .get_config("reddit")
            .unwrap()
            .contains_key("REDDIT_CLIENT_SECRET"));
    }

    #[test]
    fn setup_metadata_survives_revision_storage_and_legacy_revisions_still_load() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let mut current = fixture_revision("reddit", 'a');
        let mut legacy = serde_json::to_value(&current).unwrap();
        legacy.as_object_mut().unwrap().remove("setup");
        assert!(serde_json::from_value::<Revision>(legacy)
            .unwrap()
            .setup
            .is_none());
        current.setup = crate::setup::legacy(&catalog::entry("reddit").unwrap());
        let expected = serde_json::to_value(&current.setup).unwrap();
        let mut state = State::default();
        state.installed.insert(
            "reddit".into(),
            Installation {
                current,
                previous: Some(fixture_revision("reddit", 'b')),
                blocked_commit: None,
            },
        );
        manager.save(&state).unwrap();
        let dashboard = manager.dashboard().unwrap();
        let reddit = dashboard
            .catalog
            .iter()
            .find(|item| item.id == "reddit")
            .unwrap();
        assert_eq!(serde_json::to_value(&reddit.setup).unwrap(), expected);
        assert_eq!(reddit.config_fields.len(), 5);
    }

    #[test]
    fn cancelled_install_reports_terminal_state_preserves_previous_config_and_allows_retry() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let mut state = State::default();
        state.installed.insert(
            "reddit".into(),
            Installation {
                current: fixture_revision("reddit", 'a'),
                previous: Some(fixture_revision("reddit", 'b')),
                blocked_commit: None,
            },
        );
        manager.save(&state).unwrap();
        manager
            .save_config(
                "reddit",
                BTreeMap::from([("REDDIT_CLIENT_ID".into(), "fixture-preserved".into())]),
            )
            .unwrap();
        let config = manager.get_config("reddit").unwrap();
        let retained = manager.read_state().unwrap().installed["reddit"].clone();
        let registry = manager.install_jobs.clone();
        let observed = Arc::new(Mutex::new(Vec::new()));
        let events = observed.clone();
        manager.set_reporter(Arc::new(move |progress| {
            if progress.stage == "checking" {
                assert!(
                    registry
                        .cancel("reddit", progress.operation_id.as_deref().unwrap())
                        .unwrap()
                        .accepted
                );
            }
            events.lock().unwrap().push(progress);
        }));
        assert_eq!(
            manager.install("reddit").unwrap_err(),
            crate::install_jobs::CANCELLED
        );
        let after = manager.read_state().unwrap();
        assert_eq!(
            serde_json::to_value(&after.installed["reddit"]).unwrap(),
            serde_json::to_value(retained).unwrap()
        );
        assert_eq!(manager.get_config("reddit").unwrap(), config);
        assert!(!after.errors.contains_key("reddit"));
        assert_eq!(after.activity.first().unwrap().kind, "cancelled");
        let events = observed.lock().unwrap();
        assert_eq!(events.last().unwrap().stage, "cancelled");
        assert!(!events.last().unwrap().cancellable);
        assert!(!events.iter().any(|event| event.stage == "complete"));
        assert!(manager.dashboard().unwrap().busy.is_empty());
        assert!(manager.install_jobs.view("reddit").is_none());
        assert!(manager.busy_guard("reddit").is_ok());
    }
    #[test]
    fn cancellation_after_preparation_prevents_activation_and_shared_cache_deletion() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let mut state = State::default();
        state.installed.insert(
            "reddit".into(),
            Installation {
                current: fixture_revision("reddit", 'a'),
                previous: None,
                blocked_commit: None,
            },
        );
        manager.save(&state).unwrap();
        let state_bytes = fs::read(directory.path().join("state.json")).unwrap();
        let shared = directory.path().join("cache/npm/peer-entry");
        fs::create_dir_all(shared.parent().unwrap()).unwrap();
        fs::write(&shared, b"peer").unwrap();
        let guard = manager
            .install_jobs
            .begin("reddit", directory.path())
            .unwrap();
        manager
            .cancel_install("reddit", &guard.job.operation_id)
            .unwrap();
        let revision = fixture_revision("reddit", 'c');
        assert_eq!(
            manager
                .activate_prepared(
                    &catalog::entry("reddit").unwrap(),
                    RemoteRevision {
                        commit: revision.commit.clone(),
                        etag: None
                    },
                    Some(revision),
                    InstallMode::Explicit
                )
                .unwrap_err(),
            crate::install_jobs::CANCELLED
        );
        assert_eq!(
            fs::read(directory.path().join("state.json")).unwrap(),
            state_bytes
        );
        assert_eq!(fs::read(shared).unwrap(), b"peer");
    }
    #[test]
    fn app_update_leases_refuse_live_current_and_retained_sessions_and_release_cleanly() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let current = fixture_revision("reddit", 'a');
        let retained = "b".repeat(40);
        let mut state = State::default();
        state.installed.insert(
            "reddit".into(),
            Installation {
                current: current.clone(),
                previous: None,
                blocked_commit: None,
            },
        );
        manager.save(&state).unwrap();
        fs::create_dir_all(directory.path().join("packages/reddit").join(&retained)).unwrap();
        for commit in [&current.commit, &retained] {
            let active = io::locked_file(&manager.usage_path("reddit", commit), false).unwrap();
            let error = manager.app_update_leases().err().unwrap();
            assert!(error.contains("still running"));
            drop(active);
            let leases = manager.app_update_leases().unwrap();
            assert!(io::locked_file(&manager.usage_path("reddit", commit), false).is_err());
            drop(leases);
            assert!(io::locked_file(&manager.usage_path("reddit", commit), false).is_ok());
        }
        // A retained lock without an existing package directory is checked too.
        let detached = "c".repeat(40);
        let active = io::locked_file(&manager.usage_path("reddit", &detached), false).unwrap();
        assert!(manager.app_update_leases().is_err());
        drop(active);
        assert!(manager.app_update_leases().is_ok());
    }

    #[cfg(windows)]
    fn fixture_tracked_session(
        root: &Path,
        id: &str,
        commit: &str,
        active_requests: usize,
    ) -> (Vec<fs::File>, PathBuf) {
        let directory = root.join("sessions").join(id);
        let token = uuid::Uuid::new_v4().to_string();
        let live_path = directory.join(format!("{token}.live"));
        let locks = vec![
            io::locked_file(&live_path, true).unwrap(),
            crate::mcp_usage::revision_lease(
                &root.join("locks").join(id).join(format!("{commit}.lock")),
            )
            .unwrap(),
        ];
        io::atomic_json(
            &directory.join(format!("{token}.json")),
            &json!({"schema":1,"sessionId":token,"commit":commit,"clientId":"codex",
                "activeRequests":active_requests,"phase":if active_requests > 0 {"working"} else {"idle"}}),
        )
        .unwrap();
        (locks, live_path)
    }

    #[test]
    #[cfg(windows)]
    fn app_update_retires_idle_current_retained_and_disconnected_sessions_without_removing_packages(
    ) {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let current = fixture_revision("reddit", 'a');
        let mut state = State::default();
        state.installed.insert(
            "reddit".into(),
            Installation {
                current: current.clone(),
                previous: None,
                blocked_commit: None,
            },
        );
        manager.save(&state).unwrap();
        let state_bytes = fs::read(directory.path().join("state.json")).unwrap();
        let retained = "b".repeat(40);
        let retained_dir = directory.path().join("packages/reddit").join(&retained);
        fs::create_dir_all(&retained_dir).unwrap();
        fs::write(retained_dir.join("keep.txt"), b"retained package").unwrap();

        let mut relays = Vec::new();
        // UnknownCheats has no installation or client configuration at all:
        // disconnecting/removing a pointer does not end a cached live process.
        for (id, commit) in [
            ("reddit", &current.commit),
            ("reddit", &retained),
            ("unknowncheats", &"c".repeat(40)),
        ] {
            let (locks, live_path) = fixture_tracked_session(directory.path(), id, commit, 0);
            let stop_path = directory.path().join("sessions").join(id).join("stop.json");
            relays.push(std::thread::spawn(move || {
                let deadline = std::time::Instant::now() + Duration::from_secs(3);
                while !stop_path.exists() {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "Idle relay was not retired"
                    );
                    std::thread::sleep(Duration::from_millis(10));
                }
                drop(locks);
                fs::remove_file(live_path.with_extension("json")).unwrap();
                fs::remove_file(live_path).unwrap();
            }));
        }
        let leases = manager.app_update_leases().unwrap();
        for relay in relays {
            relay.join().unwrap();
        }
        assert_eq!(
            fs::read(directory.path().join("state.json")).unwrap(),
            state_bytes
        );
        assert_eq!(
            fs::read(retained_dir.join("keep.txt")).unwrap(),
            b"retained package"
        );
        assert!(io::locked_file(
            &crate::mcp_usage::gate_path(directory.path(), "reddit"),
            false
        )
        .is_err());
        assert!(
            crate::mcp_usage::revision_lease(&manager.usage_path("reddit", &current.commit))
                .is_err()
        );
        assert!(manager
            .mcp_usage()
            .unwrap()
            .iter()
            .all(|usage| usage.sessions.is_empty()));
        drop(leases);
        assert!(io::locked_file(
            &crate::mcp_usage::gate_path(directory.path(), "reddit"),
            false
        )
        .is_ok());
        assert!(
            crate::mcp_usage::revision_lease(&manager.usage_path("reddit", &current.commit))
                .is_ok()
        );
    }

    #[test]
    #[cfg(windows)]
    fn app_update_preflights_all_requests_and_unknown_sessions_before_retiring_any_idle_relay() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let (idle, idle_path) =
            fixture_tracked_session(directory.path(), "reddit", &"a".repeat(40), 0);
        let idle_stop = directory.path().join("sessions/reddit/stop.json");
        // Even if a sidecar disagrees with the request gate, its positive count
        // fails closed. Real in-flight calls are rejected by the gate first.
        let (active, active_path) =
            fixture_tracked_session(directory.path(), "unknowncheats", &"b".repeat(40), 1);
        assert!(manager
            .app_update_leases()
            .unwrap_err()
            .contains("unfinished"));
        assert!(!idle_stop.exists());
        drop(active);
        fs::write(active_path.with_extension("json"), b"stale invalid record").unwrap();
        // Unlocked stale sidecars are cleaned; a truly legacy lease still blocks.
        let legacy =
            io::locked_file(&manager.usage_path("unknowncheats", &"c".repeat(40)), false).unwrap();
        assert!(manager
            .app_update_leases()
            .unwrap_err()
            .contains("older or unmonitored"));
        assert!(!idle_stop.exists());
        assert!(!active_path.exists());
        drop(legacy);
        // A live but unreadable sidecar also fails closed before any stop token.
        fs::write(idle_path.with_extension("json"), b"unreadable live record").unwrap();
        assert!(manager
            .app_update_leases()
            .unwrap_err()
            .contains("older or unmonitored"));
        assert!(!idle_stop.exists());
        drop(idle);
    }

    #[test]
    fn app_update_refuses_pending_call_or_handshake_and_releases_preflight_gates() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let request = io::locked_file(
            &crate::mcp_usage::gate_path(directory.path(), "reddit"),
            false,
        )
        .unwrap();
        assert!(manager
            .app_update_leases()
            .unwrap_err()
            .contains("handshake"));
        for entry in catalog::catalog() {
            assert!(!directory
                .path()
                .join("sessions")
                .join(entry.id)
                .join("stop.json")
                .exists());
            if entry.id != "reddit" {
                assert!(io::locked_file(
                    &crate::mcp_usage::gate_path(directory.path(), entry.id),
                    true
                )
                .is_ok());
            }
        }
        drop(request);
        assert!(manager.app_update_leases().is_ok());
    }

    #[test]
    fn app_update_leases_refuse_install_and_client_writes_without_taking_other_leases() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        for path in [
            "locks/operations/reddit.lock",
            "client-connections/operation.lock",
            "operation.lock",
        ] {
            let active = io::locked_file(&directory.path().join(path), true).unwrap();
            assert!(manager.app_update_leases().is_err(), "{path}");
            drop(active);
            let leases = manager.app_update_leases().unwrap();
            assert!(io::locked_file(&directory.path().join(path), true).is_err());
            drop(leases);
            assert!(io::locked_file(&directory.path().join(path), true).is_ok());
        }
    }

    #[test]
    fn automatic_connection_failure_is_reported_without_failing_the_installation() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let mut state = State::default();
        state.installed.insert(
            "reddit".into(),
            Installation {
                current: fixture_revision("reddit", 'a'),
                previous: None,
                blocked_commit: None,
            },
        );
        manager.save(&state).unwrap();
        manager.synchronize_new_install_with("reddit", "Reddit MCP", || {
            Err("private-path-and-credential".into())
        });
        let updated = manager.read_state().unwrap();
        assert!(updated.installed.contains_key("reddit"));
        assert!(updated.errors.is_empty());
        assert_eq!(updated.activity.len(), 1);
        assert_eq!(updated.activity[0].kind, "client-sync-error");
        assert_eq!(updated.activity[0].mcp_id.as_deref(), Some("reddit"));
        assert!(!updated.activity[0]
            .message
            .contains("private-path-and-credential"));
    }

    #[test]
    fn connection_activity_reports_success_and_preserves_peer_installation_state() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let ready = Arc::new(std::sync::Barrier::new(3));
        let mut workers = Vec::new();
        for id in ["reddit", "elhacker"] {
            let manager = manager.clone();
            let ready = ready.clone();
            workers.push(std::thread::spawn(move || {
                let revision = fixture_revision(id, 'a');
                manager
                    .activate_prepared(
                        &catalog::entry(id).unwrap(),
                        RemoteRevision {
                            commit: revision.commit.clone(),
                            etag: None,
                        },
                        Some(revision),
                        InstallMode::Explicit,
                    )
                    .unwrap();
                ready.wait();
                manager.synchronize_new_install_with(id, id, || {
                    Ok(vec![crate::clients::AutoSyncOutcome {
                        client_name: "Fixture client".into(),
                        restart_hint: "Start a new session.".into(),
                        result: Ok(crate::clients::ConnectionResult {
                            client_id: "fixture".into(),
                            added: vec![format!("xim3k-{id}")],
                            unchanged: vec![],
                            conflicts: vec![],
                            backup_path: None,
                            operation_id: None,
                            message: String::new(),
                            runtime: crate::client_runtime::ClientRuntime::default(),
                        }),
                    }])
                });
            }));
        }
        ready.wait();
        for worker in workers {
            worker.join().unwrap();
        }
        let state = manager.read_state().unwrap();
        assert_eq!(state.installed.len(), 2);
        let outcomes = state
            .activity
            .iter()
            .filter(|item| item.kind == "client-sync")
            .collect::<Vec<_>>();
        assert_eq!(outcomes.len(), 2);
        assert!(outcomes
            .iter()
            .all(|item| item.message.contains("Start a new session.")));
        assert!(state.errors.is_empty());
    }

    #[test]
    fn stale_automatic_candidates_never_reinstall_or_override_newer_choices() {
        for change in [
            "uninstall",
            "disabled",
            "newer",
            "rollback",
            "already-current",
        ] {
            let directory = tempfile::tempdir().unwrap();
            let manager = fixture_manager(directory.path());
            let mut state = State::default();
            state.installed.insert(
                "reddit".into(),
                Installation {
                    current: fixture_revision("reddit", 'a'),
                    previous: None,
                    blocked_commit: None,
                },
            );
            let candidate = "b".repeat(40);
            state.latest.insert(
                "reddit".into(),
                RemoteRevision {
                    commit: candidate.clone(),
                    etag: None,
                },
            );
            manager.save(&state).unwrap();
            // The scheduler captured candidate B before these user changes.
            match change {
                "uninstall" => {
                    manager.uninstall("reddit").unwrap();
                }
                "disabled" => {
                    manager
                        .preferences(Preferences { auto_update: false })
                        .unwrap();
                }
                "newer" => {
                    state.latest.get_mut("reddit").unwrap().commit = "c".repeat(40);
                    manager.save(&state).unwrap();
                }
                "rollback" => {
                    state.installed.get_mut("reddit").unwrap().blocked_commit =
                        Some(candidate.clone());
                    manager.save(&state).unwrap();
                }
                "already-current" => {
                    state.installed.get_mut("reddit").unwrap().current.commit = candidate.clone();
                    manager.save(&state).unwrap();
                }
                _ => unreachable!(),
            }
            let expected = fs::read(directory.path().join("state.json")).unwrap();
            manager.set_reporter(Arc::new(|_| {
                panic!("A stale automatic candidate must stop before network/progress work");
            }));
            let result = manager
                .install_with_mode("reddit", InstallMode::Automatic(&candidate))
                .unwrap();
            assert!(result.busy.is_empty(), "{change}");
            assert_eq!(
                fs::read(directory.path().join("state.json")).unwrap(),
                expected,
                "{change}"
            );
            assert!(!directory.path().join("packages/reddit").exists());
        }
    }

    #[test]
    fn disabling_automatic_updates_during_preparation_blocks_activation() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let mut state = State::default();
        state.installed.insert(
            "reddit".into(),
            Installation {
                current: fixture_revision("reddit", 'a'),
                previous: None,
                blocked_commit: None,
            },
        );
        let candidate = "b".repeat(40);
        let remote = RemoteRevision {
            commit: candidate.clone(),
            etag: None,
        };
        state.latest.insert("reddit".into(), remote.clone());
        manager.save(&state).unwrap();
        let _operation = manager.busy_guard("reddit").unwrap();
        assert!(InstallMode::Automatic(&candidate).applicable(&state, "reddit"));
        // Preferences can change while the package's network/build work runs.
        manager
            .preferences(Preferences { auto_update: false })
            .unwrap();
        let expected = fs::read(directory.path().join("state.json")).unwrap();
        assert!(!manager
            .activate_prepared(
                &catalog::entry("reddit").unwrap(),
                remote.clone(),
                Some(fixture_revision("reddit", 'b')),
                InstallMode::Automatic(&candidate),
            )
            .unwrap());
        assert_eq!(
            fs::read(directory.path().join("state.json")).unwrap(),
            expected
        );
        // An explicit user-requested update remains available with auto-update off.
        assert!(manager
            .activate_prepared(
                &catalog::entry("reddit").unwrap(),
                remote,
                Some(fixture_revision("reddit", 'b')),
                InstallMode::Explicit,
            )
            .unwrap());
        assert_eq!(
            manager.read_state().unwrap().installed["reddit"]
                .current
                .commit,
            candidate
        );
    }

    #[test]
    fn independent_operations_overlap_and_duplicate_mcp_is_rejected() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let separate_process = fixture_manager(directory.path());
        let reddit = manager.busy_guard("reddit").unwrap();
        let elhacker = manager.busy_guard("elhacker").unwrap();
        let catalog = manager.busy_guard("catalog").unwrap();
        assert!(manager.busy_guard("reddit").is_err());
        assert!(separate_process.busy_guard("reddit").is_err());
        assert_eq!(manager.dashboard().unwrap().busy.len(), 3);
        drop(reddit);
        assert_eq!(
            serde_json::to_value(manager.dashboard().unwrap().busy).unwrap(),
            serde_json::json!(["elhacker", "catalog"])
        );
        assert!(separate_process.busy_guard("reddit").is_ok());
        drop(elhacker);
        drop(catalog);
        assert!(manager.dashboard().unwrap().busy.is_empty());
    }

    #[test]
    fn simultaneous_activations_merge_latest_state_and_preferences() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let ready = Arc::new(std::sync::Barrier::new(3));
        let mut operations = Vec::new();
        for (id, commit) in [("reddit", 'a'), ("elhacker", 'b')] {
            let manager = manager.clone();
            let ready = ready.clone();
            operations.push(std::thread::spawn(move || {
                let entry = catalog::entry(id).unwrap();
                let revision = fixture_revision(id, commit);
                let _operation = manager.busy_guard(id).unwrap();
                // Both jobs prepare using the same pre-install snapshot.
                assert!(manager.read_state().unwrap().installed.is_empty());
                ready.wait();
                manager.activate_prepared(
                    &entry,
                    RemoteRevision {
                        commit: revision.commit.clone(),
                        etag: None,
                    },
                    Some(revision),
                    InstallMode::Explicit,
                )
            }));
        }
        ready.wait();
        manager
            .preferences(Preferences { auto_update: false })
            .unwrap();
        for operation in operations {
            operation.join().unwrap().unwrap();
        }
        let state = manager.read_state().unwrap();
        assert_eq!(state.installed.len(), 2);
        assert_eq!(state.latest.len(), 2);
        assert_eq!(state.activity.len(), 2);
        assert!(!state.preferences.auto_update);
    }

    #[test]
    fn cleanup_never_removes_a_prepared_revision_from_an_active_job() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let revision = fixture_revision("reddit", 'a');
        let prepared = manager.revision_dir("reddit", &revision).unwrap();
        fs::create_dir_all(&prepared).unwrap();
        let operation = manager.busy_guard("reddit").unwrap();
        manager.cleanup();
        assert!(prepared.exists());
        drop(operation);
        manager.cleanup();
        assert!(!prepared.exists());
    }

    #[test]
    fn uninstall_preserves_other_mcps_data_settings_and_client_entries() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let mut state = State::default();
        for id in ["reddit", "elhacker"] {
            let revision = fixture_revision(id, 'a');
            let package = manager.revision_dir(id, &revision).unwrap();
            fs::create_dir_all(&package).unwrap();
            fs::write(package.join("entry.js"), "retained package").unwrap();
            state.installed.insert(
                id.into(),
                Installation {
                    current: revision,
                    previous: None,
                    blocked_commit: None,
                },
            );
        }
        manager.save(&state).unwrap();
        let sentinels = [
            "data/reddit/archive.db",
            "config/reddit.json",
            "client-connections/registrations.json",
        ];
        for relative in sentinels {
            let path = directory.path().join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "preserve these exact bytes").unwrap();
        }
        let result = manager.uninstall("reddit").unwrap();
        assert!(result.busy.is_empty());
        assert!(!directory.path().join("packages/reddit").exists());
        assert!(directory.path().join("packages/elhacker").exists());
        let state = manager.read_state().unwrap();
        assert!(!state.installed.contains_key("reddit"));
        assert!(state.installed.contains_key("elhacker"));
        for relative in sentinels {
            assert_eq!(
                fs::read_to_string(directory.path().join(relative)).unwrap(),
                "preserve these exact bytes"
            );
        }
        assert!(manager.uninstall("reddit").unwrap().busy.is_empty());
        assert_eq!(manager.read_state().unwrap().activity.len(), 1);
    }

    #[test]
    fn legacy_session_blocks_uninstall_without_claiming_observed_activity() {
        let directory = tempfile::tempdir().unwrap();
        let manager = fixture_manager(directory.path());
        let revision = fixture_revision("reddit", 'a');
        let package = manager.revision_dir("reddit", &revision).unwrap();
        fs::create_dir_all(&package).unwrap();
        let mut state = State::default();
        state.installed.insert(
            "reddit".into(),
            Installation {
                current: revision.clone(),
                previous: None,
                blocked_commit: None,
            },
        );
        manager.save(&state).unwrap();
        let original = fs::read(directory.path().join("state.json")).unwrap();
        let session =
            io::locked_file(&manager.usage_path("reddit", &revision.commit), false).unwrap();
        let error = manager.uninstall("reddit").err().unwrap();
        assert!(error.contains("still running"));
        assert_eq!(
            fs::read(directory.path().join("state.json")).unwrap(),
            original
        );
        assert!(package.exists());
        assert!(manager.dashboard().unwrap().busy.is_empty());
        drop(session);
        manager.uninstall("reddit").unwrap();
        assert!(!package.exists());
    }

    #[test]
    fn diagnostics_excludes_paths_settings_and_error_content() {
        let directory = tempfile::tempdir().unwrap();
        let manager = Manager {
            root: directory.path().to_path_buf(),
            client: io::http_client().unwrap(),
            busy: Default::default(),
            install_jobs: Default::default(),
            runtime: Arc::new(Mutex::new(RuntimeInfo {
                ready: true,
                node_version: Some("v24.1.0".into()),
                path: Some("private-executable-location".into()),
                npm_cli: Some("private-package-manager-location".into()),
                managed: true,
                ..Default::default()
            })),
            reporter: Default::default(),
            studio_launcher: None,
        };
        let mut state = State::default();
        state
            .errors
            .insert("reddit".into(), "private-saved-credential".into());
        state.add_activity(None, "error", "private-activity-content".into());
        manager.save(&state).unwrap();
        let value = manager.diagnostics().unwrap();
        let text = value.to_string();
        assert!(!text.contains("private-"));
        assert!(!text.contains(&directory.path().to_string_lossy().to_string()));
        assert!(value.get("dataDirectory").is_none());
        assert!(value["runtime"].get("path").is_none());
        assert_eq!(value["pathsRedacted"], true);
        assert_eq!(value["runtime"]["nodeVersion"], "v24.1.0");
    }

    #[test]
    fn legacy_process_output_is_not_returned_or_resaved() {
        let directory = tempfile::tempdir().unwrap();
        let manager = Manager {
            root: directory.path().to_path_buf(),
            client: io::http_client().unwrap(),
            busy: Default::default(),
            install_jobs: Default::default(),
            runtime: Default::default(),
            reporter: Default::default(),
            studio_launcher: None,
        };
        let raw = "Installation process failed (exit code: 1). private-old-output";
        let mut state = State::default();
        state.errors.insert("reddit".into(), raw.into());
        state.add_activity(None, "error", raw.into());
        manager.save(&state).unwrap();
        let clean = manager.read_state().unwrap();
        assert!(!serde_json::to_string(&clean)
            .unwrap()
            .contains("private-old-output"));
        manager.save(&clean).unwrap();
        assert!(!fs::read_to_string(directory.path().join("state.json"))
            .unwrap()
            .contains("private-old-output"));
    }
    #[test]
    fn auto_update_enabled_by_default() {
        assert!(State::default().preferences.auto_update);
    }
    #[test]
    fn state_round_trip_preserves_previous() {
        let e = catalog::entry("reddit").unwrap();
        let r = Revision {
            commit: "a".repeat(40),
            version: "1.0.0".into(),
            installed_at: 123,
            tool_count: 20,
            node_path: "node".into(),
            source_sha256: "b".repeat(64),
            manifest: catalog::legacy_manifest(&e),
            setup: None,
        };
        let mut s = State::default();
        s.installed.insert(
            "reddit".into(),
            Installation {
                current: r.clone(),
                previous: Some(r),
                blocked_commit: Some("b".repeat(40)),
            },
        );
        let restored: State = serde_json::from_slice(&serde_json::to_vec(&s).unwrap()).unwrap();
        assert_eq!(
            restored.installed["reddit"]
                .previous
                .as_ref()
                .unwrap()
                .tool_count,
            20
        );
        assert_eq!(
            restored.installed["reddit"].blocked_commit,
            Some("b".repeat(40))
        );
    }
    #[test]
    fn rollback_hold_excludes_only_rejected_revision() {
        let entry = catalog::entry("reddit").unwrap();
        let current = Revision {
            commit: "a".repeat(40),
            version: "1.0.0".into(),
            installed_at: 1,
            tool_count: 1,
            node_path: "node".into(),
            source_sha256: "0".repeat(64),
            manifest: catalog::legacy_manifest(&entry),
            setup: None,
        };
        let install = Installation {
            current,
            previous: None,
            blocked_commit: Some("b".repeat(40)),
        };
        assert!(!should_auto_update(
            &install,
            &RemoteRevision {
                commit: "a".repeat(40),
                etag: None
            }
        ));
        assert!(!should_auto_update(
            &install,
            &RemoteRevision {
                commit: "b".repeat(40),
                etag: None
            }
        ));
        assert!(should_auto_update(
            &install,
            &RemoteRevision {
                commit: "c".repeat(40),
                etag: None
            }
        ));
    }
    #[test]
    fn activity_is_bounded() {
        let mut s = State::default();
        for _ in 0..200 {
            s.add_activity(None, "check", "checked".into());
        }
        assert_eq!(s.activity.len(), 100);
    }
    #[test]
    fn env_and_data_survive_version_locations() {
        let d = tempfile::tempdir().unwrap();
        let e = catalog::entry("reddit").unwrap();
        let env = health::effective_env(
            d.path(),
            &e,
            &catalog::legacy_manifest(&e),
            &BTreeMap::new(),
        )
        .unwrap();
        assert!(
            Path::new(&env["REDDIT_LOCAL_ARCHIVE_DB"]).starts_with(d.path().join("data/reddit"))
        );
        assert_eq!(env["TRANSPORT_TYPE"], "stdio");
    }
    #[test]
    fn cleanup_preserves_current_previous_and_live_revision() {
        let root = tempfile::tempdir().unwrap();
        let manager = Manager {
            root: root.path().to_path_buf(),
            client: io::http_client().unwrap(),
            busy: Default::default(),
            install_jobs: Default::default(),
            runtime: Default::default(),
            reporter: Default::default(),
            studio_launcher: None,
        };
        let entry = catalog::entry("reddit").unwrap();
        let revision = |commit: char| Revision {
            commit: commit.to_string().repeat(40),
            version: "1.0.0".into(),
            installed_at: 0,
            tool_count: 1,
            node_path: "node".into(),
            source_sha256: "0".repeat(64),
            manifest: catalog::legacy_manifest(&entry),
            setup: None,
        };
        let current = revision('a');
        let previous = revision('b');
        let stale = revision('c');
        let live = revision('d');
        for r in [&current, &previous, &stale, &live] {
            fs::create_dir_all(manager.revision_dir("reddit", r).unwrap()).unwrap();
        }
        let staged = root.path().join("packages/reddit/.stage-working");
        fs::create_dir_all(&staged).unwrap();
        let live_lock =
            io::locked_file(&manager.usage_path("reddit", &live.commit), false).unwrap();
        let mut state = State::default();
        state.installed.insert(
            "reddit".into(),
            Installation {
                current: current.clone(),
                previous: Some(previous.clone()),
                blocked_commit: None,
            },
        );
        manager.save(&state).unwrap();
        manager.prune_versions();
        assert!(manager.revision_dir("reddit", &current).unwrap().exists());
        assert!(manager.revision_dir("reddit", &previous).unwrap().exists());
        assert!(!manager.revision_dir("reddit", &stale).unwrap().exists());
        assert!(manager.revision_dir("reddit", &live).unwrap().exists());
        assert!(staged.exists());
        drop(live_lock);
        manager.prune_versions();
        assert!(!manager.revision_dir("reddit", &live).unwrap().exists());
    }

    #[test]
    fn system_source_follows_its_launcher_and_refuses_lifecycle_commands() {
        let root = tempfile::tempdir().unwrap();
        let launcher = root.path().join("mcp.bat");
        let mut manager = fixture_manager(root.path());
        manager.studio_launcher = Some(launcher.clone());
        let view = |manager: &Manager| {
            let dashboard = serde_json::to_value(manager.dashboard().unwrap()).unwrap();
            let items = dashboard["catalog"].as_array().unwrap().clone();
            assert!(items
                .iter()
                .filter(|m| m["id"] != "roblox-studio")
                .all(|m| m["source"] == "github" && m.get("systemStatus").is_none()));
            items
                .into_iter()
                .find(|m| m["id"] == "roblox-studio")
                .unwrap()
        };
        let missing = view(&manager);
        assert_eq!(missing["source"], "system");
        assert_eq!(missing["systemStatus"], "missing");
        assert_eq!(missing["installed"], false);
        assert!(!manager
            .client_config(None)
            .unwrap()
            .contains("roblox-studio"));
        assert!(manager
            .launch("roblox-studio")
            .unwrap_err()
            .starts_with("Roblox Studio was not found"));

        fs::write(&launcher, "").unwrap();
        let ready = view(&manager);
        assert_eq!(ready["systemStatus"], "ready");
        assert_eq!(ready["installed"], true);
        assert!(ready["toolCount"].is_null() && ready["installedVersion"].is_null());
        let config = manager.client_config(Some("roblox-studio")).unwrap();
        assert!(config.contains("xim3k-roblox-studio") && config.contains("--mcp"));

        let managed =
            "Roblox Studio's MCP server is built into Roblox Studio and is managed there.";
        assert_eq!(manager.install("roblox-studio").unwrap_err(), managed);
        assert_eq!(manager.rollback("roblox-studio").unwrap_err(), managed);
        assert_eq!(manager.uninstall("roblox-studio").unwrap_err(), managed);
        assert!(manager
            .mcp_usage()
            .unwrap()
            .iter()
            .any(|u| u.id == "roblox-studio"));
    }
}
