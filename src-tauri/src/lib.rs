mod agent;
mod app_updates;
mod catalog;
mod client_config;
mod client_refresh;
mod client_registry;
mod client_runtime;
mod clients;
#[cfg(windows)]
mod desktop_context_menu;
mod git;
mod health;
mod install_jobs;
mod io;
mod links;
mod manager;
mod mcp_usage;
mod notifications;
mod repository;
mod runtime;
mod secrets;
mod setup;
mod update_cache;
mod usage;

use manager::{Dashboard, Manager, Preferences};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use tauri::Emitter;
#[cfg(windows)]
use tauri::Manager as _;

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = app_updates::operation()?;
        f()
    })
    .await
    .map_err(|e| format!("Hub operation failed: {e}"))?
}
#[tauri::command]
async fn get_dashboard(manager: tauri::State<'_, Manager>) -> Result<Dashboard, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.dashboard()).await
}
#[tauri::command]
async fn get_mcp_usage(
    manager: tauri::State<'_, Manager>,
) -> Result<Vec<mcp_usage::UsageView>, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.mcp_usage()).await
}
#[tauri::command]
async fn prepare_app_update(
    manager: tauri::State<'_, Manager>,
    agent: tauri::State<'_, agent::Agent>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let agent = agent.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        app_updates::prepare(|| {
            agent.check_update_idle()?;
            manager.app_update_leases()
        })
    })
    .await
    .map_err(|_| "The application update could not be prepared.".to_string())?
}
#[tauri::command]
fn cancel_app_update() -> Result<(), String> {
    app_updates::cancel()
}
#[tauri::command]
async fn restore_app_update(
    webview: tauri::Webview,
    manager: tauri::State<'_, Manager>,
) -> Result<Option<update_cache::Metadata>, String> {
    let root = manager.root.clone();
    tauri::async_runtime::spawn_blocking(move || update_cache::restore(webview, root))
        .await
        .map_err(|_| "The saved application update could not be restored.".to_string())?
}
#[tauri::command]
async fn check_app_update(
    webview: tauri::Webview,
    manager: tauri::State<'_, Manager>,
) -> Result<Option<update_cache::Metadata>, String> {
    let root = manager.root.clone();
    tauri::async_runtime::spawn_blocking(move || update_cache::check(webview, root))
        .await
        .map_err(|_| "The application update could not be checked.".to_string())?
}
#[tauri::command]
async fn download_app_update(
    webview: tauri::Webview,
    manager: tauri::State<'_, Manager>,
    rid: u32,
    on_event: tauri::ipc::Channel<update_cache::DownloadEvent>,
) -> Result<(), String> {
    let root = manager.root.clone();
    tauri::async_runtime::spawn_blocking(move || {
        update_cache::download(webview, root, rid, on_event)
    })
    .await
    .map_err(|_| "The application update could not be saved.".to_string())?
}
#[tauri::command]
async fn install_app_update(
    webview: tauri::Webview,
    manager: tauri::State<'_, Manager>,
    rid: u32,
) -> Result<(), String> {
    let root = manager.root.clone();
    tauri::async_runtime::spawn_blocking(move || update_cache::install(webview, root, rid))
        .await
        .map_err(|_| "The application installer could not start.".to_string())?
}
#[tauri::command]
async fn refresh_catalog(manager: tauri::State<'_, Manager>) -> Result<Dashboard, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.refresh()).await
}
#[tauri::command]
async fn install_mcp(id: String, manager: tauri::State<'_, Manager>) -> Result<Dashboard, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.install(&id)).await
}
#[tauri::command(rename_all = "camelCase")]
async fn cancel_mcp_install(
    id: String,
    operation_id: String,
    manager: tauri::State<'_, Manager>,
) -> Result<install_jobs::CancelResult, String> {
    // Cancellation must remain available while the original blocking command
    // owns the application-operation lease and installation worker.
    manager.cancel_install(&id, &operation_id)
}
#[tauri::command]
async fn update_mcp(id: String, manager: tauri::State<'_, Manager>) -> Result<Dashboard, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.install(&id)).await
}
#[tauri::command]
async fn rollback_mcp(id: String, manager: tauri::State<'_, Manager>) -> Result<Dashboard, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.rollback(&id)).await
}
#[tauri::command]
async fn uninstall_mcp(
    id: String,
    manager: tauri::State<'_, Manager>,
) -> Result<Dashboard, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.uninstall(&id)).await
}
#[tauri::command(rename_all = "camelCase")]
async fn set_preferences(
    auto_update: bool,
    manager: tauri::State<'_, Manager>,
) -> Result<Dashboard, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.preferences(Preferences { auto_update })).await
}
#[tauri::command]
async fn save_mcp_config(
    id: String,
    env: BTreeMap<String, String>,
    manager: tauri::State<'_, Manager>,
) -> Result<Dashboard, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.save_config(&id, env)).await
}
#[tauri::command(rename_all = "camelCase")]
async fn save_mcp_setup(
    id: String,
    profile_id: String,
    env: BTreeMap<String, String>,
    manager: tauri::State<'_, Manager>,
) -> Result<Dashboard, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.save_setup(&id, &profile_id, env)).await
}
#[tauri::command]
async fn get_mcp_config(
    id: String,
    manager: tauri::State<'_, Manager>,
) -> Result<BTreeMap<String, String>, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.get_config(&id)).await
}
#[tauri::command]
async fn get_client_config(
    id: Option<String>,
    manager: tauri::State<'_, Manager>,
) -> Result<String, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.client_config(id.as_deref())).await
}
#[tauri::command]
async fn detect_ai_clients(
    id: Option<String>,
    manager: tauri::State<'_, Manager>,
) -> Result<clients::ClientScan, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.detect_ai_clients(id.as_deref())).await
}
#[tauri::command(rename_all = "camelCase")]
async fn connect_ai_client(
    client_id: String,
    id: Option<String>,
    manager: tauri::State<'_, Manager>,
) -> Result<clients::ConnectionResult, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.connect_ai_client(&client_id, id.as_deref())).await
}
#[tauri::command]
async fn get_workspace_graph(
    manager: tauri::State<'_, Manager>,
) -> Result<clients::WorkspaceGraph, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.workspace_graph()).await
}
#[tauri::command(rename_all = "camelCase")]
async fn set_workspace_connection(
    client_id: String,
    mcp_id: String,
    enabled: bool,
    manager: tauri::State<'_, Manager>,
) -> Result<clients::WorkspaceConnectionResult, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.set_workspace_connection(&client_id, &mcp_id, enabled)).await
}
#[tauri::command(rename_all = "camelCase")]
async fn restart_ai_client(
    client_id: String,
    manager: tauri::State<'_, Manager>,
) -> Result<client_runtime::RestartResult, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.restart_ai_client(&client_id)).await
}
#[tauri::command(rename_all = "camelCase")]
async fn undo_ai_client(
    client_id: String,
    manager: tauri::State<'_, Manager>,
) -> Result<clients::UndoResult, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.undo_ai_client(&client_id)).await
}
#[tauri::command(rename_all = "camelCase")]
async fn disconnect_ai_client(
    client_id: String,
    manager: tauri::State<'_, Manager>,
) -> Result<clients::DisconnectResult, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.disconnect_ai_client(&client_id)).await
}
#[tauri::command(rename_all = "camelCase")]
async fn open_ai_client_config(client_id: String) -> Result<(), String> {
    blocking(move || clients::open_config_folder(&client_id)).await
}
#[tauri::command]
async fn get_diagnostics(manager: tauri::State<'_, Manager>) -> Result<Value, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.diagnostics()).await
}
fn web_url(raw: &str) -> Result<reqwest::Url, String> {
    let invalid = "Only absolute HTTP and HTTPS links without credentials can be opened.";
    if !matches!(raw.split_once("://"), Some(("http" | "https", rest)) if !rest.starts_with('/'))
        || raw
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err(invalid.into());
    }
    let url = reqwest::Url::parse(raw).map_err(|_| invalid)?;
    if !url.has_host() || !url.username().is_empty() || url.password().is_some() {
        return Err(invalid.into());
    }
    Ok(url)
}

