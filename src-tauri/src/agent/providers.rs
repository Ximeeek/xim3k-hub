//! Provider discovery, profile environments, CLI probing, model listing and usage lookup.
use super::{
    adapter::{Driver, Probe},
    cap, lock, now_ms, Agent, ModelList, Provider, ProviderStatus,
};
use crate::{io, usage::ProviderUsage};
use serde::Serialize;
use std::{
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

pub(super) const USAGE_TIMEOUT: Duration = Duration::from_secs(25);
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);
const MODELS_TTL: Duration = Duration::from_secs(300);
const STATUS_TTL: Duration = Duration::from_secs(60);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKindInfo {
    pub kind: &'static str,
    pub label: &'static str,
    pub installed: bool,
}

/// Env that points a provider CLI at an isolated profile directory; empty for default login.
pub(super) fn profile_env(driver: &Driver, profile_dir: Option<&str>) -> Vec<(String, String)> {
    let mut env = super::updates::probe_env(driver.kind);
    if let (Some(var), Some(dir)) = (driver.home_env, profile_dir) {
        env.push((var.to_owned(), dir.to_owned()));
        if driver.kind == "gemini" {
            env.extend([
                ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".into(), "1".into()),
                ("AGY_ACP_FORCE_FILE_STORAGE".into(), "1".into()),
                (
                    "SSH_CONNECTION".into(),
                    std::env::var("SSH_CONNECTION")
                        .unwrap_or_else(|_| "127.0.0.1 0 127.0.0.1 0".into()),
                ),
            ]);
        }
    }
    env
}

fn cli_search_dirs() -> Vec<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let npm = std::env::var_os("APPDATA").map(|a| PathBuf::from(a).join("npm"));
    let local = dirs::home_dir().map(|home| home.join(".local").join("bin"));
    let agy = std::env::var_os("LOCALAPPDATA").map(|a| PathBuf::from(a).join("agy").join("bin"));
    std::env::split_paths(&path)
        .chain(npm)
        .chain(local)
        .chain(agy)
        .chain(
            std::env::var_os("LOCALAPPDATA")
                .map(|a| PathBuf::from(a).join("Microsoft/WinGet/Links")),
        )
        .chain(dirs::home_dir().map(|h| h.join(".grok/bin")))
        .collect()
}

pub(super) fn find_cli_in(binaries: &[&str], dirs: &[PathBuf]) -> Option<PathBuf> {
    let exts: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ""]
    } else {
        &[""]
    };
    binaries
        .iter()
        .flat_map(|name| {
            dirs.iter().flat_map(move |dir| {
                exts.iter().filter_map(move |ext| {
                    if ext.is_empty() && cfg!(windows) {
                        let candidate = dir.join(name);
                        candidate.is_file().then_some(candidate)
                    } else if ext.is_empty() {
                        Some(dir.join(name))
                    } else if name.to_ascii_lowercase().ends_with(ext) {
                        None
                    } else {
                        Some(dir.join(format!("{name}{ext}")))
                    }
                })
            })
        })
        .find(|candidate| {
            // Grok also installs agent.exe. Never use that alias for Cursor.
            let grok_dir = candidate.parent().is_some_and(|p| p.ends_with(".grok/bin"));
            candidate.is_file() && (!grok_dir || binaries == ["grok"])
        })
        .or_else(|| {
            if binaries != ["grok"] {
                return None;
            }
            dirs.iter()
                .filter(|dir| dir.ends_with(".grok/bin"))
                .map(|d| d.join("agent.exe"))
                .find(|p| p.is_file())
        })
}

/// Resolves the first existing executable for `binaries` in PATH, npm, `~/.local/bin`, or `%LOCALAPPDATA%\agy\bin`.
pub(super) fn find_cli(binaries: &[&str]) -> Option<PathBuf> {
    let dirs = cli_search_dirs();
    find_cli_in(binaries, &dirs)
}

/// Exact id, else case-insensitive label, else kind; only instances open to delegation.
pub(super) fn resolve_delegate<'a>(providers: &'a [Provider], name: &str) -> Option<&'a Provider> {
    let name = name.trim();
    let allowed = || providers.iter().filter(|p| p.allow_sub_agent);
    allowed()
        .find(|p| p.id == name)
        .or_else(|| allowed().find(|p| p.label.eq_ignore_ascii_case(name)))
        .or_else(|| allowed().find(|p| p.kind.eq_ignore_ascii_case(name)))
}

