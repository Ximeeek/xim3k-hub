//! Explicit, one-shot local runs. No agent, provider token or shared terminal is involved.
use super::{lock, Agent, Role};
use crate::io::{command, ProcessJob};
use std::{
    io::Read,
    path::Path,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::ipc::Channel;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

fn matches_block(text: &str, lang: &str, script: &str) -> bool {
    let mut lines = text.lines();
    while let Some(line) = lines.next() {
        let start = line.trim_start();
        let marker = if start.starts_with("```") {
            '`'
        } else if start.starts_with("~~~") {
            '~'
        } else {
            continue;
        };
        let count = start.chars().take_while(|c| *c == marker).count();
        let wanted = start[count..].trim().eq_ignore_ascii_case(lang);
        let mut code = Vec::new();
        for next in lines.by_ref() {
            if next.trim().len() >= count && next.trim().chars().all(|c| c == marker) {
                if wanted && code.join("\n") == script {
                    return true;
                }
                break;
            }
            code.push(next);
        }
    }
    false
}

#[tauri::command]
pub fn cancel_shell(agent: tauri::State<'_, Agent>, session_id: String, id: String) {
    if let Some(flag) = lock(&agent.0.commands).get(&(session_id, id)) {
        flag.store(true, Ordering::Release);
    }
}

#[tauri::command]
pub async fn run_shell(
    window: tauri::WebviewWindow,
    agent: tauri::State<'_, Agent>,
    session_id: String,
    id: String,
    lang: String,
    script: String,
    output: Channel<String>,
) -> Result<String, String> {
    let agent = agent.inner().clone();
    super::run(move || {
        let script = script.replace("\r\n", "\n");
        let script = script.strip_suffix('\n').unwrap_or(&script);
        let shell = match lang.as_str() {
            "cmd" => "cmd.exe",
            "powershell" | "ps1" => "WindowsPowerShell\\v1.0\\powershell.exe",
            _ => return Err("Unsupported interpreter.".into()),
        };
        if script.trim().is_empty() || script.len() > 4000 || script.chars().any(|c|
            (c.is_control() && !matches!(c,'\n'|'\t')) || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')) {
            return Err("Use a nonempty script under 4000 bytes without hidden control characters.".into());
        }
        let project = agent.with(|s| {
            let session = s.session(&session_id)?;
            let project = session.project_id.clone();
            if !s.transcript(&session_id).iter().any(|m| m.role == Role::Assistant && !m.error
                && matches_block(&m.text, &lang, script)) {
                return Err("Only complete assistant shell blocks in this chat can be run.".to_string());
            }
            Ok(project)
        })?;
        let cwd = agent.project_path(&project)?;
        if !cwd.is_dir() { return Err("The project directory is unavailable.".into()); }
        let root = std::env::var_os("SystemRoot").ok_or("Windows directory unavailable.")?;
        let exe = Path::new(&root).join("System32").join(shell);
        let key = (session_id, id);
        let cancel = Arc::new(AtomicBool::new(false));
        // Check the grant and register the job under the same locks as agent_access.
        agent.with(|s| {
            let session = s.session(&key.0)?;
            if s.effective_policy(&key.0,&session.provider_instance_id) != super::requests::Policy::Full {
                return Err("Running local scripts requires Full access in this chat.".to_string());
            }
            let mut jobs = lock(&agent.0.commands);
            if jobs.keys().any(|(sid,_)| sid == &key.0) {
                return Err("Finish or cancel the current command in this chat first.".into());
            }
            jobs.insert(key.clone(), cancel.clone());
            Ok(())
        })?;
        let approved = window.dialog().message(format!(
            "Run with your Windows account? This can change files and access private data.\n\nInterpreter: {}\nDirectory: {}\n\n{}",exe.display(),cwd.display(),script))
            .parent(&window).title("Confirm local command").kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::YesNo).blocking_show();
        let result = if approved && !cancel.load(Ordering::Acquire) {
            execute(&exe, &cwd, script, &cancel, move |s| output.send(s).is_ok())
        } else { Ok("Cancelled before execution".into()) };
        lock(&agent.0.commands).remove(&key);
        result
    }).await
}