#[tauri::command]
async fn open_web(url: String) -> Result<(), String> {
    let safe = web_url(&url)?;
    blocking(move || open::that(safe.as_str()).map_err(|e| e.to_string())).await
}

#[test]
fn web_links_cannot_launch_files_or_protocol_handlers() {
    for unsafe_link in [
        "file:///C:/test",
        "javascript:alert(1)",
        "https://x@y",
        "https:///bad",
        "cmd:calc",
        "https://x\n",
    ] {
        assert!(web_url(unsafe_link).is_err());
    }
    assert!(web_url("https://example.org/a?x=1&b=2#c").is_ok());
}

#[tauri::command]
async fn open_external(url: String) -> Result<(), String> {
    blocking(move || manager::open_external(&url)).await
}
#[tauri::command]
async fn probe_mcp(id: String, manager: tauri::State<'_, Manager>) -> Result<Value, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.probe(&id)).await
}

pub(crate) struct StartupTiming(Option<std::time::Instant>);

impl StartupTiming {
    pub(crate) fn start() -> Self {
        Self(
            (std::env::var("XIM3K_HUB_STARTUP_TIMING").as_deref() == Ok("1"))
                .then(std::time::Instant::now),
        )
    }

    pub(crate) fn record(&self, phase: &str) {
        if let Some(started) = self.0 {
            eprintln!(
                "xim3k startup {phase}: {} ms",
                started.elapsed().as_millis()
            );
        }
    }
}