/// Console command that signs a provider CLI in (new window, stays open).
pub(super) fn login_command(
    driver: &Driver,
    profile: Option<&str>,
    cli_path: Option<&Path>,
) -> Command {
    let exe = cli_path
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| {
            driver
                .binaries
                .first()
                .copied()
                .unwrap_or(driver.kind)
                .to_owned()
        });
    let mut command = io::command("cmd");
    command
        .args([
            "/c",
            "start",
            &format!("{} login", driver.kind),
            "cmd",
            "/k",
        ])
        .arg(exe)
        .args(driver.login_args);
    for (var, dir) in profile_env(driver, profile) {
        command.env(var, dir);
    }
    command
}

pub(super) fn auth_error(error: &str) -> bool {
    let text = error.to_ascii_lowercase();
    [
        "authentication required",
        "unauthorized",
        "not signed in",
        "login required",
        "connect claude code in providers",
        "-32000",
    ]
    .iter()
    .any(|v| text.contains(v))
}

thread_local! { static DEADLINE:std::cell::Cell<Option<Instant>>=const {std::cell::Cell::new(None)}; }
pub(super) fn with_deadline<T>(timeout: Duration, f: impl FnOnce() -> T) -> T {
    struct Reset(Option<Instant>);
    impl Drop for Reset {
        fn drop(&mut self) {
            DEADLINE.set(self.0);
        }
    }
    let _reset = Reset(DEADLINE.replace(Some(Instant::now() + timeout)));
    f()
}
pub(super) fn remaining(timeout: Duration) -> Duration {
    DEADLINE.get().map_or(timeout, |d| {
        timeout.min(d.saturating_duration_since(Instant::now()))
    })
}

pub(super) fn probe_version(
    cli: &Path,
    env: &[(String, String)],
    timeout: Duration,
) -> Result<String, String> {
    let mut cmd = io::command(cli);
    cmd.arg("--version")
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not run {}: {e}", cli.display()))?;
    let job = match io::ProcessJob::attach(&child) {
        Ok(job) => job,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };
    let output = Arc::new(Mutex::new(Vec::<u8>::new()));
    let (done_tx, done_rx) = mpsc::channel();
    let mut readers = 0;
    for mut pipe in [
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    ]
    .into_iter()
    .flatten()
    {
        readers += 1;
        let shared = Arc::clone(&output);
        let done = done_tx.clone();
        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let mut target = lock(&shared);
                if target.len() < 16_384 {
                    let room = 16_384 - target.len();
                    target.extend_from_slice(&buf[..n.min(room)]);
                }
            }
            let _ = done.send(());
        });
    }
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(e) => {
                drop(job);
                let _ = child.kill();
                let _ = child.wait();
                return Err(e.to_string());
            }
        }
        if started.elapsed() > timeout {
            drop(job);
            let _ = child.kill();
            let _ = child.wait();
            return Err("CLI version check timed out.".into());
        }
        thread::sleep(Duration::from_millis(25));
    };
    drop(job);
    let drain_deadline = (started + timeout).min(Instant::now() + Duration::from_secs(2));
    for _ in 0..readers {
        let remaining = drain_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || done_rx.recv_timeout(remaining).is_err() {
            break;
        }
    }
    let bytes = lock(&output);
    let text = String::from_utf8_lossy(&bytes).trim().to_owned();
    if !status.success() {
        return Err(if text.is_empty() {
            format!("CLI exited with status {status}.")
        } else {
            cap(&text, 300)
        });
    }
    Ok(cap(&text, 120))
}

/// Official npm package that publishes a provider CLI.
fn npm_package(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "claude" => "@anthropic-ai/claude-code",
        "codex" => "@openai/codex",
        "opencode" => "opencode-ai",
        "pi" => "@earendil-works/pi-coding-agent",
        _ => return None,
    })
}

/// Leading numeric components of the first version-like token ("codex-cli 0.167.0" -> [0, 167, 0]).
pub(super) fn parse_version(text: &str) -> Option<Vec<u64>> {
    let token = text
        .split_whitespace()
        .map(|t| t.trim_start_matches('v'))
        .find(|t| t.starts_with(|c: char| c.is_ascii_digit()) && t.contains('.'))?;
    let mut parts = Vec::new();
    for part in token.split('.') {
        let digits = part.chars().take_while(char::is_ascii_digit).count();
        let Ok(number) = part[..digits].parse() else {
            break;
        };
        parts.push(number);
        // "0-alpha" ends the numeric core: later components belong to the pre-release tag.
        if digits < part.len() {
            break;
        }
    }
    (parts.len() >= 2).then_some(parts)
}

