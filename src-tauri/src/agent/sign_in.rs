use super::{adapter::Probe, adapters, lock, providers::profile_env, Agent, Provider};
use crate::io;
use serde::Serialize;
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{ChildStdin, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

const TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Clone, Serialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Outcome {
    Pending,
    Connected { provider_id: String },
    Failed { message: String },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignIn {
    attempt_id: String,
    kind: String,
    needs_code: bool,
    can_resume: bool,
    #[serde(flatten)]
    outcome: Outcome,
}

pub(super) struct Attempt {
    view: SignIn,
    cancelled: Arc<AtomicBool>,
    code_login: Arc<Mutex<CodeLogin>>,
    expires: Instant,
    browser_finished: Arc<AtomicBool>,
}

#[derive(Default)]
struct CodeLogin {
    url: Option<reqwest::Url>,
    input: Option<ChildStdin>,
}

#[tauri::command]
pub fn agent_sign_in(kind: String, agent: tauri::State<'_, Agent>) -> Result<SignIn, String> {
    let _operation = crate::app_updates::operation()?;
    let driver = match kind.as_str() {
        "codex" | "claude" | "gemini" | "grok" => agent.resolve_driver(&kind)?,
        _ => return Err("Unsupported browser sign-in.".into()),
    };
    let cli = agent.cli_for(driver)?;
    let mut slot = lock(&agent.0.sign_in);
    if agent.with(|state| state.updating_providers.contains(&kind)) {
        return Err("Wait for the provider update to finish before signing in.".into());
    }
    if slot
        .as_ref()
        .is_some_and(|job| matches!(job.view.outcome, Outcome::Pending))
    {
        return Err("A sign-in is already in progress.".into());
    }
    let view = SignIn {
        attempt_id: Uuid::new_v4().to_string(),
        kind,
        needs_code: false,
        can_resume: false,
        outcome: Outcome::Pending,
    };
    let cancelled = Arc::new(AtomicBool::new(false));
    let code_login = Arc::new(Mutex::new(CodeLogin::default()));
    let browser_finished = Arc::new(AtomicBool::new(false));
    *slot = Some(Attempt {
        view: view.clone(),
        cancelled: cancelled.clone(),
        code_login: code_login.clone(),
        expires: Instant::now() + TIMEOUT,
        browser_finished: browser_finished.clone(),
    });
    let worker = agent.inner().clone();
    let attempt = view.clone();
    tauri::async_runtime::spawn_blocking(move || {
        worker.finish_sign_in(
            attempt,
            cli,
            driver,
            cancelled,
            code_login,
            BrowserCompletion(browser_finished),
        )
    });
    Ok(view)
}

#[tauri::command]
pub fn agent_sign_in_status(agent: tauri::State<'_, Agent>) -> Option<SignIn> {
    lock(&agent.0.sign_in).as_ref().map(|job| {
        let mut view = job.view.clone();
        let code = lock(&job.code_login);
        view.can_resume = job.link_is_active() && code.url.is_some();
        view.needs_code = view.can_resume && code.input.is_some();
        view
    })
}

impl Attempt {
    fn link_is_active(&self) -> bool {
        matches!(self.view.outcome, Outcome::Pending)
            && !self.cancelled.load(Ordering::Acquire)
            && !self.browser_finished.load(Ordering::Acquire)
            && Instant::now() < self.expires
    }

    pub(crate) fn is_pending(&self) -> bool {
        matches!(self.view.outcome, Outcome::Pending)
    }

    pub(super) fn pending_for(&self, kind: &str) -> bool {
        self.view.kind == kind && self.is_pending()
    }
}

#[tauri::command]
pub async fn agent_sign_in_close(
    attempt_id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    super::run(move || {
        let finished = {
            let mut slot = lock(&agent.0.sign_in);
            let Some(job) = slot
                .as_ref()
                .filter(|job| job.view.attempt_id == attempt_id)
            else {
                return Ok(());
            };
            if !matches!(job.view.outcome, Outcome::Pending) {
                *slot = None;
                return Ok(());
            }
            job.cancelled.store(true, Ordering::Release);
            job.browser_finished.clone()
        };
        // Codex can bind a fixed callback port. Let the cancelled process release it before retry.
        let deadline = Instant::now() + Duration::from_secs(2);
        while !finished.load(Ordering::Acquire) {
            if Instant::now() >= deadline {
                return Err("The provider is still closing sign-in.".into());
            }
            thread::sleep(Duration::from_millis(25));
        }
        let mut slot = lock(&agent.0.sign_in);
        if slot
            .as_ref()
            .is_some_and(|job| job.view.attempt_id == attempt_id)
        {
            *slot = None;
        }
        Ok(())
    })
    .await
}

struct BrowserCompletion(Arc<AtomicBool>);

impl Drop for BrowserCompletion {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

fn sign_in_link(agent: &Agent, attempt_id: &str) -> Result<reqwest::Url, String> {
    let slot = lock(&agent.0.sign_in);
    let attempt = slot
        .as_ref()
        .filter(|job| job.view.attempt_id == attempt_id && job.link_is_active())
        .ok_or("This sign-in attempt has expired or ended. Retry from Providers.")?;
    let url = lock(&attempt.code_login).url.clone();
    url.ok_or_else(|| "The provider did not expose a sign-in link for this attempt.".into())
}

#[tauri::command]
pub fn agent_sign_in_link(
    attempt_id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<String, String> {
    sign_in_link(&agent, &attempt_id).map(Into::into)
}

#[tauri::command]
pub fn agent_open_sign_in(
    attempt_id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let url = sign_in_link(&agent, &attempt_id)?;
    open::that(url.as_str()).map_err(|_| {
        "Could not open the sign-in page. Copy the sign-in link to open it yourself.".into()
    })
}

#[tauri::command]
pub fn agent_submit_sign_in(
    attempt_id: String,
    code: String,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let code = code.trim();
    if code.is_empty()
        || code.len() > 1024
        || code.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("Enter the authorization code from Google.".into());
    }
    let slot = lock(&agent.0.sign_in);
    let job = slot
        .as_ref()
        .filter(|job| {
            job.view.attempt_id == attempt_id && job.pending_for("gemini") && job.link_is_active()
        })
        .ok_or("This sign-in attempt has already ended.")?;
    let mut login = lock(&job.code_login);
    if login.url.is_none() {
        return Err("Wait for the Google sign-in page.".into());
    }
    let mut input = login
        .input
        .take()
        .ok_or("This sign-in code was already submitted.")?;
    writeln!(input, "{code}")
        .map_err(|_| "The provider stopped accepting the authorization code.".into())
}

fn authorization_url(kind: &str, line: &str) -> Option<reqwest::Url> {
    line.split_whitespace().find_map(|part| {
        let start = part.find("https://")?;
        let url = reqwest::Url::parse(part[start..].trim_end_matches([')', ']', ',', '"', '\x1b']))
            .ok()?;
        let official = matches!(
            (kind, url.host_str()?, url.path()),
            (
                "gemini",
                "accounts.google.com",
                "/o/oauth2/v2/auth" | "/o/oauth2/auth"
            ) | (
                "grok",
                "accounts.x.ai" | "auth.x.ai" | "accounts.grok.com",
                "/oauth2/authorize" | "/oauth/authorize" | "/authorize"
            ) | ("codex", "auth.openai.com", "/oauth/authorize")
                | (
                    "claude",
                    "claude.ai" | "console.anthropic.com" | "platform.claude.com",
                    "/oauth/authorize"
                )
        );
        (official
            && url.scheme() == "https"
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
            && url
                .query_pairs()
                .any(|(name, value)| name == "response_type" && value == "code")
            && !url.query_pairs().any(|(name, _)| {
                matches!(
                    name.to_ascii_lowercase().as_str(),
                    "code"
                        | "access_token"
                        | "refresh_token"
                        | "id_token"
                        | "client_secret"
                        | "api_key"
                        | "token"
                )
            }))
        .then_some(url)
    })
}

fn capture_link(
    kind: &'static str,
    from: impl std::io::Read + Send + 'static,
    login: Arc<Mutex<CodeLogin>>,
) {
    thread::spawn(move || {
        for line in BufReader::new(from).lines().map_while(Result::ok) {
            if let Some(url) = authorization_url(kind, &line) {
                lock(&login).url.get_or_insert(url);
            }
        }
    });
}

fn normalized_email(email: &str) -> Option<String> {
    let email = email.trim();
    let (name, domain) = email.split_once('@')?;
    (!name.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && email.len() <= 254
        && !email.chars().any(|c| c.is_whitespace() || c.is_control()))
    .then(|| email.to_owned())
}

pub(super) fn masked_label(value: &str) -> Option<String> {
    let email = normalized_email(value)?;
    let (local, domain) = email.split_once('@')?;
    let prefix: String = local
        .chars()
        .take(4.min(local.chars().count().saturating_sub(1)))
        .collect();
    Some(format!("{prefix}…@{}…", domain.chars().next()?))
}

#[test]
fn labels_hide_identity() {
    assert_eq!(
        masked_label("alexander@gmail.com").as_deref(),
        Some("alex…@g…")
    );
    assert_eq!(masked_label("a@test.com").as_deref(), Some("…@t…"));
    assert!(masked_label("invalid").is_none());
}

fn account_email(kind: &str, cli: &Path, env: &[(String, String)]) -> Option<String> {
    let email = match kind {
        "codex" => adapters::codex::account_email(&Probe {
            cli: cli.to_owned(),
            env: env.to_vec(),
        }),
        "claude" => {
            let mut command = io::command(cli);
            command
                .args(["auth", "status", "--json"])
                .envs(env.iter().map(|(k, v)| (k, v)));
            let output = io::run_process(command, Duration::from_secs(8)).ok()?;
            let account: serde_json::Value = serde_json::from_str(&output).ok()?;
            account["email"].as_str().map(str::to_owned)
        }
        "gemini" => {
            let profile = env
                .iter()
                .find(|(key, _)| key == "GEMINI_HOME")
                .map(|(_, value)| Path::new(value));
            adapters::antigravity::account_email(profile)
        }
        _ => None,
    }?;
    normalized_email(&email)
}

#[tauri::command]
pub async fn agent_account_email(
    id: String,
    agent: tauri::State<'_, Agent>,
) -> Result<Option<String>, String> {
    let agent = agent.inner().clone();
    super::run(move || {
        let (kind, profile) = agent.provider_profile(&id)?;
        if !matches!(kind.as_str(), "codex" | "claude" | "gemini") {
            return Ok(None);
        }
        let stored = agent.with(|state| state.provider(&id).ok().and_then(|p| p.email.clone()));
        if stored.is_some() {
            return Ok(stored.as_deref().and_then(masked_label));
        }
        let driver = agent.resolve_driver(&kind)?;
        let Ok(cli) = agent.cli_for(driver) else {
            return Ok(None);
        };
        let email = account_email(&kind, &cli, &profile_env(driver, profile.as_deref()));
        if let Some(email) = &email {
            agent.with(|state| {
                if let Some(provider) = state
                    .data
                    .providers
                    .iter_mut()
                    .find(|p| p.id == id && p.profile_dir == profile)
                {
                    provider.email = Some(email.clone());
                    state.dirty_data = true;
                }
            });
            agent.flush_soon();
        }
        Ok(email.as_deref().and_then(masked_label))
    })
    .await
}

fn wait_for_browser(
    cli: &Path,
    args: &[&str],
    env: &[(String, String)],
    cancelled: &AtomicBool,
    kind: &'static str,
    code_login: Arc<Mutex<CodeLogin>>,
) -> Result<(), String> {
    let mut child = io::command(cli)
        .args(args)
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdin(if kind == "gemini" {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "Could not start the provider CLI.")?;
    let job = io::ProcessJob::attach(&child).inspect_err(|_| {
        let _ = child.kill();
        let _ = child.wait();
    })?;
    lock(&code_login).input = child.stdin.take();
    if let Some(stdout) = child.stdout.take() {
        capture_link(kind, stdout, code_login.clone());
    }
    if let Some(stderr) = child.stderr.take() {
        capture_link(kind, stderr, code_login.clone());
    }
    let started = Instant::now();
    let result = loop {
        if cancelled.load(Ordering::Acquire) {
            break Err("Sign-in cancelled.");
        }
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break Ok(()),
            Ok(Some(_)) => {
                break Err("The provider ended sign-in. Check the browser or CLI and retry.")
            }
            Err(_) => break Err("Could not check the provider sign-in."),
            Ok(None) => {}
        }
        if started.elapsed() >= TIMEOUT {
            break Err("Sign-in timed out.");
        }
        thread::sleep(Duration::from_millis(100));
    };
    drop(job);
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let mut login = lock(&code_login);
    login.input.take();
    login.url.take();
    result.map_err(str::to_owned)
}

impl Agent {
    fn finish_sign_in(
        &self,
        attempt: SignIn,
        cli: PathBuf,
        driver: &'static super::adapter::Driver,
        cancelled: Arc<AtomicBool>,
        code_login: Arc<Mutex<CodeLogin>>,
        browser_completion: BrowserCompletion,
    ) {
        let login = || -> Result<_, String> {
            let browser_completion = browser_completion;
            if cancelled.load(Ordering::Acquire) {
                return Err("Sign-in cancelled.".into());
            }
            let root = self.with(|s| s.dir().join("profiles"));
            fs::create_dir_all(&root)
                .map_err(|_| "Could not create the provider profile folder.")?;
            let temp = tempfile::Builder::new()
                .prefix(".sign-in-")
                .tempdir_in(root)
                .map_err(|_| "Could not create the sign-in profile.")?;
            if driver.kind == "codex" {
                fs::write(
                    temp.path().join("config.toml"),
                    "cli_auth_credentials_store = \"file\"\n",
                )
                .map_err(|_| "Could not configure the sign-in profile.")?;
            }
            let env = profile_env(driver, temp.path().to_str());
            if driver.kind == "grok" {
                adapters::grok::require_unified(&cli, &env)?;
            }
            let args: &[&str] = match driver.kind {
                "codex" => &["login"],
                "claude" => &["auth", "login"],
                _ => driver.login_args,
            };
            let result = wait_for_browser(&cli, args, &env, &cancelled, driver.kind, code_login);
            drop(browser_completion);
            result?;
            if cancelled.load(Ordering::Acquire) {
                return Err("Sign-in cancelled.".into());
            }
            if driver.kind == "gemini" && !adapters::antigravity::has_account_token(temp.path()) {
                return Err(
                    "Antigravity did not save a sign-in to this profile. Update the CLI and retry."
                        .into(),
                );
            }
            if driver.kind == "grok" {
                let probe = Probe {
                    cli: cli.clone(),
                    env: env.clone(),
                };
                super::providers::with_deadline(super::MODELS_TIMEOUT, || (driver.models)(&probe))
                    .map_err(|_| "Could not verify the Grok session. Retry sign-in.")?;
            }
            let email = account_email(driver.kind, &cli, &env);
            if matches!(driver.kind, "codex" | "claude") && email.is_none() {
                return Err("The CLI did not confirm the signed-in account. Retry sign-in.".into());
            }
            // Older profiles have no stored email. Probe only the same provider, using
            // the CLI's account response. Keep its credentials in the original profile.
            let legacy = if email.is_some() {
                self.with(|s| {
                    s.data
                        .providers
                        .iter()
                        .filter(|p| p.kind == driver.kind && p.email.is_none())
                        .map(|p| (p.id.clone(), p.profile_dir.clone()))
                        .collect::<Vec<_>>()
                })
            } else {
                Vec::new()
            };
            let identities = thread::scope(|scope| {
                let jobs = legacy
                    .into_iter()
                    .map(|(id, profile)| {
                        let cli = &cli;
                        scope.spawn(move || {
                            (
                                id,
                                account_email(
                                    driver.kind,
                                    cli,
                                    &profile_env(driver, profile.as_deref()),
                                ),
                            )
                        })
                    })
                    .collect::<Vec<_>>();
                jobs.into_iter()
                    .filter_map(|job| job.join().ok())
                    .collect::<Vec<_>>()
            });
            Ok((temp, email, identities))
        };
        let login = login();
        let mut slot = lock(&self.0.sign_in);
        let Some(job) = slot
            .as_mut()
            .filter(|job| job.view.attempt_id == attempt.attempt_id)
        else {
            return;
        };
        if cancelled.load(Ordering::Acquire) {
            *slot = None;
            return;
        }
        let result = login.and_then(|(temp, email, identities)| {
            self.with(|state| {
                let mut duplicate = false;
                for provider in &mut state.data.providers {
                    if provider.kind != driver.kind {
                        continue;
                    }
                    if provider.email.is_none() {
                        provider.email = identities
                            .iter()
                            .find(|(id, _)| id == &provider.id)
                            .and_then(|(_, email)| email.clone());
                        state.dirty_data |= provider.email.is_some();
                    }
                    duplicate |= provider.email.as_deref().zip(email.as_deref()).is_some_and(
                        |(existing, incoming)| existing.eq_ignore_ascii_case(incoming),
                    );
                }
                if duplicate {
                    state.flush()?;
                    return Err("This account is already connected.".into());
                }
                let mut provider = Provider::default_for(driver.kind, driver.label);
                provider.label = email
                    .as_deref()
                    .and_then(masked_label)
                    .unwrap_or_else(|| "Account".into());
                provider.email = email;
                if driver.home_env.is_some() {
                    let dir = state.dir().join("profiles").join(&provider.id);
                    fs::rename(temp.path(), &dir)
                        .map_err(|_| "Could not save the sign-in profile.")?;
                    provider.profile_dir = Some(dir.to_string_lossy().into_owned());
                } else if let Some(existing) = state
                    .data
                    .providers
                    .iter()
                    .find(|p| p.kind == driver.kind && p.profile_dir.is_none())
                {
                    return Ok(existing.id.clone());
                }
                let id = provider.id.clone();
                state.data.providers.push(provider);
                state.dirty_data = true;
                if let Err(error) = state.flush() {
                    // A failed state write must not advertise a new account.
                    let _ = state.remove_provider(&id);
                    return Err(error);
                }
                if driver.home_env.is_none() {
                    state.data.dismissed_defaults.remove(driver.kind);
                }
                state.dirty_data |= state.ensure_orchestrators();
                Ok(id)
            })
        });
        let connected = result.as_ref().ok().cloned();
        job.view.outcome = match result {
            Ok(provider_id) => Outcome::Connected { provider_id },
            Err(message) => Outcome::Failed { message },
        };
        drop(slot);
        self.emit_state();
        if let Some(id) = connected {
            self.with(|s| {
                s.data.auth_required.remove(&id);
                s.data.budgets.invalidate(&id);
                s.dirty_data = true;
            });
            lock(&self.0.models_cache).remove(&id);
            lock(&self.0.usage).invalidate_limits(&id);
            self.flush_soon();
            if self.usage_inner(Some(&id), false).is_ok() {
                self.emit_usage(&id);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::authorization_url;

    #[test]
    fn captures_official_authorization_links_but_not_callback_codes() {
        for (kind, origin) in [
            ("grok", "https://auth.x.ai/oauth2/authorize"),
            ("codex", "https://auth.openai.com/oauth/authorize"),
            ("gemini", "https://accounts.google.com/o/oauth2/v2/auth"),
            ("claude", "https://claude.ai/oauth/authorize"),
        ] {
            let url = format!("{origin}?client_id=fixture&response_type=code&state=state-fixture");
            assert_eq!(
                authorization_url(kind, &format!("Open this page: {url}"))
                    .unwrap()
                    .as_str(),
                url
            );
            assert!(authorization_url(kind, &format!("{url}&code=callback-code")).is_none());
            assert!(authorization_url(kind, &format!("{url}#access_token=secret")).is_none());
            assert!(
                authorization_url(kind, &url.replace("https://", "https://example.test/"))
                    .is_none()
            );
        }
    }
}

#[test]
fn explicit_login_cancellation_reaps_the_only_browser_fixture() {
    let dir = tempfile::tempdir().unwrap();
    let trace = dir.path().join("login");
    let env = [("TRACE".to_string(), trace.display().to_string())];
    let cancelled = AtomicBool::new(false);
    thread::scope(|scope| {
        let worker=scope.spawn(|| wait_for_browser(std::path::Path::new("node"),
            &["-e","require('node:fs').appendFileSync(process.env.TRACE,String(process.pid)+'\\n');setInterval(()=>{},1000)"],
            &env,&cancelled,"grok",Arc::new(Mutex::new(CodeLogin::default()))));
        let end = Instant::now() + Duration::from_secs(5);
        while !trace.is_file() && Instant::now() < end {
            thread::sleep(Duration::from_millis(10));
        }
        cancelled.store(true, Ordering::Release);
        assert!(worker.join().unwrap().unwrap_err().contains("cancelled"));
    });
    let launched = fs::read_to_string(trace).unwrap();
    assert_eq!(launched.lines().count(), 1);
    let status=io::command("node").args(["-e","try{process.kill(Number(process.argv[1]),0);process.exit(1)}catch(e){process.exit(e.code==='ESRCH'?0:2)}",launched.trim()]).status().unwrap();
    assert!(status.success());
}
