use super::{lock, providers, run, Agent, Status};
use crate::io;
use serde::Serialize;
use std::{path::Path, process::Command, time::Duration};

const VERSION_TIMEOUT: Duration = Duration::from_secs(8);
const AGY_MANIFEST: &str =
    "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/";
const PI_PACKAGE: &str = "@earendil-works/pi-coding-agent";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUpdate {
    installed: Option<String>,
    available: Option<String>,
    outdated: bool,
    can_update: bool,
    instructions: bool,
    package: Option<&'static str>,
    publisher: Option<&'static str>,
    limitation: Option<&'static str>,
    error: Option<String>,
}

// Only exact IDs in the signed WinGet community source. WinGet validates
// installer hashes, architecture, applicability and package dependencies.
fn package(kind: &str) -> Option<(&'static str, &'static str)> {
    match kind {
        "codex" => Some(("OpenAI.Codex", "OpenAI, Inc.")),
        "claude" => Some(("Anthropic.ClaudeCode", "Anthropic PBC")),
        "grok" => Some(("xAI.GrokBuild", "xAI Corp.")),
        "gemini" => Some(("Google.AntigravityCLI", "Google")),
        "kiro" => Some(("Amazon.KiroCLI", "Amazon Web Services")),
        "opencode" => Some(("Anomaly.OpenCode", "OpenCode")),
        _ => None,
    }
}
fn winget() -> Option<std::path::PathBuf> {
    let exe = dirs::data_local_dir()?.join("Microsoft/WindowsApps/winget.exe");
    exe.is_file().then_some(exe)
}
fn limitation(kind: &str) -> Option<&'static str> {
    match kind{
        "cursor"=>Some("Cursor CLI uses a separate bootstrap installer. No verified WinGet CLI package was found."),
        "pi"=>Some("Pi requires Node.js and npm. Hub does not run npm lifecycle scripts for new installations."),
        "fx"|"muse"=>Some("No verified Windows CLI package was found in the WinGet catalog."),
        _ if winget().is_none()=>Some("Install Microsoft App Installer to enable WinGet."),
        _=>None,
    }
}
fn package_command(kind: &str, action: &str) -> Option<Command> {
    let (id, _) = package(kind)?;
    let mut cmd = io::command(winget()?);
    cmd.args([
        action,
        "--id",
        id,
        "--exact",
        "--source",
        "winget",
        "--disable-interactivity",
    ]);
    if action != "show" {
        cmd.args(["--scope", "user", "--silent"]);
    }
    if action == "install" {
        cmd.arg("--no-upgrade");
    }
    Some(cmd)
}

fn instructions(kind: &str) -> Option<&'static str> {
    match kind {
        "codex" => Some("https://developers.openai.com/codex/cli"),
        "claude" => Some("https://code.claude.com/docs/en/setup"),
        "gemini" => Some("https://antigravity.google/docs/cli"),
        "cursor" => Some("https://cursor.com/docs/cli/installation"),
        "grok" => Some("https://grok.com/build"),
        "opencode" => Some("https://opencode.ai/docs/cli/#upgrade"),
        "pi" => Some("https://github.com/earendil-works/pi/tree/main/packages/coding-agent"),
        "kiro" => Some("https://kiro.dev/docs/getting-started/installation/#updates"),
        "fx" => Some("https://fx.sh/docs/getting-started/installation"),
        "muse" => Some("https://www.meta.ai/muse-code/"),
        _ => None,
    }
}

fn agy_platform() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Some("windows_amd64"),
        ("windows", "aarch64") => Some("windows_arm64"),
        _ => None,
    }
}