const LATEST_OK_TTL: Duration = Duration::from_secs(15 * 60);
const LATEST_FAILED_TTL: Duration = Duration::from_secs(600);
type LatestEntry = (&'static str, Instant, Option<String>);
static LATEST_CACHE: Mutex<Vec<LatestEntry>> = Mutex::new(Vec::new());

/// Newest published version of the provider's CLI, cached; `None` when unknown or offline.
pub(super) fn latest_cli_version(kind: &'static str) -> Option<String> {
    if cfg!(test) {
        return None;
    }
    let cached = lock(&LATEST_CACHE)
        .iter()
        .find(|(name, ..)| *name == kind)
        .map(|(_, at, version)| (at.elapsed(), version.clone()));
    if let Some((age, version)) = cached {
        let ttl = if version.is_some() {
            LATEST_OK_TTL
        } else {
            LATEST_FAILED_TTL
        };
        if age < ttl {
            return version;
        }
    }
    let version = match npm_package(kind) {
        Some(package) => fetch_latest(package),
        None => super::updates::version_feed(kind),
    }
    .filter(|value| parse_version(value).is_some());
    let mut cache = lock(&LATEST_CACHE);
    cache.retain(|(name, ..)| *name != kind);
    cache.push((kind, Instant::now(), version.clone()));
    version
}

fn fetch_latest(package: &str) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct Latest {
        version: String,
    }
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(6))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?
        .get(format!("https://registry.npmjs.org/{package}/latest"))
        .send()
        .ok()?
        .error_for_status()
        .ok()?
        .json::<Latest>()
        .ok()
        .map(|latest| latest.version)
        .filter(|version| parse_version(version).is_some())
}

impl Agent {
    pub fn provider_kinds(&self) -> Vec<ProviderKindInfo> {
        let dirs = cli_search_dirs();
        provider_kinds_in(&dirs)
    }

    /// Adds default instances for provider CLIs installed on this machine.
    pub fn seed_detected(&self) {
        let dirs = cli_search_dirs();
        let found: Vec<&'static Driver> = super::adapters::DRIVERS
            .iter()
            .copied()
            .filter(|driver| find_cli_in(driver.binaries, &dirs).is_some())
            .collect();
        if self.with(|s| s.seed_providers(&found)) && self.flush().is_ok() {
            self.emit_state();
        }
    }

