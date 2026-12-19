//! Protect hub-owned state with the same per-user Windows DPAPI boundary as API keys.
use crate::io;
use serde::Serialize;
use std::{fs, path::Path};

#[cfg(windows)]
const HEADER: &[u8] = b"xim3k-dpapi-v1\0";

pub(super) fn write(path: &Path, plain: &[u8]) -> Result<(), String> {
    #[cfg(windows)]
    {
        let encrypted = crate::secrets::protect(plain, true)?;
        io::atomic_write(path, &[HEADER, encrypted.as_slice()].concat())
    }
    #[cfg(not(windows))]
    io::atomic_write(path, plain)
}

pub(crate) fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    write(path, &serde_json::to_vec(value).map_err(|e| e.to_string())?)
}

pub(super) fn read(path: &Path) -> Result<Vec<u8>, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    if let Some(cipher) = bytes.strip_prefix(HEADER) {
        return crate::secrets::protect(cipher, false);
    }
    Ok(bytes)
}

#[cfg(windows)]
fn migrate_file(path: &Path) -> Result<(), String> {
    use std::io::Read;
    let mut prefix = [0; HEADER.len()];
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
    if file.read(&mut prefix).map_err(|e| e.to_string())? == HEADER.len() && prefix == HEADER {
        return Ok(());
    }
    drop(file);
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    write(path, &bytes)
}

#[cfg(windows)]
pub(super) fn migrate(dir: &Path) -> Result<(), String> {
    for name in ["state.json", "usage.json"] {
        let path = dir.join(name);
        if path.is_file() {
            migrate_file(&path)?;
        }
    }
    for entry in fs::read_dir(dir.join("sessions"))
        .into_iter()
        .flatten()
        .flatten()
    {
        let path = entry.path();
        if entry.file_type().is_ok_and(|t| t.is_file())
            && path.extension().is_some_and(|ext| ext == "json")
        {
            migrate_file(&path)?;
        }
    }
    for folder in fs::read_dir(dir.join("attachments"))
        .into_iter()
        .flatten()
        .flatten()
    {
        if !folder.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        for file in fs::read_dir(folder.path())
            .map_err(|e| e.to_string())?
            .flatten()
        {
            let kind = file.file_type().map_err(|e| e.to_string())?;
            if kind.is_file() {
                migrate_file(&file.path())?;
            }
            if kind.is_dir() && file.file_name().to_string_lossy().starts_with("active-") {
                fs::remove_dir_all(file.path()).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn agent_drafts(
    agent: tauri::State<'_, super::Agent>,
) -> Result<std::collections::HashMap<String, String>, String> {
    let path = agent.with(|s| s.dir().join("drafts.bin"));
    super::run(move || {
        if !path.try_exists().map_err(|e| e.to_string())? {
            return Ok(Default::default());
        }
        serde_json::from_slice(&read(&path)?).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn agent_save_drafts(
    agent: tauri::State<'_, super::Agent>,
    drafts: std::collections::HashMap<String, String>,
) -> Result<(), String> {
    let path = agent.with(|s| s.dir().join("drafts.bin"));
    super::run(move || write_json(&path, &drafts)).await
}