pub(super) fn version_feed(kind: &str) -> Option<String> {
    let (url, format) = match kind {
        "gemini" => (format!("{AGY_MANIFEST}{}.json", agy_platform()?), "json"),
        "kiro" => (
            "https://prod.download.cli.kiro.dev/stable/latest/manifest.json".into(),
            "json",
        ),
        "grok" => (
            "https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest".into(),
            "plain",
        ),
        "cursor" => ("https://cursor.com/install".into(), "cursor"),
        "fx" => ("https://releases.fx.sh/latest.txt".into(), "plain"),
        "muse" => {
            let channel = std::env::var("MUSE_CHANNEL").unwrap_or_else(|_| "muse-stable".into());
            if !matches!(channel.as_str(), "muse-stable" | "muse-canary") {
                return None;
            }
            (
                format!("https://api.meta.ai/muse-code/channels/{channel}"),
                "json",
            )
        }
        _ => return None,
    };
    let response = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(6))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?
        .get(url)
        .send()
        .ok()?
        .error_for_status()
        .ok()?;
    match format {
        "json" => response.json::<serde_json::Value>().ok()?["version"]
            .as_str()
            .map(str::to_owned),
        "plain" => Some(response.text().ok()?.trim().to_owned()),
        _ => {
            // The official installer names the published CLI build in its download URL.
            let source = response.text().ok()?;
            let release = source.lines().find_map(|line| {
                line.strip_prefix("DOWNLOAD_URL=\"https://downloads.cursor.com/lab/")?
                    .split('/')
                    .next()
            })?;
            Some(release.to_owned())
        }
    }
}

fn npm_shim(cli: &Path, package: &str) -> bool {
    if cfg!(windows) {
        return cli
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd"))
            && cli.parent().is_some_and(|dir| {
                dir.join("node_modules")
                    .join(package)
                    .join("package.json")
                    .is_file()
            });
    }
    cli.canonicalize().is_ok_and(|path| {
        path.to_string_lossy()
            .contains(&format!("/node_modules/{package}/"))
    })
}

fn update_command(kind: &str, cli: &Path, available: Option<&str>) -> Option<Command> {
    if cfg!(windows)
        && cli
            .to_string_lossy()
            .to_ascii_lowercase()
            .contains("winget")
    {
        return package_command(kind, "upgrade");
    }
    let mut command = io::command(cli);
    match kind {
        "codex" if npm_shim(cli, "@openai/codex") => {
            return npm_update(cli, "@openai/codex", available);
        }
        "codex" | "claude" | "cursor" => {
            command.arg("update");
        }
        "gemini" if agy_platform().is_some() => {
            command
                .arg("update")
                .env_remove("AGY_CLI_DISABLE_AUTO_UPDATE");
        }
        "grok" => {
            command.arg("update");
        }
        "opencode" => {
            command.arg("upgrade");
            if let Some(version) = available {
                command.arg(version);
            }
        }
        "pi" if npm_shim(cli, PI_PACKAGE) => return npm_update(cli, PI_PACKAGE, available),
        "fx" if !cfg!(windows) => {
            command.arg("upgrade");
        }
        // The Windows Kiro installer is managed through its official installer/auto-updater.
        _ => return None,
    }
    Some(command)
}

fn npm_update(cli: &Path, package: &str, available: Option<&str>) -> Option<Command> {
    let version = available?.trim_start_matches('v');
    if !version
        .split('.')
        .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let npm = providers::find_cli(&["npm"])?;
    let mut command = io::command(npm);
    command
        .args(["install", "--global", "--prefix"])
        .arg(cli.parent()?)
        .arg(format!("{package}@{version}"));
    Some(command)
}