pub fn run() {
    let startup = StartupTiming::start();
    let manager = match Manager::new() {
        Ok(manager) => manager,
        Err(error) => {
            eprintln!("xim3k hub: {error}");
            return;
        }
    };
    startup.record("manager ready");
    let background = manager.clone();
    let agent = agent::Agent::new(&manager.root);
    startup.record("agent ready");
    let agent_setup = agent.clone();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(manager)
        .manage(agent)
        .setup(move |app| {
            startup.record("webview setup");
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                window.with_webview(|webview| {
                    if desktop_context_menu::configure(webview).is_err() {
                        eprintln!("Could not configure the Windows editing menu.");
                    }
                })?;
            }
            let handle = app.handle().clone();
            background.set_reporter(std::sync::Arc::new(move |progress| {
                let _ = handle.emit("hub:progress", progress);
            }));
            let handle = app.handle().clone();
            agent_setup.configure(move |event, payload| {
                let _ = handle.emit(event, payload);
            });
            let seeder = agent_setup.clone();
            tauri::async_runtime::spawn_blocking(move || seeder.seed_detected());
            std::thread::Builder::new()
                .name("hub-update-check".into())
                .spawn(move || loop {
                    if let Ok(_operation) = app_updates::operation() {
                        background.auto_cycle();
                    }
                    std::thread::sleep(std::time::Duration::from_secs(30 * 60));
                })?;
            Ok(())
        })
        .plugin(agent::checkpoints::plugin())
        .invoke_handler(tauri::generate_handler![
            get_mcp_usage,
            prepare_app_update,
            cancel_app_update,
            restore_app_update,
            check_app_update,
            download_app_update,
            install_app_update,
            get_dashboard,
            refresh_catalog,
            install_mcp,
            cancel_mcp_install,
            update_mcp,
            rollback_mcp,
            uninstall_mcp,
            set_preferences,
            save_mcp_config,
            save_mcp_setup,
            get_mcp_config,
            get_client_config,
            detect_ai_clients,
            connect_ai_client,
            get_workspace_graph,
            set_workspace_connection,
            restart_ai_client,
            undo_ai_client,
            disconnect_ai_client,
            open_ai_client_config,
            get_diagnostics,
            open_external,
            open_web,
            links::link_preview,
            links::cancel_link_preview,
            links::save_download,
            links::cancel_download,
            links::reveal_download,
            agent::shell::run_shell,
            agent::shell::cancel_shell,
            probe_mcp,
            agent::agent_state,
            agent::agent_attachment,
            agent::storage::agent_display_name,
            agent::storage::agent_artifact,
            agent::storage::agent_drafts,
            agent::storage::agent_save_drafts,
            agent::agent_pick_folder,
            agent::agent_create_project,
            agent::orchestrator::agent_project_settings,
            agent::orchestrator::agent_set_project_settings,
            agent::orchestrator::agent_scan_vault,
            agent::skill_suggest::agent_register_skill_vault,
            agent::skill_suggest::agent_suggest_skills,
            agent::skill_suggest::agent_cancel_skill_suggest,
            agent::skill_suggest::agent_skill_suggest_status,
            agent::orchestrator::agent_default_orchestrator_rules,
            agent::agent_rename_project,
            agent::agent_delete_project,
            agent::agent_create_session,
            agent::agent_rename_session,
            agent::agent_delete_session,
            agent::agent_get_session,
            agent::agent_references,
            agent::budgets::agent_save_receipt,
            agent::budgets::agent_radar,
            agent::budgets::agent_budget,
            agent::turns::agent_control,
            agent::agent_send,
            agent::agent_interrupt,
            agent::agent_compact,
            agent::api::agent_api_models,
            agent::api::agent_api_add,
            agent::api::agent_api_settings,
            agent::sign_in::agent_sign_in,
            agent::sign_in::agent_sign_in_status,
            agent::sign_in::agent_sign_in_close,
            agent::sign_in::agent_open_sign_in,
            agent::sign_in::agent_sign_in_link,
            agent::sign_in::agent_account_email,
            agent::sign_in::agent_submit_sign_in,
            agent::agent_rename_provider,
            agent::agent_add_provider,
            agent::agent_remove_provider,
            agent::agent_set_provider_sub_agent,
            agent::agent_provider_kinds,
            agent::agent_provider_status,
            agent::updates::agent_provider_update_status,
            agent::updates::agent_update_provider,
            agent::updates::agent_install_provider,
            agent::updates::agent_cli_job,
            agent::updates::agent_cancel_cli_job,
            agent::updates::agent_open_provider_instructions,
            agent::agent_models,
            agent::agent_usage,
            notifications::agent_notify,
            agent::requests::agent_access,
            agent::requests::agent_access_options,
            agent::requests::agent_requests,
            agent::requests::agent_decide,
            agent::agent_meter,
            agent::agent_git_status,
            agent::agent_git_diff,
            agent::agent_provider_login
        ])
        .run(tauri::generate_context!())
        .expect("Tauri could not start xim3k hub");
}

