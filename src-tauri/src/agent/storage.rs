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

#[tauri::command]
pub async fn agent_display_name(
    agent: tauri::State<'_, super::Agent>,
    name: Option<String>,
) -> Result<Option<String>, String> {
    let path = agent.with(|s| s.dir().join("display-name.bin"));
    super::run(move || {
        if let Some(value) = name {
            let value = value.trim();
            if value.chars().count() > 64 || value.chars().any(char::is_control) {
                return Err("Invalid name".into());
            }
            write(&path, value.as_bytes())?;
            return Ok(Some(value.to_owned()));
        }
        if !path.try_exists().map_err(|e| e.to_string())? {
            return Ok(None);
        }
        String::from_utf8(read(&path)?)
            .map(Some)
            .map_err(|e| e.to_string())
    })
    .await
}

fn artifact_path(root: &Path, reference: &str) -> Result<std::path::PathBuf, String> {
    use std::path::Component;
    let denied = "File unavailable or outside this project.";
    let decoded = percent_encoding::percent_decode_str(reference)
        .decode_utf8()
        .map_err(|_| denied)?;
    let input = if decoded.to_lowercase().starts_with("file:") {
        let u = url::Url::parse(reference).map_err(|_| denied)?;
        if u.host().is_some() {
            return Err(denied.into());
        }
        u.to_file_path().map_err(|_| denied)?
    } else {
        std::path::PathBuf::from(decoded.as_ref())
    };
    let root = std::fs::canonicalize(root).map_err(|_| denied)?;
    let relative = if input.is_absolute() {
        input
            .strip_prefix(super::plain(root.clone()))
            .map_err(|_| denied)?
    } else {
        input.as_path()
    };
    let mut path = root.clone();
    for component in relative.components() {
        if component == Component::CurDir {
            continue;
        }
        let Component::Normal(name) = component else {
            return Err(denied.into());
        };
        if name.to_string_lossy().contains(':') || name.to_string_lossy().starts_with('.') {
            return Err(denied.into());
        }
        path.push(name);
        let info = path.symlink_metadata().map_err(|_| denied)?;
        if info.is_symlink() {
            return Err(denied.into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if info.file_attributes() & 0x400 != 0 {
                return Err(denied.into());
            }
        }
    }
    let path = path.canonicalize().map_err(|_| denied)?;
    if !path.starts_with(root) || !path.is_file() {
        return Err(denied.into());
    }
    Ok(path)
}

#[tauri::command]
pub async fn agent_artifact(
    agent: tauri::State<'_, super::Agent>,
    app: tauri::AppHandle,
    session: String,
    reference: String,
    save: bool,
) -> Result<serde_json::Value, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::io::Read;
    use tauri_plugin_dialog::DialogExt;
    let (project, private) = agent.with(|s| -> Result<_, String> {
        let project = s.session(&session)?.project_id.clone();
        if reference.is_empty()
            || reference.len() > 2048
            || !s.transcript(&session).iter().any(|m| {
                matches!(m.role, super::Role::Assistant)
                    && m.text.contains(&format!("]({reference})"))
            })
        {
            return Err("No matching file link in this chat.".into());
        }
        Ok((project, s.root.clone()))
    })?;
    let root = agent.project_path(&project)?;
    super::run(move || {
        let path = artifact_path(&root, &reference)?;
        if path.starts_with(private.canonicalize().map_err(|_| "Storage unavailable")?) {
            return Err("Private storage".into());
        }
        let name = path.file_name().unwrap().to_string_lossy();
        let mime = match path
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "html" | "htm" => "text/html",
            "txt" => "text/plain",
            "pdf" | "zip" | "docx" | "pptx" | "xlsx" | "csv" => "",
            _ => return Err("Unsupported project file.".into()),
        };
        let file = fs::File::open(&path).map_err(|_| "File no longer available")?;
        #[cfg(windows)]
        {
            use std::os::windows::{ffi::OsStrExt, io::AsRawHandle};
            use windows_sys::Win32::Storage::FileSystem::{
                GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION,
            };
            // Recheck the opened handle before reading, even if a directory
            // was replaced after the path walk. Reject hard-link aliases.
            let handle = file.as_raw_handle() as _;
            let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
            let mut target = vec![0u16; 32768];
            let count = unsafe {
                GetFinalPathNameByHandleW(handle, target.as_mut_ptr(), target.len() as u32, 0)
            } as usize;
            if count == 0
                || count >= target.len()
                || !path
                    .as_os_str()
                    .encode_wide()
                    .eq(target[..count].iter().copied())
                || unsafe { GetFileInformationByHandle(handle, &mut info) } == 0
                || info.nNumberOfLinks != 1
            {
                return Err("Cannot verify project file identity.".into());
            }
        }
        let size = file.metadata().map_err(|_| "Cannot read file")?.len();
        let mut preview = None;
        let mut excerpt = None;
        if save {
            let target = app
                .dialog()
                .file()
                .set_file_name(name.as_ref())
                .blocking_save_file()
                .and_then(|p| p.into_path().ok())
                .ok_or("Cancelled")?;
            let mut out =
                tempfile::NamedTempFile::new_in(target.parent().ok_or("Missing directory")?)
                    .map_err(|_| "Cannot create file")?;
            std::io::copy(&mut file.take(size), &mut out).map_err(|_| "Cannot copy file")?;
            out.persist_noclobber(target)
                .map_err(|_| "Choose a new file name")?;
        } else if mime.starts_with("text/") {
            let mut bytes = Vec::new();
            file.take(128 * 1024)
                .read_to_end(&mut bytes)
                .map_err(|_| "Cannot read document")?;
            let text = String::from_utf8_lossy(&bytes);
            excerpt = Some(if mime == "text/html" {
                let dom = scraper::Html::parse_document(&text);
                let selector = scraper::Selector::parse("h1,h2,h3,p,figcaption,li").unwrap();
                dom.select(&selector)
                    .map(|el| el.text().collect::<String>())
                    .collect::<Vec<_>>()
                    .join("\n\n")
            } else {
                text.into_owned()
            });
        } else if !mime.is_empty() && size <= 12 * 1024 * 1024 {
            let mut bytes = Vec::new();
            file.take(size)
                .read_to_end(&mut bytes)
                .map_err(|_| "Cannot read image")?;
            preview = Some(format!("data:{mime};base64,{}", STANDARD.encode(bytes)));
        }
        Ok(serde_json::json!({"name":name,"size":size,"preview":preview,"excerpt":excerpt}))
    })
    .await
}

#[test]
fn scoped_artifacts() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("project");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("test.zip"), b"zip").unwrap();
    fs::write(dir.path().join("private.png"), b"secret").unwrap();
    assert!(artifact_path(&root, "./test.zip").is_ok());
    for bad in [
        "../private.png",
        "%2e%2e/private.png",
        "missing.png",
        "sandbox:/mnt/data/x.png",
    ] {
        assert!(artifact_path(&root, bad).is_err())
    }
}