pub(super) fn probe_env(kind: &str) -> Vec<(String, String)> {
    match kind {
        "gemini" => vec![("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "true".into())],
        "claude" => vec![("DISABLE_AUTOUPDATER".into(), "1".into())],
        "opencode" => vec![("OPENCODE_DISABLE_AUTOUPDATE".into(), "true".into())],
        "kiro" => vec![("KIRO_NO_AUTO_UPDATE".into(), "1".into())],
        "muse" => vec![("MUSE_NO_AUTO_UPDATE".into(), "1".into())],
        _ => Vec::new(),
    }
}

fn comparable_version(kind: &str, version: &str) -> Option<Vec<u64>> {
    let mut parts = providers::parse_version(version)?;
    if kind == "muse" {
        if let Some((_, revision)) = version.split_once("-R") {
            parts.extend(
                revision
                    .split_whitespace()
                    .next()?
                    .split('.')
                    .filter_map(|part| part.parse::<u64>().ok()),
            );
        }
    }
    Some(parts)
}

impl Agent {
    fn provider_update_status(&self, kind: &str) -> Result<ProviderUpdate, String> {
        let driver = self.resolve_driver(kind)?;
        let cli = providers::find_cli(driver.binaries);
        let (installed, available) = std::thread::scope(|scope| {
            let probe = scope.spawn(|| {
                cli.as_deref()
                    .map(|path| providers::probe_version(path, &probe_env(kind), VERSION_TIMEOUT))
                    .transpose()
            });
            let available = providers::latest_cli_version(driver.kind);
            (
                probe
                    .join()
                    .unwrap_or_else(|_| Err("Version check failed.".into())),
                available,
            )
        });
        let error = installed
            .as_ref()
            .err()
            .map(|_| "Could not read the installed CLI version.".into())
            .or_else(|| {
                (available.is_none() && instructions(kind).is_some())
                    .then(|| "The provider's available version could not be verified.".into())
            });
        let installed = installed.ok().flatten().filter(|value| !value.is_empty());
        let outdated = matches!(
            (installed.as_deref().and_then(|v| comparable_version(kind, v)), available.as_deref().and_then(|v| comparable_version(kind, v))),
            (Some(current), Some(latest)) if current < latest
        );
        let can_update = outdated
            && cli
                .as_deref()
                .is_some_and(|path| update_command(kind, path, available.as_deref()).is_some());
        Ok(ProviderUpdate {
            installed,
            available,
            outdated,
            can_update,
            instructions: instructions(kind).is_some(),
            package: package(kind).map(|p| p.0),
            publisher: package(kind).map(|p| p.1),
            limitation: limitation(kind),
            error,
        })
    }

    fn install_provider(&self, kind: &str) -> Result<ProviderUpdate, String> {
        let driver = self.resolve_driver(kind)?;
        let jobs = &self.0.cli_jobs;
        let _job = jobs.begin(kind, &self.with(|s| s.dir()))?;
        let (id, publisher) = package(kind).ok_or("This CLI requires manual installation.")?;
        let command =
            package_command(kind, "install").ok_or("Microsoft App Installer is required.")?;
        self.with(|state| {
            if state.updating_providers.insert(kind.into()) {
                Ok(())
            } else {
                Err("Provider is busy.")
            }
        })?;
        let _reservation = UpdateReservation { agent: self, kind };
        if providers::find_cli(driver.binaries).is_some() {
            return Err("Already installed. Use Update instead.".into());
        }
        jobs.progress(kind, "Checking package and publisher");
        let manifest = io::run_process(
            package_command(kind, "show").ok_or("WinGet unavailable.")?,
            Duration::from_secs(150),
        )?;
        if !manifest.contains(&format!("[{id}]"))
            || !manifest
                .lines()
                .any(|l| l.trim().ends_with(&format!(": {publisher}")))
        {
            return Err(
                "WinGet could not verify the expected publisher. Check the package manually."
                    .into(),
            );
        }
        let version = manifest
            .lines()
            .find_map(|l| l.trim().strip_prefix("Version: "))
            .filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit() || b == b'.'))
            .ok_or("Could not verify the package version.")?;
        let mut command = command;
        command.args(["--version", version]);
        if providers::find_cli(driver.binaries).is_some() {
            return Err("A CLI appeared during installation. No files replaced.".into());
        }
        crate::install_jobs::begin_commit()?;
        jobs.progress(kind, "Installing verified package");
        io::run_process(command,Duration::from_secs(300)).map_err(|_|"WinGet could not install this package for the current user. Check App Installer, source agreements and package scope.")?;
        jobs.progress(kind, "Verifying executable");
        let cli = self.cli_for(driver)?;
        let actual = providers::probe_version(&cli, &probe_env(kind), VERSION_TIMEOUT)?;
        let normalized = |s: &str| {
            let mut v = providers::parse_version(s)?;
            while v.last() == Some(&0) {
                v.pop();
            }
            Some(v)
        };
        if normalized(&actual).is_none() || normalized(&actual) != normalized(version) {
            return Err("Installed CLI version did not match the selected package.".into());
        }
        let mut result = self.provider_update_status(kind)?;
        result.error = None;
        result.installed = Some(actual);
        Ok(result)
    }

    fn update_provider(&self, kind: &str) -> Result<ProviderUpdate, String> {
        let jobs = &self.0.cli_jobs;
        let _job = jobs.begin(kind, &self.with(|s| s.dir()))?;
        jobs.progress(kind, "Checking update");
        let status = self.provider_update_status(kind)?;
        let driver = self.resolve_driver(kind)?;
        if !status.can_update {
            return Ok(status);
        }
        let cli = self.cli_for(driver)?;
        let command = update_command(kind, &cli, status.available.as_deref())
            .ok_or("Use the provider's official update instructions.")?;

        let sign_in = lock(&self.0.sign_in);
        if sign_in
            .as_ref()
            .is_some_and(|attempt| attempt.pending_for(kind))
        {
            return Err("Finish signing in before updating this provider.".into());
        }
        self.with(|state| {
            if state.data.sessions.iter().any(|session| {
                (session.status == Status::Running || state.adapter_ids.contains_key(&session.id))
                    && state
                        .provider(&session.provider_instance_id)
                        .is_ok_and(|p| p.kind == kind)
            }) {
                return Err("Close active chats with this provider before updating.".to_owned());
            }
            if !state.updating_providers.insert(kind.to_owned()) {
                return Err("This provider is already updating.".to_owned());
            }
            Ok(())
        })?;
        drop(sign_in);
        let _reservation = UpdateReservation { agent: self, kind };

        crate::install_jobs::begin_commit()?;
        jobs.progress(kind, "Updating CLI");
        let ran = io::run_process(command, Duration::from_secs(180)).is_ok();
        jobs.progress(kind, "Verifying executable");
        let mut verified = self.provider_update_status(kind)?;
        let expected = status
            .available
            .as_deref()
            .and_then(|v| comparable_version(kind, v));
        let actual = verified
            .installed
            .as_deref()
            .and_then(|v| comparable_version(kind, v));
        if !ran
            || !matches!((actual, expected), (Some(actual), Some(expected)) if actual >= expected)
        {
            verified.error = Some("The update could not be verified. Check the installed version or use the official instructions.".into());
        } else {
            let ids = self.with(|state| {
                state
                    .data
                    .providers
                    .iter()
                    .filter(|p| p.kind == kind)
                    .map(|p| p.id.clone())
                    .collect::<Vec<_>>()
            });
            for id in ids {
                lock(&self.0.status_cache).remove(&id);
                lock(&self.0.models_cache).remove(&id);
            }
        }
        Ok(verified)
    }
}