    pub(super) fn resolve_driver(&self, kind: &str) -> Result<&'static Driver, String> {
        let real = super::adapters::driver(kind)
            .ok_or_else(|| format!("Unknown provider kind '{}'.", cap(kind, 40)))?;
        #[cfg(test)]
        if let Some(&driver) = self.0.test_driver.get() {
            return Ok(driver);
        }
        Ok(real)
    }

    pub(super) fn provider_profile(&self, id: &str) -> Result<(String, Option<String>), String> {
        self.with(|s| {
            s.provider(id)
                .map(|p| (p.kind.clone(), p.profile_dir.clone()))
        })
    }

    pub(super) fn cli_for(&self, driver: &Driver) -> Result<PathBuf, String> {
        #[cfg(test)]
        if self.0.test_driver.get().is_some() {
            return Ok(PathBuf::from(
                driver.binaries.first().copied().unwrap_or(driver.kind),
            ));
        }
        if let Some(path) = find_cli(driver.binaries) {
            return Ok(path);
        }
        let bin = driver.binaries.first().copied().unwrap_or(driver.kind);
        Err(format!(
            "{} CLI not found: install it and make sure `{bin}` is on PATH.",
            driver.label
        ))
    }

    pub fn provider_status(&self, id: &str) -> Result<ProviderStatus, String> {
        let (kind, profile) = self.provider_profile(id)?;
        if kind == "api" {
            return Ok(ProviderStatus {
                installed: true,
                version: Some("API".into()),
                error: None,
                latest: None,
                outdated: false,
            });
        }
        if let Some((at, status)) = lock(&self.0.status_cache).get(id) {
            if at.elapsed() < STATUS_TTL {
                return Ok(status.clone());
            }
        }
        let driver = self.resolve_driver(&kind)?;
        let Some(cli) = find_cli(driver.binaries) else {
            return Ok(ProviderStatus {
                installed: false,
                version: None,
                error: Some(format!("{} CLI was not found on PATH.", driver.label)),
                latest: None,
                outdated: false,
            });
        };
        let env = profile_env(driver, profile.as_deref());
        let status = match probe_version(&cli, &env, PROBE_TIMEOUT) {
            Ok(version) => {
                let latest = latest_cli_version(driver.kind);
                let outdated = matches!(
                    (parse_version(&version), latest.as_deref().and_then(parse_version)),
                    (Some(installed), Some(newest)) if installed < newest
                );
                ProviderStatus {
                    installed: true,
                    version: (!version.is_empty()).then_some(version),
                    error: None,
                    latest,
                    outdated,
                }
            }
            Err(error) => ProviderStatus {
                installed: false,
                version: None,
                error: Some(error),
                latest: None,
                outdated: false,
            },
        };
        if status.installed {
            lock(&self.0.status_cache).insert(id.into(), (Instant::now(), status.clone()));
        }
        Ok(status)
    }

    /// Models the provider offers, cached per instance for `MODELS_TTL`.
    pub(super) fn models_within(&self, id: &str, timeout: Duration) -> Result<ModelList, String> {
        let (kind, profile) = self.provider_profile(id)?;
        if kind == "api" {
            return super::api::models(profile.as_deref());
        }
        let gate = lock(&self.0.discovery)
            .entry(id.into())
            .or_default()
            .clone();
        let _guard = lock(&gate);
        let required = || ModelList {
            authentication_required: true,
            models: vec![],
            error: Some("Authentication required".into()),
        };
        if self.with(|s| s.data.auth_required.contains(id)) {
            return Ok(required());
        }
        if let Some((at, models)) = lock(&self.0.models_cache).get(id) {
            if at.elapsed() < MODELS_TTL {
                return Ok(ModelList {
                    authentication_required: false,
                    models: models.clone(),
                    error: None,
                });
            }
        }
        let driver = self.resolve_driver(&kind)?;
        let cli = match self.cli_for(driver) {
            Ok(cli) => cli,
            Err(error) => {
                return Ok(ModelList {
                    authentication_required: false,
                    models: Vec::new(),
                    error: Some(error),
                });
            }
        };
        let env = profile_env(driver, profile.as_deref());
        let probe = Probe { cli, env };
        let started = Instant::now();
        let result = with_deadline(timeout, || (driver.models)(&probe));
        let result = if started.elapsed() > timeout {
            Err("The agent did not answer in time.".into())
        } else {
            result
        };
        Ok(match result {
            Ok(models) => {
                lock(&self.0.models_cache).insert(id.into(), (Instant::now(), models.clone()));
                ModelList {
                    authentication_required: false,
                    models,
                    error: None,
                }
            }
            Err(error) if auth_error(&error) => {
                self.with(|s| {
                    s.data.auth_required.insert(id.into());
                    s.dirty_data = true;
                });
                self.flush_soon();
                required()
            }
            Err(error) => ModelList {
                authentication_required: false,
                models: Vec::new(),
                error: Some(cap(&error, 500)),
            },
        })
    }

    /// Plan limits and token totals per provider instance (all when `provider_id` is None).
    pub fn usage(&self, provider_id: Option<&str>) -> Result<Vec<ProviderUsage>, String> {
        self.usage_inner(provider_id, false)
    }

    pub(super) fn usage_inner(
        &self,
        provider_id: Option<&str>,
        force: bool,
    ) -> Result<Vec<ProviderUsage>, String> {
        let all = self.with(|s| {
            let target = |p: &Provider| (p.id.clone(), p.kind.clone(), p.profile_dir.clone());
            match provider_id {
                Some(id) => s.provider(id).map(|p| vec![target(p)]),
                None => Ok(s
                    .data
                    .providers
                    .iter()
                    .filter(|p| p.enabled)
                    .map(target)
                    .collect()),
            }
        })?;
        for batch in all.chunks(3) {
            thread::scope(|scope| {
                for (id, kind, profile) in batch {
                    if kind != "api" {
                        scope.spawn(move || {
                            let check = lock(&self.0.quota_checks)
                                .entry(id.clone())
                                .or_default()
                                .clone();
                            let _guard = lock(&check);
                            if !force && !lock(&self.0.usage).is_stale(id, now_ms()) {
                                return;
                            }
                            if self.with(|state| state.updating_providers.contains(kind)) {
                                return;
                            }
                            let generation = lock(&self.0.usage).generation(id);
                            let read = (|| {
                                let driver = self.resolve_driver(kind)?;
                                let cli = self.cli_for(driver)?;
                                let env = profile_env(driver, profile.as_deref());
                                let probe = Probe { cli, env };
                                with_deadline(USAGE_TIMEOUT, || (driver.usage)(&probe))
                            })();
                            self.with(|state| {
                                if state.provider(id).is_err() {
                                    return;
                                }
                                let mut usage = lock(&self.0.usage);
                                if usage.generation(id) != generation {
                                    return;
                                }
                                match read {
                                    Ok(limits) => {
                                        if usage.subject(id).is_some()
                                            && usage.subject(id) != limits.subject.as_deref()
                                        {
                                            state.data.budgets.invalidate(id);
                                            state.dirty_data = true;
                                        }
                                        usage.set_limits(id, limits, now_ms())
                                    }
                                    Err(_) => usage.set_failed(
                                        id,
                                        "Could not read quota from this provider.".into(),
                                        now_ms(),
                                    ),
                                }
                            });
                        });
                    }
                }
            });
        }
        for (id, ..) in &all {
            self.observe_limits(id)
        }
        let usage = lock(&self.0.usage);
        let now = now_ms();
        Ok(all.iter().map(|(id, ..)| usage.snapshot(id, now)).collect())
    }

    pub fn provider_login(&self, id: &str) -> Result<(), String> {
        let (kind, profile) = self.provider_profile(id)?;
        if self.with(|state| state.updating_providers.contains(&kind)) {
            return Err("Wait for the provider update to finish before signing in.".into());
        }
        if !cfg!(windows) {
            return Err("Opening a login terminal is not supported on this platform yet.".into());
        }
        let driver = self.resolve_driver(&kind)?;
        if kind == "grok" {
            return Err("Use the Grok sign-in dialog.".into());
        }
        let cli = find_cli(driver.binaries);
        login_command(driver, profile.as_deref(), cli.as_deref())
            .status()
            .map_err(|e| format!("Could not open a terminal: {e}"))?;
        self.with(|s| {
            s.data.auth_required.remove(id);
            s.dirty_data = true;
        });
        lock(&self.0.models_cache).remove(id);
        self.flush_soon();
        Ok(())
    }
}