fn as_value(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}
pub fn run_cli() -> Option<i32> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let mode = args.first().map(String::as_str)?;
    if mode != "--mcp" && mode != "--hub-cli" {
        return None;
    }
    let result = (|| -> Result<Value, String> {
        let manager = Manager::new()?;
        if mode == "--mcp" {
            let id = args.get(1).ok_or("Usage: xim3k-hub --mcp <id>")?;
            let code = manager.launch(id)?;
            return Ok(json!({"exitCode":code}));
        }
        let action = args
            .get(1)
            .map(String::as_str)
            .ok_or("Usage: xim3k-hub --hub-cli <action> [id] [JSON]")?;
        let id = || {
            args.get(2)
                .map(String::as_str)
                .ok_or("This action requires an MCP id.")
        };
        match action {
            "dashboard" => as_value(manager.dashboard()?),
            "usage" => as_value(manager.mcp_usage()?),
            "refresh" => as_value(manager.refresh()?),
            "install" | "update" => as_value(manager.install(id()?)?),
            "rollback" => as_value(manager.rollback(id()?)?),
            "uninstall" => as_value(manager.uninstall(id()?)?),
            "probe" => manager.probe(id()?),
            "client-config" => {
                serde_json::from_str(&manager.client_config(args.get(2).map(String::as_str))?)
                    .map_err(|e| e.to_string())
            }
            "clients" => as_value(manager.detect_ai_clients(args.get(2).map(String::as_str))?),
            "connect-client" => {
                as_value(manager.connect_ai_client(id()?, args.get(3).map(String::as_str))?)
            }
            "workspace-graph" => as_value(manager.workspace_graph()?),
            "workspace-connection" => {
                let mcp_id = args
                    .get(3)
                    .ok_or("workspace-connection requires client id, MCP id and true/false")?;
                let enabled = args
                    .get(4)
                    .ok_or("workspace-connection requires true/false")?
                    .parse::<bool>()
                    .map_err(|_| "workspace-connection requires true/false")?;
                as_value(manager.set_workspace_connection(id()?, mcp_id, enabled)?)
            }
            "undo-client" => as_value(manager.undo_ai_client(id()?)?),
            "disconnect-client" => as_value(manager.disconnect_ai_client(id()?)?),
            "get-config" => as_value(manager.get_config(id()?)?),
            "diagnostics" => manager.diagnostics(),
            "preferences" => {
                let p: Preferences =
                    serde_json::from_str(args.get(2).ok_or("preferences requires a JSON object")?)
                        .map_err(|e| e.to_string())?;
                as_value(manager.preferences(p)?)
            }
            "config" => {
                let env: BTreeMap<String, String> = serde_json::from_str(
                    args.get(3)
                        .ok_or("config requires id and a JSON environment map")?,
                )
                .map_err(|e| e.to_string())?;
                as_value(manager.save_config(id()?, env)?)
            }
            _ => Err("Unknown CLI action.".into()),
        }
    })();
    Some(match result {
        Ok(value) => {
            if mode == "--mcp" {
                value.get("exitCode").and_then(Value::as_i64).unwrap_or(1) as i32
            } else {
                println!(
                    "{}",
                    serde_json::to_string(&value).unwrap_or_else(|_| "{}".into())
                );
                0
            }
        }
        Err(error) => {
            eprintln!("xim3k hub: {error}");
            1
        }
    })
}