struct UpdateReservation<'a> {
    agent: &'a Agent,
    kind: &'a str,
}

impl Drop for UpdateReservation<'_> {
    fn drop(&mut self) {
        self.agent
            .with(|state| state.updating_providers.remove(self.kind));
    }
}

#[tauri::command]
pub async fn agent_provider_update_status(
    kind: String,
    agent: tauri::State<'_, Agent>,
) -> Result<ProviderUpdate, String> {
    let agent = agent.inner().clone();
    run(move || agent.provider_update_status(&kind)).await
}

#[tauri::command]
pub async fn agent_update_provider(
    kind: String,
    agent: tauri::State<'_, Agent>,
) -> Result<ProviderUpdate, String> {
    let agent = agent.inner().clone();
    run(move || agent.update_provider(&kind)).await
}

#[tauri::command]
pub async fn agent_open_provider_instructions(kind: String) -> Result<(), String> {
    let url = instructions(&kind).ok_or("No official update instructions are available.")?;
    run(move || {
        open::that(url).map_err(|_| "Could not open the official update instructions.".into())
    })
    .await
}

#[tauri::command]
pub async fn agent_install_provider(
    kind: String,
    agent: tauri::State<'_, Agent>,
) -> Result<ProviderUpdate, String> {
    let agent = agent.inner().clone();
    run(move || agent.install_provider(&kind)).await
}
#[tauri::command]
pub fn agent_cli_job(
    kind: String,
    agent: tauri::State<'_, Agent>,
) -> Option<crate::install_jobs::JobView> {
    agent.0.cli_jobs.view(&kind)
}
#[tauri::command]
pub fn agent_cancel_cli_job(
    kind: String,
    operation_id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<crate::install_jobs::CancelResult, String> {
    agent.0.cli_jobs.cancel(&kind, &operation_id)
}
#[test]
fn cli_packages_are_exact_and_cannot_be_supplied_by_callers() {
    assert_eq!(package("grok"), Some(("xAI.GrokBuild", "xAI Corp.")));
    assert!(package("--override").is_none());
    for d in super::adapters::DRIVERS {
        assert!(package(d.kind).is_some() || limitation(d.kind).is_some());
    }
}