pub(super) fn provider_kinds_in(dirs: &[PathBuf]) -> Vec<ProviderKindInfo> {
    super::adapters::DRIVERS
        .iter()
        .map(|driver| ProviderKindInfo {
            kind: driver.kind,
            label: driver.label,
            installed: find_cli_in(driver.binaries, dirs).is_some(),
        })
        .collect()
}

#[cfg(test)]
mod version_tests {
    use super::{npm_package, parse_version};

    #[test]
    fn parses_versions_from_cli_output() {
        assert_eq!(parse_version("codex-cli 0.167.0"), Some(vec![0, 167, 0]));
        assert_eq!(
            parse_version("2.1.337 (Claude Code)"),
            Some(vec![2, 1, 337])
        );
        assert_eq!(parse_version("v1.5.30"), Some(vec![1, 5, 30]));
        assert_eq!(parse_version("0.178.0-alpha.2"), Some(vec![0, 178, 0]));
        assert_eq!(parse_version("no version here"), None);
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn compares_versions_numerically() {
        let older = |a, b| parse_version(a) < parse_version(b);
        assert!(older("0.167.0", "0.177.3"));
        assert!(older("2.1.9", "2.1.10"));
        assert!(!older("2.1.346", "2.1.337"));
        assert!(!older("1.0.0", "1.0.0"));
    }

    #[test]
    fn grok_agent_alias_cannot_be_probed_by_cursor() {
        let root = tempfile::tempdir().unwrap();
        let dirs = [root.path().join(".grok/bin")];
        std::fs::create_dir_all(&dirs[0]).unwrap();
        std::fs::write(dirs[0].join("agent.exe"), []).unwrap();
        assert!(super::find_cli_in(&["cursor-agent", "agent"], &dirs).is_none());
        assert_eq!(
            super::find_cli_in(&["grok"], &dirs),
            Some(dirs[0].join("agent.exe"))
        );
    }
    #[test]
    fn recognizes_official_npm_packages() {
        assert_eq!(npm_package("codex"), Some("@openai/codex"));
        assert_eq!(npm_package("claude"), Some("@anthropic-ai/claude-code"));
        assert_eq!(npm_package("gemini"), None);
        assert_eq!(npm_package("grok"), None);
    }
}
