use crate::io::{self, command};
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInfo {
    pub ready: bool,
    pub node_version: Option<String>,
    pub path: Option<String>,
    /// The executable path of the running hub, shown only in local Settings.
    #[serde(default)]
    pub app_location: Option<String>,
    #[serde(default)]
    pub data_directory: Option<String>,
    /// Safe machine facts; no account names, hostnames, or command lines.
    #[serde(default)]
    pub operating_system: Option<String>,
    #[serde(default)]
    pub architecture: Option<String>,
    #[serde(default)]
    pub cpu_threads: Option<usize>,
    #[serde(default)]
    pub system_drive: Option<String>,
    #[serde(default)]
    pub system_drive_free_bytes: Option<u64>,
    #[serde(skip_serializing)]
    pub npm_cli: Option<String>,
    pub managed: bool,
}
impl RuntimeInfo {
    pub fn node(&self) -> Result<PathBuf, String> {
        self.path
            .as_ref()
            .map(PathBuf::from)
            .ok_or("Node runtime is not available".into())
    }
    pub fn npm(&self) -> Result<PathBuf, String> {
        self.npm_cli
            .as_ref()
            .map(PathBuf::from)
            .ok_or("npm runtime is not available".into())
    }
    pub fn major(&self) -> u32 {
        self.node_version
            .as_deref()
            .and_then(|s| s.trim_start_matches('v').split('.').next())
            .and_then(|s| s.parse().ok())
            .unwrap_or(0)
    }
}
fn inspect(path: &Path, managed: bool) -> Option<RuntimeInfo> {
    let mut cmd = command(path);
    cmd.args([
        "-e",
        "process.stdout.write(JSON.stringify({version:process.version,path:process.execPath}))",
    ]);
    let out = io::run_process(cmd, Duration::from_secs(10)).ok()?;
    let info: serde_json::Value = serde_json::from_str(out.trim()).ok()?;
    let executable = PathBuf::from(info.get("path")?.as_str()?);
    let parent = executable.parent()?;
    let npm = [
        parent.join("node_modules/npm/bin/npm-cli.js"),
        parent.join("../lib/node_modules/npm/bin/npm-cli.js"),
    ]
    .into_iter()
    .find(|p| p.is_file())?;
    let mut runtime = machine_info(managed);
    runtime.ready = true;
    runtime.node_version = Some(info.get("version")?.as_str()?.into());
    runtime.path = Some(executable.to_string_lossy().into());
    runtime.npm_cli = Some(npm.to_string_lossy().into());
    Some(runtime)
}

fn machine_info(managed: bool) -> RuntimeInfo {
    let system_drive = if cfg!(windows) {
        std::env::var_os("SystemDrive")
            .filter(|drive| !drive.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("C:"))
    } else {
        PathBuf::from("/")
    };
    let drive_root = if cfg!(windows) {
        PathBuf::from(format!("{}\\", system_drive.display()))
    } else {
        system_drive.clone()
    };
    RuntimeInfo {
        operating_system: Some(std::env::consts::OS.into()),
        architecture: Some(std::env::consts::ARCH.into()),
        cpu_threads: std::thread::available_parallelism().ok().map(|n| n.get()),
        system_drive: Some(system_drive.to_string_lossy().into()),
        system_drive_free_bytes: fs2::available_space(&drive_root).ok(),
        managed,
        ..Default::default()
    }
}

fn local_details(mut runtime: RuntimeInfo, root: &Path) -> RuntimeInfo {
    runtime.app_location = std::env::current_exe()
        .ok()
        .map(|path| path.to_string_lossy().into());
    runtime.data_directory = Some(root.to_string_lossy().into());
    runtime
}

