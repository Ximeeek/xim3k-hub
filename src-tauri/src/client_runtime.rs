//! Process generations track an unacknowledged configuration change, not proof
//! that a client needs a whole-application restart. Client-specific refresh
//! advice is separate; watching a file never proves successful tool loading.
//! Only process IDs, creation times and hashed image paths reach disk. No command
//! lines, window titles, prompts, or arbitrary executable paths reach the UI.
use crate::io;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientRuntime {
    pub running: bool,
    pub state_unknown: bool,
    pub refresh_required: bool,
    pub restart_required: bool,
    pub can_restart: bool,
    pub refresh: crate::client_refresh::RefreshPolicy,
    pub message: String,
    pub hosts: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartResult {
    pub message: String,
    pub runtime: ClientRuntime,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Process {
    pid: u32,
    parent_pid: u32,
    birth: u64,
    exe: PathBuf,
    #[serde(default)]
    window: bool,
    #[serde(default)]
    cli_clients: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Identity {
    pid: u32,
    birth: u64,
    image_hash: String,
}
impl Process {
    fn identity(&self) -> Identity {
        Identity {
            pid: self.pid,
            birth: self.birth,
            image_hash: io::sha256(self.exe.to_string_lossy().to_lowercase().as_bytes()),
        }
    }
    fn name(&self) -> String {
        self.exe
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_lowercase()
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pending {
    schema: u32,
    processes: BTreeSet<Identity>,
    #[serde(default)]
    unknown: bool,
}

pub struct RuntimeSnapshot {
    processes: Result<Vec<Process>, String>,
}

#[derive(Clone)]
struct Host {
    process: Process,
    label: &'static str,
    automatic: bool,
}

fn gui_label(name: &str) -> Option<&'static str> {
    Some(match name {
        "codex.exe" => "Codex",
        "claude.exe" => "Claude",
        "antigravity.exe" => "Antigravity",
        "cursor.exe" => "Cursor",
        "windsurf.exe" => "Windsurf",
        "windsurf - insiders.exe" => "Windsurf Insiders",
        "windsurf - next.exe" => "Windsurf Next",
        "code.exe" => "VS Code",
        "code - insiders.exe" => "VS Code Insiders",
        "zed.exe" => "Zed",
        "t3 code (beta).exe" | "t3 code.exe" | "t3-code.exe" => "T3 Code",
        _ => return None,
    })
}

fn matches_client(client: &str, process: &Process) -> bool {
    if process.cli_clients.iter().any(|id| id == client) {
        return true;
    }
    let name = process.name();
    let image = process.exe.to_string_lossy().to_lowercase();
    match client {
        "codex" => name == "codex.exe",
        "claude-code" => {
            name == "claude.exe"
                && !image.contains("anthropicclaude")
                && !image.contains("\\claude\\app-")
                && !image.contains("claude_pzs8")
        }
        "claude-desktop" | "claude-desktop-store" => {
            name == "claude.exe"
                && (image.contains("anthropicclaude")
                    || image.contains("\\claude\\app-")
                    || image.contains("claude_pzs8"))
        }
        "antigravity" | "antigravity-legacy" => {
            matches!(name.as_str(), "antigravity.exe" | "agy.exe")
        }
        "cursor" => name == "cursor.exe",
        "windsurf" => {
            name == "windsurf.exe"
                && !image.contains("windsurf-next")
                && !image.contains("windsurf-insiders")
        }
        "windsurf-next" => name.starts_with("windsurf") && image.contains("windsurf-next"),
        "windsurf-insiders" => name.starts_with("windsurf") && image.contains("windsurf-insiders"),
        "copilot" => matches!(
            name.as_str(),
            "copilot.exe" | "code.exe" | "code - insiders.exe"
        ),
        "gemini-cli" => name == "gemini.exe",
        "cline-cli" => name == "cline.exe",
        "zed" => name == "zed.exe",
        id if id.ends_with("vscode-insiders") || id == "vscode-insiders-legacy" => {
            name == "code - insiders.exe"
        }
        id if id.ends_with("vscode") || id == "vscode-legacy" => name == "code.exe",
        id if id.ends_with("cursor") => name == "cursor.exe",
        id if id.ends_with("windsurf") => name == "windsurf.exe",
        _ => false,
    }
}

fn hosts(client: &str, processes: &[Process]) -> Vec<Host> {
    let mut result = Vec::new();
    for candidate in processes
        .iter()
        .filter(|process| matches_client(client, process))
    {
        let mut current = candidate;
        let mut selected = candidate;
        let mut seen = BTreeSet::new();
        for _ in 0..24 {
            if !seen.insert(current.pid) {
                break;
            }
            let Some(parent) = processes
                .iter()
                .find(|p| p.pid == current.parent_pid && p.birth <= current.birth)
            else {
                break;
            };
            if gui_label(&parent.name()).is_some() {
                selected = parent;
            }
            current = parent;
        }
        let label = gui_label(&selected.name()).unwrap_or(match client {
            "gemini-cli" => "Gemini CLI",
            "copilot" => "GitHub Copilot",
            "cline-cli" => "Cline CLI",
            _ => "AI client CLI",
        });
        // Editor/third-party hosts can contain unsaved files or several providers.
        // We never kill a sidecar or reconstruct a terminal's missing arguments.
        let automatic = selected.window && trusted_product_image(&selected.exe, label);
        if !result
            .iter()
            .any(|host: &Host| host.process.identity() == selected.identity())
        {
            result.push(Host {
                process: selected.clone(),
                label,
                automatic,
            });
        }
    }
    result
}

fn trusted_product_image(path: &Path, label: &str) -> bool {
    let image = path.to_string_lossy().replace('/', "\\").to_lowercase();
    let program_files = std::env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("C:/Program Files"));
    let store = format!(
        "{}\\windowsapps\\",
        program_files
            .to_string_lossy()
            .replace('/', "\\")
            .to_lowercase()
    );
    match label {
        "Codex" => {
            image.starts_with(&format!("{store}openai.codex_")) && image.ends_with("\\codex.exe")
        }
        "Claude" => {
            let local = dirs::data_local_dir()
                .unwrap_or_default()
                .to_string_lossy()
                .replace('/', "\\")
                .to_lowercase();
            (!local.is_empty() && image == format!("{local}\\anthropicclaude\\claude.exe"))
                || (image.starts_with(&format!("{store}claude_"))
                    && image.ends_with("\\claude.exe"))
        }
        _ => false,
    }
}

fn receipt_path(root: &Path, client: &str) -> PathBuf {
    root.join("client-connections")
        .join(client)
        .join("restart.json")
}

fn read_pending(path: &Path) -> Result<Option<Pending>, String> {
    crate::clients::validate_path(path)?;
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Restart state could not be inspected.".into()),
    };
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 256 * 1024 {
        return Err("Restart state requires a manual client restart.".into());
    }
    let pending: Pending =
        serde_json::from_slice(&fs::read(path).map_err(|_| "Restart state could not be read.")?)
            .map_err(|_| "Restart state could not be verified.")?;
    if pending.schema != 1 || pending.processes.len() > 1024 {
        return Err("Restart state is not supported.".into());
    }
    Ok(Some(pending))
}

pub fn capture() -> RuntimeSnapshot {
    // Isolated UI/native tests must never observe or manipulate personal clients.
    if let Some(root) = std::env::var_os("XIM3K_HUB_CLIENTS_ROOT") {
        #[cfg(debug_assertions)]
        {
            let path = PathBuf::from(root).join("runtime-processes.json");
            let processes = match fs::metadata(&path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
                Ok(meta) if meta.len() <= 256 * 1024 => fs::read(&path)
                    .map_err(|_| "Fixture read failed.".into())
                    .and_then(|bytes| {
                        serde_json::from_slice::<Vec<Process>>(&bytes)
                            .map_err(|_| "Fixture process state is invalid.".into())
                    }),
                _ => Err("Fixture process state could not be inspected.".into()),
            };
            return RuntimeSnapshot { processes };
        }
        #[cfg(not(debug_assertions))]
        {
            let _ = root;
            return RuntimeSnapshot {
                processes: Ok(vec![]),
            };
        }
    }
    if cfg!(test) {
        return RuntimeSnapshot {
            processes: Ok(vec![]),
        };
    }
    RuntimeSnapshot {
        processes: platform::processes(),
    }
}

pub fn view(root: &Path, client: &str, snapshot: &RuntimeSnapshot) -> ClientRuntime {
    let mut runtime = inspect(root, client, snapshot);
    let older_generation = runtime.restart_required;
    let tracking_unknown = runtime.state_unknown;
    runtime.refresh = if tracking_unknown {
        crate::client_refresh::RefreshPolicy::default()
    } else {
        crate::client_refresh::policy(client)
    };
    runtime.state_unknown = tracking_unknown;
    runtime.restart_required = older_generation
        && !tracking_unknown
        && runtime.refresh.mode == crate::client_refresh::RefreshMode::AppRestart;
    runtime.refresh_required = older_generation
        && !tracking_unknown
        && runtime.refresh.mode != crate::client_refresh::RefreshMode::Automatic;
    runtime
}

fn inspect(root: &Path, client: &str, snapshot: &RuntimeSnapshot) -> ClientRuntime {
    let path = receipt_path(root, client);
    match (&snapshot.processes, read_pending(&path)) {
        (Ok(processes), Ok(mut pending)) => {
            let hosts = hosts(client, processes);
            if let Some(pending) = pending.as_mut().filter(|pending| pending.unknown) {
                // A failed earlier scan cannot prove which generation loaded the
                // old config. Establish a baseline now, then await its exit.
                pending.processes.extend(processes.iter().filter(|process| matches_client(client, process)).map(Process::identity));
                pending.unknown = false;
                if io::atomic_json(&path, pending).is_err() {
                    return ClientRuntime { running: !hosts.is_empty(), state_unknown: true, message: "Refresh tracking could not be saved. Check MCP status inside the client; no process was changed.".into(), ..ClientRuntime::default() };
                }
            }
            let live: BTreeSet<_> = processes.iter().map(Process::identity).collect();
            let required = pending.as_ref().is_some_and(|p| p.unknown || !p.processes.is_disjoint(&live));
            // An unknown discovery result cannot prove old sessions have ended.
            if pending.is_some() && !required { let _ = fs::remove_file(&path); }
            let can_restart = required && hosts.len() == 1 && hosts.iter().all(|host| host.automatic);
            let labels: BTreeSet<_> = hosts.iter().map(|host| host.label.to_string()).collect();
            let refresh = crate::client_refresh::policy(client);
            let message = if required {
                format!("Configuration saved. {} Loading these changes in an existing session is not confirmed by the hub.", refresh.instructions)
            } else if hosts.is_empty() {
                "Configuration saved. New client sessions can load these MCP servers.".into()
            } else {
                "The client is running. Configuration presence does not confirm a live MCP connection.".into()
            };
            ClientRuntime { running: !hosts.is_empty(), restart_required: required, can_restart, refresh, message, hosts: labels.into_iter().collect(), ..ClientRuntime::default() }
        }
        _ => ClientRuntime { running: false, state_unknown: true, message: "Client runtime state could not be verified. Check MCP status inside the client; no process was changed.".into(), ..ClientRuntime::default() },
    }
}

/// Called after successful configuration additions or removals, including auto-sync.
/// Take the union: another install must not forget a still-open old session.
pub fn changed(root: &Path, client: &str, before: &RuntimeSnapshot) -> ClientRuntime {
    let after = capture();
    let path = receipt_path(root, client);
    if crate::clients::validate_path(&path).is_err() {
        return tracking_failure(client);
    }
    let mut pending = match read_pending(&path) {
        Ok(Some(pending)) => pending,
        Ok(None) => Pending {
            schema: 1,
            ..Pending::default()
        },
        Err(_) => return tracking_failure(client),
    };
    for snapshot in [before, &after] {
        match &snapshot.processes {
            Ok(processes) => {
                for process in processes
                    .iter()
                    .filter(|process| matches_client(client, process))
                {
                    pending.processes.insert(process.identity());
                }
            }
            Err(_) => pending.unknown = true,
        }
    }
    if (!pending.processes.is_empty() || pending.unknown)
        && io::atomic_json(&path, &pending).is_err()
    {
        return tracking_failure(client);
    }
    view(root, client, &after)
}

fn tracking_failure(_client: &str) -> ClientRuntime {
    ClientRuntime {
        state_unknown: true,
        message: "Configuration saved, but refresh tracking could not be verified. Check MCP status inside the client. No application was interrupted.".into(),
        ..ClientRuntime::default()
    }
}

pub fn restart(root: &Path, client: &str) -> Result<RestartResult, String> {
    if std::env::var_os("XIM3K_HUB_CLIENTS_ROOT").is_some() {
        return Err(
            "Isolated tests never restart real client processes. Restart remains required.".into(),
        );
    }
    let snapshot = capture();
    let runtime = view(root, client, &snapshot);
    if !runtime.refresh_required {
        return Ok(RestartResult {
            message: "No pending client configuration refresh.".into(),
            runtime,
        });
    }
    if !runtime.can_restart {
        return Err(
            "This client must be restarted in its owning app or terminal. No process was stopped."
                .into(),
        );
    }
    let processes = snapshot.processes?;
    let targets = hosts(client, &processes);
    // All targets are checked before the first close request. Never partial-close
    // a mixed app/CLI set or terminate a managed host just to refresh one sidecar.
    if targets.iter().any(|host| !host.automatic) {
        return Err("A client session requires manual restart.".into());
    }
    platform::restart(&targets)?;
    let runtime = view(root, client, &capture());
    Ok(RestartResult {
        message: "The app was reopened. Start a new conversation to use the saved MCP servers."
            .into(),
        runtime,
    })
}

#[cfg(not(windows))]
mod platform {
    use super::*;
    pub fn processes() -> Result<Vec<Process>, String> {
        Err("Runtime detection is currently available on Windows.".into())
    }
    pub fn restart(_: &[Host]) -> Result<(), String> {
        Err("Restart this client manually on this platform.".into())
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        io::Read,
        mem::size_of,
        os::windows::io::{FromRawHandle, OwnedHandle},
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };
    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, FILETIME, HANDLE, HWND, INVALID_HANDLE_VALUE, LPARAM, STILL_ACTIVE,
        },
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                TH32CS_SNAPPROCESS,
            },
            Threading::{
                GetExitCodeProcess, GetProcessTimes, OpenProcess, QueryFullProcessImageNameW,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GetWindow, GetWindowLongPtrW, GetWindowThreadProcessId, IsWindowVisible,
            PostMessageW, GWL_STYLE, GW_OWNER, WM_CLOSE, WS_DISABLED,
        },
    };

    fn inspect(pid: u32, parent_pid: u32) -> Option<Process> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return None;
        }
        let mut buffer = vec![0u16; 32768];
        let mut length = buffer.len() as u32;
        let mut birth = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let mut exit_code = 0;
        let ok = unsafe {
            QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut length) != 0
                && GetProcessTimes(handle, &mut birth, &mut exit, &mut kernel, &mut user) != 0
                && GetExitCodeProcess(handle, &mut exit_code) != 0
                && exit_code == STILL_ACTIVE as u32
        };
        unsafe {
            CloseHandle(handle);
        }
        if !ok {
            return None;
        }
        Some(Process {
            pid,
            parent_pid,
            birth: (u64::from(birth.dwHighDateTime) << 32) | u64::from(birth.dwLowDateTime),
            exe: PathBuf::from(String::from_utf16_lossy(&buffer[..length as usize])),
            window: false,
            cli_clients: vec![],
        })
    }

    unsafe extern "system" fn collect_windows(window: HWND, data: LPARAM) -> i32 {
        let ids = &mut *(data as *mut BTreeSet<u32>);
        if IsWindowVisible(window) != 0 && GetWindow(window, GW_OWNER).is_null() {
            let mut pid = 0;
            GetWindowThreadProcessId(window, &mut pid);
            ids.insert(pid);
        }
        1
    }
    pub fn processes() -> Result<Vec<Process>, String> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snapshot == INVALID_HANDLE_VALUE {
            return Err("Client process discovery failed.".into());
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut result = Vec::new();
        let mut available = unsafe { Process32FirstW(snapshot, &mut entry) } != 0;
        let mut incomplete = false;
        let mut count = 0;
        while available && count < 16384 {
            count += 1;
            if let Some(process) = inspect(entry.th32ProcessID, entry.th32ParentProcessID) {
                result.push(process);
            } else {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|c| *c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..end]).to_lowercase();
                incomplete |= gui_label(&name).is_some()
                    || matches!(
                        name.as_str(),
                        "agy.exe"
                            | "gemini.exe"
                            | "cline.exe"
                            | "copilot.exe"
                            | "node.exe"
                            | "bun.exe"
                    );
            }
            available = unsafe { Process32NextW(snapshot, &mut entry) } != 0;
        }
        unsafe {
            CloseHandle(snapshot);
        }
        if incomplete || available {
            return Err("Some client process identities could not be verified.".into());
        }
        let mut windows: BTreeSet<u32> = BTreeSet::new();
        if unsafe { EnumWindows(Some(collect_windows), &mut windows as *mut _ as LPARAM) } == 0 {
            return Err("Client windows could not be inspected.".into());
        }
        for process in &mut result {
            process.window = windows.contains(&process.pid);
        }
        if result
            .iter()
            .any(|process| matches!(process.name().as_str(), "node.exe" | "bun.exe"))
        {
            let scripts = script_clients()?;
            for process in &mut result {
                process.cli_clients = scripts
                    .iter()
                    .filter(|entry| entry.pid == process.pid)
                    .map(|entry| entry.client.clone())
                    .collect();
            }
        }
        Ok(result)
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ScriptClient {
        pid: u32,
        client: String,
    }

    fn script_clients() -> Result<Vec<ScriptClient>, String> {
        // Fixed local query: classify supported Node/Bun entrypoints inside the
        // helper. Command lines never cross the pipe or enter persistent state.
        const QUERY: &str = r#"$ErrorActionPreference='Stop';$rows=@();Get-CimInstance Win32_Process -OperationTimeoutSec 3 -Filter "Name='node.exe' OR Name='bun.exe'" | ForEach-Object {$c=$_.CommandLine;if([string]::IsNullOrWhiteSpace($c)){throw 'Client commandline unavailable'};if($null -ne $c){$c=$c.Replace('\','/').ToLowerInvariant();$id=$null;if($c -match '/@openai/codex/'){ $id='codex' }elseif($c -match '/@anthropic-ai/claude-code/'){ $id='claude-code' }elseif($c -match '/@google/gemini-cli/'){ $id='gemini-cli' }elseif($c -match '/@github/copilot/'){ $id='copilot' }elseif($c -match '/cline/(dist|bin)/'){ $id='cline-cli' };if($id){$rows+=@{pid=[uint32]$_.ProcessId;client=$id}}}};if($rows.Count -gt 1024){throw 'Too many clients'};ConvertTo-Json -InputObject @($rows) -Compress"#;
        let system = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or("Windows runtime discovery could not locate its local query helper.")?;
        let helper = system.join("System32/WindowsPowerShell/v1.0/powershell.exe");
        let mut child = io::command(helper)
            .args(["-NoProfile", "-NonInteractive", "-Command", QUERY])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "Script-based client discovery could not start.")?;
        let mut output = child
            .stdout
            .take()
            .ok_or("Script-based client discovery has no output pipe.")?;
        let reader = thread::spawn(move || {
            let mut bytes = Vec::new();
            output
                .by_ref()
                .take(128 * 1024 + 1)
                .read_to_end(&mut bytes)
                .map(|_| bytes)
        });
        let deadline = Instant::now() + Duration::from_secs(6);
        let result = loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    break if status.success() {
                        Ok(())
                    } else {
                        Err("Script-based client discovery failed.")
                    }
                }
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(25)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err("Script-based client discovery timed out.");
                }
            }
        };
        let bytes = reader
            .join()
            .map_err(|_| "Script-based client discovery reader failed.")?
            .map_err(|_| "Script-based client discovery output failed.")?;
        result?;
        if bytes.len() > 128 * 1024 {
            return Err("Script-based client discovery exceeded its output limit.".into());
        }
        let entries: Vec<ScriptClient> = serde_json::from_slice(&bytes)
            .map_err(|_| "Script-based client discovery returned invalid data.")?;
        if entries.len() > 1024
            || entries.iter().any(|entry| {
                !matches!(
                    entry.client.as_str(),
                    "codex" | "claude-code" | "gemini-cli" | "copilot" | "cline-cli"
                )
            })
        {
            return Err("Script-based client discovery returned an unexpected client.".into());
        }
        Ok(entries)
    }

    struct CloseRequest {
        pid: u32,
        expected: Identity,
        handle: HANDLE,
        sent: bool,
    }
    unsafe extern "system" fn close_windows(window: HWND, data: LPARAM) -> i32 {
        let request = &mut *(data as *mut CloseRequest);
        let mut pid = 0;
        GetWindowThreadProcessId(window, &mut pid);
        let mut exit_code = 0;
        if pid == request.pid
            && IsWindowVisible(window) != 0
            && GetWindowLongPtrW(window, GWL_STYLE) as u32 & WS_DISABLED == 0
            && GetWindow(window, GW_OWNER).is_null()
            && inspect(pid, 0).as_ref().map(Process::identity) == Some(request.expected.clone())
            && GetExitCodeProcess(request.handle, &mut exit_code) != 0
            && exit_code == STILL_ACTIVE as u32
            && PostMessageW(window, WM_CLOSE, 0, 0) != 0
        {
            request.sent = true;
        }
        1
    }
    pub fn restart(hosts: &[Host]) -> Result<(), String> {
        // Retain verified image paths in memory only. No renderer command, PID,
        // shell string, working directory, or executable is accepted.
        let mut held = Vec::new();
        for host in hosts {
            let handle =
                unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, host.process.pid) };
            if handle.is_null() {
                return Err("The client closed while confirming restart. Scan again; no close request was sent.".into());
            }
            // Holding the process object across identity checks and WM_CLOSE
            // prevents its PID from being reused for an unrelated process.
            held.push(unsafe { OwnedHandle::from_raw_handle(handle) });
            if inspect(host.process.pid, host.process.parent_pid)
                .as_ref()
                .map(Process::identity)
                != Some(host.process.identity())
            {
                return Err("The client changed while confirming restart. Scan again; no process was changed.".into());
            }
            if !host.process.exe.is_file() {
                return Err("The client app could not be verified for reopening.".into());
            }
        }
        for (host, handle) in hosts.iter().zip(&held) {
            use std::os::windows::io::AsRawHandle;
            let mut request = CloseRequest {
                pid: host.process.pid,
                expected: host.process.identity(),
                handle: handle.as_raw_handle(),
                sent: false,
            };
            unsafe {
                EnumWindows(Some(close_windows), &mut request as *mut _ as LPARAM);
            }
            if !request.sent {
                return Err("The app could not be asked to close. Restart it manually; no process was forced to stop.".into());
            }
        }
        let deadline = Instant::now() + Duration::from_secs(12);
        while hosts.iter().any(|host| {
            inspect(host.process.pid, host.process.parent_pid)
                .as_ref()
                .map(Process::identity)
                == Some(host.process.identity())
        }) {
            if Instant::now() >= deadline {
                return Err("The app stayed open, possibly for unsaved work or its tray. Finish your work and restart it manually. No process was forced to stop.".into());
            }
            thread::sleep(Duration::from_millis(100));
        }
        for host in hosts {
            Command::new(&host.process.exe).spawn().map_err(|_| "The app closed but could not be reopened. Open it normally; your saved configuration is unchanged.")?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn process(pid: u32, parent_pid: u32, birth: u64, exe: &str, window: bool) -> Process {
        Process {
            pid,
            parent_pid,
            birth,
            exe: PathBuf::from(exe),
            window,
            cli_clients: vec![],
        }
    }
    #[test]
    fn codex_t3_sidecar_is_manual_and_attributed_to_host() {
        let p = vec![
            process(10, 0, 1, "C:/apps/T3 Code (Beta).exe", true),
            process(11, 10, 2, "C:/tools/codex.exe", false),
        ];
        let h = hosts("codex", &p);
        assert_eq!(h.len(), 1);
        assert_eq!(h[0].label, "T3 Code");
        assert!(!h[0].automatic);
    }
    #[test]
    fn cli_is_never_reconstructed_but_native_gui_can_close_gracefully() {
        assert!(!hosts("codex", &[process(1, 0, 1, "C:/tools/codex.exe", false)])[0].automatic);
        assert!(!hosts("codex", &[process(1, 0, 1, "C:/apps/Codex.exe", true)])[0].automatic);
        assert!(
            hosts(
                "codex",
                &[process(
                    1,
                    0,
                    1,
                    "C:/Program Files/WindowsApps/OpenAI.Codex_26.0_x64__test/app/Codex.exe",
                    true
                )]
            )[0]
            .automatic
        );
    }
    #[test]
    fn reused_parent_pid_is_not_a_host() {
        let p = vec![
            process(10, 0, 3, "C:/apps/T3 Code.exe", true),
            process(11, 10, 2, "C:/tools/codex.exe", false),
        ];
        assert_eq!(hosts("codex", &p)[0].process.pid, 11);
    }
    #[test]
    fn electron_child_before_parent_has_identical_restart_eligibility() {
        let root = process(
            10,
            0,
            1,
            "C:/Program Files/WindowsApps/OpenAI.Codex_26.0_x64__test/app/Codex.exe",
            true,
        );
        let child = process(
            11,
            10,
            2,
            "C:/Program Files/WindowsApps/OpenAI.Codex_26.0_x64__test/app/Codex.exe",
            false,
        );
        for processes in [vec![root.clone(), child.clone()], vec![child, root]] {
            let hosts = hosts("codex", &processes);
            assert_eq!(hosts.len(), 1);
            assert!(hosts[0].automatic);
            assert_eq!(hosts[0].process.pid, 10);
        }
    }
    #[test]
    fn node_cli_classification_never_makes_terminal_restartable() {
        let mut node = process(4, 0, 2, "C:/Program Files/nodejs/node.exe", false);
        node.cli_clients = vec!["gemini-cli".into()];
        assert!(matches_client("gemini-cli", &node));
        assert!(!matches_client("codex", &node));
        let host = hosts("gemini-cli", &[node]);
        assert_eq!(host[0].label, "Gemini CLI");
        assert!(!host[0].automatic);
    }
    #[test]
    fn codex_new_session_clears_pending_without_closing_owning_t3_host() {
        let dir = tempfile::tempdir().unwrap();
        let t3 = process(10, 0, 1, "C:/apps/T3 Code.exe", true);
        let old = process(11, 10, 2, "C:/tools/codex.exe", false);
        let receipt = receipt_path(dir.path(), "codex");
        io::atomic_json(
            &receipt,
            &Pending {
                schema: 1,
                processes: BTreeSet::from([old.identity()]),
                unknown: false,
            },
        )
        .unwrap();
        assert!(
            view(
                dir.path(),
                "codex",
                &RuntimeSnapshot {
                    processes: Ok(vec![t3.clone(), old])
                }
            )
            .refresh_required
        );
        let next = process(12, 10, 3, "C:/tools/codex.exe", false);
        let state = view(
            dir.path(),
            "codex",
            &RuntimeSnapshot {
                processes: Ok(vec![t3, next]),
            },
        );
        assert!(state.running);
        assert!(!state.restart_required);
    }
    #[test]
    fn failed_discovery_baselines_then_recovers_after_manual_restart() {
        let dir = tempfile::tempdir().unwrap();
        let process = process(10, 0, 1, "C:/tools/codex.exe", false);
        let receipt = receipt_path(dir.path(), "codex");
        io::atomic_json(
            &receipt,
            &Pending {
                schema: 1,
                processes: BTreeSet::new(),
                unknown: true,
            },
        )
        .unwrap();
        assert!(
            view(
                dir.path(),
                "codex",
                &RuntimeSnapshot {
                    processes: Ok(vec![process.clone()])
                }
            )
            .refresh_required
        );
        assert!(!read_pending(&receipt).unwrap().unwrap().unknown);
        assert!(
            !view(
                dir.path(),
                "codex",
                &RuntimeSnapshot {
                    processes: Ok(vec![])
                }
            )
            .refresh_required
        );
    }
    #[test]
    fn malformed_restart_receipt_is_never_silently_erased() {
        let dir = tempfile::tempdir().unwrap();
        let receipt = receipt_path(dir.path(), "codex");
        io::atomic_write(&receipt, b"unverified").unwrap();
        let state = view(
            dir.path(),
            "codex",
            &RuntimeSnapshot {
                processes: Ok(vec![]),
            },
        );
        assert!(state.state_unknown);
        assert!(!state.refresh_required);
        assert!(!state.restart_required);
        assert!(!state.can_restart);
        assert_eq!(fs::read(receipt).unwrap(), b"unverified");
    }
    #[test]
    fn pending_survives_old_process_and_clears_on_new_generation() {
        let dir = tempfile::tempdir().unwrap();
        let p = process(1, 0, 100, "C:/tools/codex.exe", false);
        let receipt = receipt_path(dir.path(), "codex");
        io::atomic_json(
            &receipt,
            &Pending {
                schema: 1,
                processes: BTreeSet::from([p.identity()]),
                unknown: false,
            },
        )
        .unwrap();
        assert!(
            view(
                dir.path(),
                "codex",
                &RuntimeSnapshot {
                    processes: Ok(vec![p.clone()])
                }
            )
            .refresh_required
        );
        let mut next = p;
        next.birth += 1;
        assert!(
            !view(
                dir.path(),
                "codex",
                &RuntimeSnapshot {
                    processes: Ok(vec![next])
                }
            )
            .refresh_required
        );
        assert!(!receipt.exists());
    }

    #[test]
    fn closed_client_clears_restart_requirement_for_every_client_type() {
        for client in ["codex", "claude-code", "cursor", "gemini-cli"] {
            let dir = tempfile::tempdir().unwrap();
            let process = process(1, 0, 100, "C:/tools/client.exe", false);
            io::atomic_json(
                &receipt_path(dir.path(), client),
                &Pending {
                    schema: 1,
                    processes: BTreeSet::from([process.identity()]),
                    unknown: false,
                },
            )
            .unwrap();
            let state = view(
                dir.path(),
                client,
                &RuntimeSnapshot {
                    processes: Ok(vec![]),
                },
            );
            assert!(!state.running, "{client}");
            assert!(!state.state_unknown, "{client}");
            assert!(!state.refresh_required, "{client}");
            assert!(!state.restart_required, "{client}");
            assert!(!receipt_path(dir.path(), client).exists(), "{client}");
        }
    }

    #[test]
    fn discovery_failure_never_clears_pending_and_receipt_has_no_paths() {
        let dir = tempfile::tempdir().unwrap();
        let p = process(1, 0, 100, "C:/private-user/tools/codex.exe", false);
        let receipt = receipt_path(dir.path(), "codex");
        io::atomic_json(
            &receipt,
            &Pending {
                schema: 1,
                processes: BTreeSet::from([p.identity()]),
                unknown: false,
            },
        )
        .unwrap();
        let view = view(
            dir.path(),
            "codex",
            &RuntimeSnapshot {
                processes: Err("unavailable".into()),
            },
        );
        assert!(view.state_unknown);
        assert!(!view.refresh_required);
        assert!(!view.restart_required);
        assert!(!view.can_restart);
        assert!(receipt.exists());
        assert!(!fs::read_to_string(receipt)
            .unwrap()
            .contains("private-user"));
    }

    #[test]
    fn automatic_watchers_do_not_report_a_whole_client_restart_as_required() {
        let dir = tempfile::tempdir().unwrap();
        let p = process(1, 0, 100, "C:/tools/cursor.exe", false);
        io::atomic_json(
            &receipt_path(dir.path(), "cursor"),
            &Pending {
                schema: 1,
                processes: BTreeSet::from([p.identity()]),
                unknown: false,
            },
        )
        .unwrap();
        let runtime = view(
            dir.path(),
            "cursor",
            &RuntimeSnapshot {
                processes: Ok(vec![p]),
            },
        );
        assert!(runtime.running);
        assert!(!runtime.refresh_required);
        assert!(!runtime.restart_required);
        assert_eq!(
            runtime.refresh.mode,
            crate::client_refresh::RefreshMode::Automatic
        );
    }

    #[test]
    fn existing_codex_generation_is_pending_but_not_a_full_app_restart_requirement() {
        let dir = tempfile::tempdir().unwrap();
        let p = process(1, 0, 100, "C:/tools/codex.exe", false);
        io::atomic_json(
            &receipt_path(dir.path(), "codex"),
            &Pending {
                schema: 1,
                processes: BTreeSet::from([p.identity()]),
                unknown: false,
            },
        )
        .unwrap();
        let runtime = view(
            dir.path(),
            "codex",
            &RuntimeSnapshot {
                processes: Ok(vec![p]),
            },
        );
        assert!(runtime.refresh_required);
        assert!(!runtime.restart_required);
        assert_eq!(
            runtime.refresh.mode,
            crate::client_refresh::RefreshMode::NewSession
        );
        assert!(runtime.message.contains("new Codex session"));
    }
}
