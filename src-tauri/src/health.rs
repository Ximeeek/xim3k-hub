use crate::{
    catalog::{CatalogEntry, Manifest},
    io,
    runtime::{self, RuntimeInfo},
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

pub fn effective_env(
    root: &Path,
    entry: &CatalogEntry,
    manifest: &Manifest,
    user: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, String> {
    let data = root.join("data").join(entry.id);
    fs::create_dir_all(&data).map_err(|e| e.to_string())?;
    let mut env = manifest.launch.env.clone();
    match entry.id {
        "underc0de" => {
            env.insert("UNDERC0DE_DATA_DIR".into(), data.to_string_lossy().into());
        }
        "unknowncheats" => {
            env.insert("UC_DATA_DIR".into(), data.to_string_lossy().into());
        }
        "reddit" => {
            env.insert(
                "REDDIT_LOCAL_ARCHIVE_DB".into(),
                data.join("archive.sqlite").to_string_lossy().into(),
            );
        }
        _ => {}
    }
    env.extend(user.clone());
    if entry.id == "reddit" {
        env.insert("TRANSPORT_TYPE".into(), "stdio".into());
    }
    for key in [
        "UNDERC0DE_DATA_DIR",
        "UC_DATA_DIR",
        "REDDIT_LOCAL_ARCHIVE_DB",
        "NVD_DATA_DIR",
        "GITHUBADVISORIES_DATA_DIR",
        "OSVDEV_DATA_DIR",
    ] {
        if let Some(value) = env.get(key) {
            let path = normalized_absolute(Path::new(value))?;
            let packages = normalized_absolute(&root.join("packages"))?;
            let key_path = path_key(&path);
            let key_packages = path_key(&packages);
            if key_path == key_packages || key_path.starts_with(&(key_packages + "/")) {
                return Err(format!(
                    "{key} must be absolute and outside managed package versions."
                ));
            }
        }
    }
    Ok(env)
}
fn path_key(path: &Path) -> String {
    let value = path
        .to_string_lossy()
        .trim_start_matches("\\\\?\\")
        .replace('\\', "/");
    if cfg!(windows) {
        value.to_ascii_lowercase()
    } else {
        value
    }
}
fn normalized_absolute(path: &Path) -> Result<std::path::PathBuf, String> {
    use std::path::Component;
    if !path.is_absolute() {
        return Err("Persistent data paths must be absolute.".into());
    }
    let mut normalized = std::path::PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err("Persistent data path escapes its filesystem root.".into());
                }
            }
            _ => normalized.push(part.as_os_str()),
        }
    }
    let mut ancestor = normalized.clone();
    let mut tail = Vec::new();
    while !ancestor.exists() {
        let name = ancestor
            .file_name()
            .ok_or("Invalid persistent data path")?
            .to_owned();
        tail.push(name);
        if !ancestor.pop() {
            return Err("Invalid persistent data root".into());
        }
    }
    let mut resolved = std::fs::canonicalize(ancestor)
        .map_err(|e| format!("Cannot resolve persistent data path: {e}"))?;
    for part in tail.into_iter().rev() {
        resolved.push(part);
    }
    Ok(resolved)
}
pub fn launch_command(
    root: &Path,
    entry: &CatalogEntry,
    manifest: &Manifest,
    revision: &Path,
    node: &Path,
    user: &BTreeMap<String, String>,
) -> Result<Command, String> {
    let script = revision.join(&manifest.launch.entrypoint);
    if !script.is_file() {
        return Err("The installed MCP entrypoint is missing. Reinstall this server.".into());
    }
    let mut cmd = io::command(node);
    cmd.arg(script)
        .args(&manifest.launch.args)
        .current_dir(root.join("data").join(entry.id))
        .envs(effective_env(root, entry, manifest, user)?);
    runtime::with_node_path(
        &mut cmd,
        &RuntimeInfo {
            ready: true,
            path: Some(node.to_string_lossy().into()),
            ..Default::default()
        },
    )?;
    Ok(cmd)
}
struct ChildGuard {
    child: Child,
    job: Option<io::ProcessJob>,
}
impl Drop for ChildGuard {
    fn drop(&mut self) {
        drop(self.job.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
fn receive(
    rx: &mpsc::Receiver<Result<String, String>>,
    id: i64,
    deadline: Instant,
) -> Result<Value, String> {
    loop {
        crate::install_jobs::check()?;
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or("MCP handshake timed out. The previous version remains active.")?;
        let line = match rx.recv_timeout(remaining.min(Duration::from_millis(50))) {
            Ok(line) => line?,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => {
                return Err("MCP handshake timed out or the process closed its output.".into())
            }
        };
        if line.len() > 2 * 1024 * 1024 {
            return Err("MCP protocol response exceeds the size limit.".into());
        }
        if line.trim().is_empty() {
            continue;
        }
        let value:Value=serde_json::from_str(&line).map_err(|_|"MCP wrote non-JSON text to stdout. Protocol messages must be newline-delimited JSON.".to_string())?;
        if value.get("id").and_then(Value::as_i64) == Some(id) {
            if value.get("error").is_some() {
                return Err(format!(
                    "MCP rejected the {} health request.",
                    if id == 1 { "initialize" } else { "tools/list" }
                ));
            }
            return value
                .get("result")
                .cloned()
                .ok_or("MCP response is missing its result.".into());
        }
    }
}
/// Keep pipe writes out of the cancellation/deadline polling thread. A peer
/// that stops reading stdin must not trap an install inside Write::write_all.
struct ProtocolWriter(mpsc::Sender<(Value, mpsc::Sender<Result<(), String>>)>);
impl ProtocolWriter {
    fn new(mut writer: impl Write + Send + 'static) -> Self {
        let (tx, rx) = mpsc::channel::<(Value, mpsc::Sender<Result<(), String>>)>();
        thread::spawn(move || {
            for (value, acknowledgement) in rx {
                let result = serde_json::to_writer(&mut writer, &value)
                    .map_err(|_| "The MCP health request could not be written.".to_string())
                    .and_then(|()| {
                        writer
                            .write_all(b"\n")
                            .and_then(|()| writer.flush())
                            .map_err(|_| "The MCP closed its health input.".to_string())
                    });
                let failed = result.is_err();
                let _ = acknowledgement.send(result);
                if failed {
                    break;
                }
            }
        });
        Self(tx)
    }
    fn send(&self, value: Value, deadline: Instant) -> Result<(), String> {
        crate::install_jobs::check()?;
        let (tx, rx) = mpsc::channel();
        self.0
            .send((value, tx))
            .map_err(|_| "The MCP health input is unavailable.")?;
        loop {
            crate::install_jobs::check()?;
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .ok_or("MCP handshake timed out. The previous version remains active.")?;
            match rx.recv_timeout(remaining.min(Duration::from_millis(40))) {
                Ok(result) => return result,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => return Err("The MCP closed its health input.".into()),
            }
        }
    }
}

pub fn probe(
    root: &Path,
    entry: &CatalogEntry,
    manifest: &Manifest,
    revision: &Path,
    node: &Path,
    user: &BTreeMap<String, String>,
) -> Result<usize, String> {
    crate::install_jobs::check()?;
    let mut cmd = launch_command(root, entry, manifest, revision, node, user)?;
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut process = cmd
        .spawn()
        .map_err(|e| format!("MCP could not start: {e}"))?;
    let job = match io::ProcessJob::attach(&process) {
        Ok(job) => job,
        Err(e) => {
            let _ = process.kill();
            let _ = process.wait();
            return Err(e);
        }
    };
    let mut child = ChildGuard {
        child: process,
        job: Some(job),
    };
    let stdin = ProtocolWriter::new(child.child.stdin.take().ok_or("MCP input unavailable")?);
    let stdout = child.child.stdout.take().ok_or("MCP output unavailable")?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout.take(8 * 1024 * 1024));
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    if tx.send(Ok(line)).is_err() {
                        break;
                    }
                }
                Err(e) => {
                    let _ = tx.send(Err(e.to_string()));
                    break;
                }
            }
        }
    });
    let deadline = Instant::now() + Duration::from_secs(45);
    stdin.send(
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"xim3k-hub-health","version":env!("CARGO_PKG_VERSION")}}}),
        deadline,
    )?;
    let initialized = receive(&rx, 1, deadline)?;
    if initialized
        .get("protocolVersion")
        .and_then(Value::as_str)
        .is_none()
        || initialized.get("capabilities").is_none()
    {
        return Err("MCP initialize result does not advertise protocol capabilities.".into());
    }
    stdin.send(
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        deadline,
    )?;
    let mut count = 0usize;
    let mut cursor = None;
    let mut seen = std::collections::BTreeSet::new();
    for page in 0..50 {
        let id = 2 + page;
        let params = cursor
            .as_ref()
            .map(|c| json!({"cursor":c}))
            .unwrap_or_else(|| json!({}));
        stdin.send(
            json!({"jsonrpc":"2.0","id":id,"method":"tools/list","params":params}),
            deadline,
        )?;
        let result = receive(&rx, id, deadline)?;
        let tools = result
            .get("tools")
            .and_then(Value::as_array)
            .ok_or("MCP tools/list did not return an array.")?;
        for tool in tools {
            let name = tool
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or("MCP exposed a tool without a valid name.")?;
            if !seen.insert(name.to_owned()) {
                return Err("MCP tools/list repeats a tool name.".into());
            }
            count += 1;
        }
        if count > 10000 {
            return Err("MCP tool catalog exceeds the size limit.".into());
        }
        cursor = result
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if cursor.is_none() {
            break;
        }
        if page == 49 {
            return Err("MCP tool catalog exceeded the pagination limit.".into());
        }
    }
    if count < manifest.health.minimum_tools {
        return Err(format!(
            "MCP exposed {count} tools; its contract requires at least {}.",
            manifest.health.minimum_tools
        ));
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn vulnerability_data_overrides_stay_outside_immutable_versions() {
        for (id, key) in [
            ("nvd", "NVD_DATA_DIR"),
            ("githubadvisories", "GITHUBADVISORIES_DATA_DIR"),
            ("osvdev", "OSVDEV_DATA_DIR"),
        ] {
            let root = tempfile::tempdir().unwrap();
            let entry = crate::catalog::entry(id).unwrap();
            let manifest = crate::catalog::legacy_manifest(&entry);
            let defaults = effective_env(root.path(), &entry, &manifest, &BTreeMap::new()).unwrap();
            assert!(
                !defaults.contains_key(key),
                "durable cwd is the source default"
            );
            for value in [
                "relative/state".into(),
                root.path()
                    .join("data/../packages")
                    .join(id)
                    .to_string_lossy()
                    .into_owned(),
            ] {
                let user = BTreeMap::from([(key.into(), value)]);
                assert!(effective_env(root.path(), &entry, &manifest, &user).is_err());
            }
            let external = root.path().join("data").join(id).join("custom-state");
            let user = BTreeMap::from([(key.into(), external.to_string_lossy().into_owned())]);
            assert_eq!(
                effective_env(root.path(), &entry, &manifest, &user)
                    .unwrap()
                    .get(key),
                user.get(key)
            );
        }
    }
    #[test]
    fn stalled_health_input_can_be_cancelled_and_has_a_deadline() {
        for cancel in [true, false] {
            let root = tempfile::tempdir().unwrap();
            let jobs = crate::install_jobs::InstallJobs::default();
            let registry = jobs.clone();
            let directory = root.path().to_owned();
            let (tx, rx) = mpsc::channel();
            let worker = thread::spawn(move || {
                let guard = registry.begin("reddit", &directory).unwrap();
                let mut cmd = io::command("node");
                cmd.args(["-e", "process.stdin.pause();setInterval(()=>{},1000)"])
                    .stdin(Stdio::piped());
                let child = cmd.spawn().unwrap();
                let job = io::ProcessJob::attach(&child).unwrap();
                let mut child = ChildGuard {
                    child,
                    job: Some(job),
                };
                let writer = ProtocolWriter::new(child.child.stdin.take().unwrap());
                tx.send(guard.job.operation_id.clone()).unwrap();
                let timeout = if cancel {
                    Duration::from_secs(30)
                } else {
                    Duration::from_millis(200)
                };
                writer.send(
                    json!({"large": "x".repeat(4 * 1024 * 1024)}),
                    Instant::now() + timeout,
                )
            });
            let token = rx.recv_timeout(Duration::from_secs(3)).unwrap();
            let started = Instant::now();
            if cancel {
                thread::sleep(Duration::from_millis(100));
                jobs.cancel("reddit", &token).unwrap();
            }
            let error = worker.join().unwrap().unwrap_err();
            if cancel {
                assert_eq!(error, crate::install_jobs::CANCELLED);
            } else {
                assert!(error.contains("timed out"));
            }
            assert!(started.elapsed() < Duration::from_secs(3));
        }
    }
    #[test]
    fn durable_paths_cannot_traverse_into_versions() {
        let root = tempfile::tempdir().unwrap();
        let entry = crate::catalog::entry("unknowncheats").unwrap();
        let manifest = crate::catalog::legacy_manifest(&entry);
        let unsafe_path = root
            .path()
            .join("data")
            .join("..")
            .join("packages")
            .join("unknowncheats");
        let env = BTreeMap::from([("UC_DATA_DIR".into(), unsafe_path.to_string_lossy().into())]);
        assert!(effective_env(root.path(), &entry, &manifest, &env).is_err());
        #[cfg(windows)]
        {
            let env = BTreeMap::from([(
                "UC_DATA_DIR".into(),
                root.path()
                    .join("PACKAGES/unknowncheats")
                    .to_string_lossy()
                    .into(),
            )]);
            assert!(effective_env(root.path(), &entry, &manifest, &env).is_err());
        }
    }
}