pub fn discover(root: &Path) -> RuntimeInfo {
    let managed = root.join("runtime/node").join(if cfg!(windows) {
        "node.exe"
    } else {
        "bin/node"
    });
    let runtime = inspect(&managed, true)
        .filter(|r| r.major() >= 22)
        .or_else(|| inspect(Path::new("node"), false).filter(|r| r.major() >= 22))
        .unwrap_or_else(|| machine_info(false));
    local_details(runtime, root)
}
pub fn ensure(
    client: &Client,
    root: &Path,
    minimum: u32,
    progress: impl Fn(&str),
) -> Result<RuntimeInfo, String> {
    let current = discover(root);
    if current.ready && current.major() >= minimum {
        return Ok(current);
    }
    // A newer system runtime can satisfy an upgraded manifest even when an
    // older managed runtime remains available for existing MCP revisions.
    if let Some(system) = inspect(Path::new("node"), false).filter(|r| r.major() >= minimum) {
        return Ok(local_details(system, root));
    }
    if minimum > 24 {
        return Err(format!("This MCP requires Node {minimum}+. Install a compatible Node runtime and reopen the hub. The current MCP version is preserved."));
    }
    progress("Preparing the shared Node.js runtime…");
    let _setup = io::locked_file_wait(
        &root.join("runtime/setup.lock"),
        true,
        Duration::from_secs(600),
    )?;
    // Other MCP installs can finish provisioning while this one is waiting.
    let current = discover(root);
    if current.ready && current.major() >= minimum {
        return Ok(current);
    }
    progress("Downloading a verified Node.js 24 runtime…");
    let checksums = String::from_utf8(io::download(
        client,
        "https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt",
        128 * 1024,
    )?)
    .map_err(|e| e.to_string())?;
    let architecture = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => {
            return Err(format!(
                "Automatic runtime setup does not support {other}. Install Node 22+ with npm."
            ))
        }
    };
    let suffix = match std::env::consts::OS {
        "windows" => format!("-win-{architecture}.zip"),
        "linux" => format!("-linux-{architecture}.tar.gz"),
        "macos" => format!("-darwin-{architecture}.tar.gz"),
        other => {
            return Err(format!(
                "Automatic runtime setup is unavailable on {other}. Install Node 22+ with npm."
            ))
        }
    };
    let (expected, name) = checksums
        .lines()
        .filter_map(|line| {
            let mut p = line.split_whitespace();
            Some((p.next()?, p.next()?))
        })
        .find(|(_, name)| name.starts_with("node-v24.") && name.ends_with(&suffix))
        .ok_or("Node download catalog did not contain a compatible runtime.")?;
    if expected.len() != 64
        || !expected.bytes().all(|b| b.is_ascii_hexdigit())
        || name.contains('/')
        || name.contains('\\')
    {
        return Err("Invalid Node checksum catalog.".into());
    }
    let archive = io::download(
        client,
        &format!("https://nodejs.org/dist/latest-v24.x/{name}"),
        128 * 1024 * 1024,
    )?;
    if io::sha256(&archive) != expected.to_ascii_lowercase() {
        return Err("Node download failed its SHA-256 integrity check.".into());
    }
    let staged = root
        .join("runtime")
        .join(format!(".stage-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&staged).map_err(|e| e.to_string())?;
    let result = (|| {
        if name.ends_with(".zip") {
            io::extract_zip(&archive, &staged, true, 700 * 1024 * 1024)?;
        } else {
            extract_tar(&archive, &staged)?;
        }
        let node = staged.join(if cfg!(windows) {
            "node.exe"
        } else {
            "bin/node"
        });
        let info =
            inspect(&node, true).ok_or("Downloaded Node runtime did not start correctly.")?;
        if info.major() < minimum {
            return Err("Downloaded runtime does not satisfy the MCP requirement.".into());
        }
        let target = root.join("runtime/node");
        if target.exists() {
            return Err("A managed runtime already exists but is unusable. Inspect diagnostics before removing it.".into());
        }
        crate::install_jobs::check()?;
        fs::rename(&staged, &target)
            .map_err(|e| format!("Could not activate Node runtime: {e}"))?;
        let activated = inspect(
            &target.join(if cfg!(windows) {
                "node.exe"
            } else {
                "bin/node"
            }),
            true,
        )
        .ok_or("Activated runtime is unavailable")?;
        Ok(local_details(activated, root))
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staged);
    }
    result
}
fn extract_tar(bytes: &[u8], destination: &Path) -> Result<(), String> {
    let decoder = flate2::read::GzDecoder::new(bytes);
    let mut archive = tar::Archive::new(io::CancellableRead(decoder));
    let mut total = 0u64;
    let mut count = 0usize;
    for item in archive.entries().map_err(|e| e.to_string())? {
        crate::install_jobs::check()?;
        let mut item = item.map_err(|e| e.to_string())?;
        count += 1;
        if count > 50000 {
            return Err("Runtime contains too many files.".into());
        }
        let p = item.path().map_err(|e| e.to_string())?.to_path_buf();
        let relative: PathBuf = p.components().skip(1).collect();
        if relative.as_os_str().is_empty() {
            continue;
        }
        if !relative
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
        {
            return Err("Unsafe runtime archive path".into());
        }
        let target = destination.join(relative);
        let kind = item.header().entry_type();
        if kind.is_symlink() || kind.is_hard_link() {
            continue;
        } // npm is launched through its JavaScript entrypoint; runtime symlinks are unnecessary.
        if kind.is_dir() {
            fs::create_dir_all(target).map_err(|e| e.to_string())?;
            continue;
        }
        if !kind.is_file() {
            return Err("Unsupported runtime archive entry.".into());
        }
        total = total
            .checked_add(item.size())
            .ok_or("Runtime archive overflow")?;
        if total > 700 * 1024 * 1024 {
            return Err("Runtime archive is too large.".into());
        }
        fs::create_dir_all(target.parent().ok_or("Invalid runtime archive")?)
            .map_err(|e| e.to_string())?;
        item.unpack(target).map_err(|e| e.to_string())?;
    }
    Ok(())
}
pub fn package_manager(
    client: &Client,
    root: &Path,
    runtime: &RuntimeInfo,
    version: &str,
) -> Result<PathBuf, String> {
    let _ = client;
    if version.split('.').count() != 3
        || !version
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return Err("pnpm version must be an exact major.minor.patch version.".into());
    }
    let directory = root.join("runtime").join(format!("pnpm-{version}"));
    let _setup = io::locked_file_wait(
        &root.join("runtime").join(format!("pnpm-{version}.lock")),
        true,
        Duration::from_secs(300),
    )?;
    if let Some(entry) = pnpm_entry(&directory, version) {
        return Ok(entry);
    }
    let staging = root
        .join("runtime")
        .join(format!(".pnpm-stage-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let result = (|| {
        let mut cmd = command(runtime.node()?);
        cmd.arg(runtime.npm()?)
            .args([
                "install",
                "--no-audit",
                "--no-fund",
                "--ignore-scripts",
                "--save-exact",
                "--package-lock=false",
                "--prefix",
            ])
            .arg(&staging)
            .arg(format!("pnpm@{version}"));
        with_node_path(&mut cmd, runtime)?;
        crate::install_jobs::configure_cache(&mut cmd)?;
        io::run_process(cmd, Duration::from_secs(240))?;
        crate::install_jobs::check()?;
        pnpm_entry(&staging, version)
            .ok_or("The pinned pnpm package did not provide a supported JavaScript entrypoint.")?;
        if directory.exists() {
            // Never merge a half-provisioned manager into a verified one. Keep
            // an unexpected old directory explicit rather than deleting it.
            return Err("The pinned package-manager directory already exists but could not be verified. It was kept unchanged.".into());
        }
        fs::rename(&staging, &directory)
            .map_err(|_| "The verified package manager could not be activated.")?;
        pnpm_entry(&directory, version)
            .ok_or("The pinned package manager entrypoint is unavailable.".into())
    })();
    if staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}