fn execute(
    exe: &Path,
    cwd: &Path,
    script: &str,
    cancel: &AtomicBool,
    emit: impl Fn(String) -> bool,
) -> Result<String, String> {
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let mut cmd = command(exe);
    cmd.env_clear()
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for name in [
        "SystemRoot",
        "WINDIR",
        "COMSPEC",
        "PATH",
        "PATHEXT",
        "USERPROFILE",
        "ProgramFiles",
        "ProgramFiles(x86)",
    ] {
        if let Some(value) = std::env::var_os(name) {
            cmd.env(name, value);
        }
    }
    cmd.env("TEMP", temp.path()).env("TMP", temp.path());
    if exe.ends_with("cmd.exe") {
        let file = temp.path().join("command.cmd");
        std::fs::write(
            &file,
            format!(
                "@echo off\r\n@chcp 65001 >nul\r\n{}\r\n",
                script.replace('\n', "\r\n")
            ),
        )
        .map_err(|e| e.to_string())?;
        cmd.env("HUB_SCRIPT", file)
            .args(["/d", "/v:off", "/s", "/c"]);
        #[cfg(windows)]
        std::os::windows::process::CommandExt::raw_arg(&mut cmd, r#"""%HUB_SCRIPT%"""#);
    } else {
        cmd.args([
            "-NoLogo",
            "-NonInteractive",
            "-NoProfile",
            "-Command",
            script,
        ]);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Cannot start interpreter: {e}"))?;
    let job = ProcessJob::attach(&child).inspect_err(|_| {
        let _ = child.kill();
        let _ = child.wait();
    })?;
    let (tx, rx) = std::sync::mpsc::sync_channel(32);
    let streams: [Box<dyn Read + Send>; 2] = [
        Box::new(child.stdout.take().unwrap()),
        Box::new(child.stderr.take().unwrap()),
    ];
    for mut stream in streams {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let mut buf = [0; 4096];
            while let Ok(n) = stream.read(&mut buf) {
                if n == 0
                    || tx
                        .send(String::from_utf8_lossy(&buf[..n]).into_owned())
                        .is_err()
                {
                    break;
                }
            }
        });
    }
    drop(tx);
    let mut total = 0;
    let mut drain = |s: String| {
        if total < 262144 {
            total += s.len();
            if !emit(s) {
                cancel.store(true, Ordering::Release);
            }
            if total >= 262144 {
                emit("\n[Output truncated at 256 KiB]".into());
            }
        }
    };
    loop {
        if cancel.load(Ordering::Acquire) {
            drop(job);
            let _ = child.kill();
            let _ = child.wait();
            return Ok("Cancelled".into());
        }
        if let Ok(s) = rx.recv_timeout(Duration::from_millis(25)) {
            drain(s);
        }
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            drop(job);
            for s in rx {
                drain(s);
            }
            return Ok(format!("Exit status: {}", status.code().unwrap_or(-1)));
        }
    }
}

#[test]
fn only_complete_matching_fences() {
    let text = "Example\n```cmd\necho a\necho b\n```";
    assert!(matches_block(text, "cmd", "echo a\necho b"));
    assert!(!matches_block(text, "cmd", "echo a"));
    assert!(!matches_block(text, "powershell", "echo a\necho b"));
    assert!(!matches_block("```cmd\necho a", "cmd", "echo a"));
}

#[cfg(all(test, windows))]
#[test]
fn multiline_and_cancel_in_directory_with_spaces() {
    let dir = tempfile::Builder::new()
        .prefix("shell test ")
        .tempdir()
        .unwrap();
    let system = Path::new(&std::env::var("SystemRoot").unwrap()).join("System32");
    for (exe, script) in [
        ("cmd.exe", "echo first\necho %CD%\nexit /b 7"),
        (
            r"WindowsPowerShell\v1.0\powershell.exe",
            "Write-Output 'first'\n(Get-Location).Path\nexit 7",
        ),
    ] {
        let cancel = AtomicBool::new(false);
        let text = std::cell::RefCell::new(String::new());
        let status = execute(&system.join(exe), dir.path(), script, &cancel, |s| {
            text.borrow_mut().push_str(&s);
            true
        })
        .unwrap();
        let text = text.into_inner();
        assert!(
            text.contains("first") && text.contains("shell test "),
            "{text}"
        );
        assert_eq!(status, "Exit status: 7");
    }
    let cancel = AtomicBool::new(false);
    assert_eq!(
        execute(
            &system.join(r"WindowsPowerShell\v1.0\powershell.exe"),
            dir.path(),
            "Write-Output 'ready'\nStart-Sleep -Seconds 10",
            &cancel,
            |_| {
                cancel.store(true, Ordering::Release);
                true
            }
        )
        .unwrap(),
        "Cancelled"
    );
}