fn pnpm_entry(directory: &Path, version: &str) -> Option<PathBuf> {
    let package = directory.join("node_modules/pnpm");
    let metadata: serde_json::Value =
        serde_json::from_slice(&fs::read(package.join("package.json")).ok()?).ok()?;
    if metadata.get("name")?.as_str()? != "pnpm" || metadata.get("version")?.as_str()? != version {
        return None;
    }
    ["bin/pnpm.mjs", "bin/pnpm.cjs"]
        .into_iter()
        .map(|relative| package.join(relative))
        .find(|path| path.is_file())
}
pub fn with_node_path(
    cmd: &mut std::process::Command,
    runtime: &RuntimeInfo,
) -> Result<(), String> {
    let node = runtime.node()?;
    let parent = node.parent().ok_or("Invalid Node runtime path")?;
    let mut paths = vec![parent.to_path_buf()];
    paths.extend(std::env::split_paths(
        &std::env::var_os("PATH").unwrap_or_default(),
    ));
    cmd.env(
        "PATH",
        std::env::join_paths(paths).map_err(|e| e.to_string())?,
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recognizes_pinned_pnpm_mjs_and_cjs_layouts() {
        for entry in ["pnpm.cjs", "pnpm.mjs"] {
            let directory = tempfile::tempdir().unwrap();
            let package = directory.path().join("node_modules/pnpm");
            fs::create_dir_all(package.join("bin")).unwrap();
            fs::write(
                package.join("package.json"),
                r#"{"name":"pnpm","version":"12.15.0"}"#,
            )
            .unwrap();
            fs::write(package.join("bin").join(entry), b"").unwrap();
            assert!(pnpm_entry(directory.path(), "12.15.0").is_some());
            assert!(pnpm_entry(directory.path(), "12.15.1").is_none());
        }
    }
}
