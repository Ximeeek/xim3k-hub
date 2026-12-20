//! One bounded, signed application package survives WebView and process exits.
//! Metadata is untrusted: runtime target/key/path and signed version are checked
//! again on restoration and immediately before installation.
use crate::io;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, Manager as _, Webview};
use tauri_plugin_updater::{Update, Updater, UpdaterExt};

const MAX_PACKAGE: u64 = 128 * 1024 * 1024;
const MAX_RECEIPT: u64 = 256 * 1024;
const STORAGE_ERROR: &str =
    "The application update cache could not be accessed. Check available disk space and try again.";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    rid: u32,
    version: String,
    cached: bool,
}

#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum DownloadEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        content_length: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Progress {
        chunk_length: usize,
    },
    Finished,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    schema: u32,
    platform: String,
    size: u64,
    sha256: String,
    manifest: Value,
}

fn platform() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

/// Only this directory's fixed files and atomic-write remnants are owned here.
struct Cache {
    directory: PathBuf,
    _lock: File,
}
impl Cache {
    fn open(root: &Path) -> Result<Self, String> {
        let directory = root.join("app-update-cache");
        crate::clients::validate_path(&directory)?;
        fs::create_dir_all(&directory).map_err(|_| STORAGE_ERROR)?;
        crate::clients::validate_path(&directory.join("cache.lock"))?;
        let lock = io::locked_file(&directory.join("cache.lock"), true).map_err(|_| {
            "Another hub window is handling an application update. Try again shortly."
        })?;
        let cache = Self {
            directory,
            _lock: lock,
        };
        // Power loss can leave an atomic-write remnant. Never scan/delete temp
        // installers belonging to another app or an installer still running.
        for entry in fs::read_dir(&cache.directory).map_err(|_| STORAGE_ERROR)? {
            let entry = entry.map_err(|_| STORAGE_ERROR)?;
            let name = entry.file_name();
            if name
                .to_str()
                .and_then(|s| s.strip_prefix(".write-"))
                .is_some_and(|s| uuid::Uuid::parse_str(s).is_ok())
            {
                cache.remove_file(&entry.path())?;
            }
        }
        Ok(cache)
    }
    fn remove_file(&self, path: &Path) -> Result<(), String> {
        crate::clients::validate_path(path)?;
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(STORAGE_ERROR.into()),
        }
    }
    fn clear(&self) -> Result<(), String> {
        self.remove_file(&self.directory.join("receipt.json"))?;
        self.remove_file(&self.directory.join("package.bin"))
    }
    fn read(&self, name: &str, limit: u64) -> Result<Option<Vec<u8>>, String> {
        let path = self.directory.join(name);
        crate::clients::validate_path(&path)?;
        let file = match File::open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(STORAGE_ERROR.into()),
        };
        let metadata = file.metadata().map_err(|_| STORAGE_ERROR)?;
        if !metadata.is_file() || metadata.len() > limit {
            return Ok(None);
        }
        let mut bytes = Vec::new();
        file.take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| STORAGE_ERROR)?;
        Ok((bytes.len() as u64 <= limit).then_some(bytes))
    }
    fn load(&self, updater: &Updater) -> Result<Option<(Update, Vec<u8>)>, String> {
        let loaded = (|| -> Result<Option<(Update, Vec<u8>)>, String> {
            let Some(bytes) = self.read("receipt.json", MAX_RECEIPT)? else {
                return Ok(None);
            };
            let receipt: Receipt = match serde_json::from_slice(&bytes) {
                Ok(receipt) => receipt,
                Err(_) => return Ok(None),
            };
            if receipt.schema != 1
                || receipt.platform != platform()
                || receipt.size == 0
                || receipt.size > MAX_PACKAGE
            {
                return Ok(None);
            }
            let update = match updater.restore_update(receipt.manifest) {
                Ok(Some(update)) => update,
                _ => return Ok(None),
            };
            let Some(bytes) = self.read("package.bin", MAX_PACKAGE)? else {
                return Ok(None);
            };
            if bytes.len() as u64 != receipt.size
                || io::sha256(&bytes) != receipt.sha256
                || update.verify(&bytes).is_err()
            {
                return Ok(None);
            }
            Ok(Some((update, bytes)))
        })()?;
        if loaded.is_none() {
            self.clear()?;
        }
        Ok(loaded)
    }
    fn save(&self, update: &Update, bytes: &[u8]) -> Result<(), String> {
        if bytes.is_empty() || bytes.len() as u64 > MAX_PACKAGE || update.verify(bytes).is_err() {
            return Err("The application update did not pass signature verification. Nothing was installed.".into());
        }
        let receipt = Receipt {
            schema: 1,
            platform: platform(),
            size: bytes.len() as u64,
            sha256: io::sha256(bytes),
            manifest: update.raw_json.clone(),
        };
        let metadata = serde_json::to_vec(&receipt).map_err(|_| STORAGE_ERROR)?;
        if metadata.len() as u64 > MAX_RECEIPT {
            return Err(STORAGE_ERROR.into());
        }
        for name in ["package.bin", "receipt.json"] {
            crate::clients::validate_path(&self.directory.join(name))?;
        }
        // The receipt is committed last. A crash in between cannot make a
        // partially written or mismatched payload appear ready.
        io::atomic_write(&self.directory.join("package.bin"), bytes).map_err(|_| STORAGE_ERROR)?;
        io::atomic_write(&self.directory.join("receipt.json"), &metadata)
            .map_err(|_| STORAGE_ERROR.to_string())
    }
}

fn metadata(webview: &Webview, update: Update, cached: bool) -> Metadata {
    let version = update.version.clone();
    Metadata {
        rid: webview.resources_table().add(update),
        version,
        cached,
    }
}

pub fn restore(webview: Webview, root: PathBuf) -> Result<Option<Metadata>, String> {
    let _operation = crate::app_updates::operation()?;
    let updater = webview
        .updater()
        .map_err(|_| "The application updater is unavailable.")?;
    Ok(Cache::open(&root)?
        .load(&updater)?
        .map(|(update, _)| metadata(&webview, update, true)))
}

#[derive(Default)]
struct ManifestCache {
    resource: Option<reqwest::Url>,
    etag: Option<reqwest::header::HeaderValue>,
    manifest: Option<Value>,
}

static MANIFEST: std::sync::Mutex<ManifestCache> = std::sync::Mutex::new(ManifestCache {
    resource: None,
    etag: None,
    manifest: None,
});

fn fetch_manifest(endpoint: &str, cache: &mut ManifestCache) -> Result<Value, String> {
    use reqwest::{header, StatusCode};
    const UNAVAILABLE: &str =
        "The application update could not be checked. Try again when you are online.";
    static CLIENT: std::sync::OnceLock<reqwest::blocking::Client> = std::sync::OnceLock::new();
    if CLIENT.get().is_none() {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(12))
            .user_agent(concat!("xim3k-hub/", env!("CARGO_PKG_VERSION")))
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 5 || !download_host(attempt.url()) {
                    attempt.error("Unexpected application update redirect")
                } else {
                    attempt.follow()
                }
            }))
            .build()
            .map_err(|_| UNAVAILABLE)?;
        let _ = CLIENT.set(client);
    }
    let mut request = CLIENT
        .get()
        .ok_or(UNAVAILABLE)?
        .get(endpoint)
        .header(header::ACCEPT, "application/json")
        .header(header::CACHE_CONTROL, "no-cache");
    if let Some(etag) = &cache.etag {
        request = request.header(header::IF_NONE_MATCH, etag);
    }
    let response = request.send().map_err(|_| UNAVAILABLE)?;
    match response.status() {
        StatusCode::NOT_MODIFIED
            if cache.resource.as_ref().is_some_and(|url| {
                // The release asset is served with a new expiring query string on each redirect.
                url.origin() == response.url().origin() && url.path() == response.url().path()
            }) =>
        {
            return cache.manifest.clone().ok_or_else(|| UNAVAILABLE.to_owned())
        }
        StatusCode::TOO_MANY_REQUESTS | StatusCode::FORBIDDEN => {
            let retry = io::retry_after(response.headers())
                .map(|delay| delay.as_secs().saturating_add(1))
                .or_else(|| {
                    let reset = response
                        .headers()
                        .get("x-ratelimit-reset")?
                        .to_str()
                        .ok()?
                        .parse::<u64>()
                        .ok()?;
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .ok()?
                        .as_secs();
                    Some(reset.saturating_sub(now))
                })
                .unwrap_or(300);
            return Err(format!("APP_UPDATE_RATE_LIMIT:{retry}"));
        }
        StatusCode::OK => {}
        _ => return Err(UNAVAILABLE.into()),
    }
    let mut resource = response.url().clone();
    resource.set_query(None);
    let etag = response.headers().get(header::ETAG).cloned();
    let mut body = Vec::new();
    response
        .take(MAX_RECEIPT + 1)
        .read_to_end(&mut body)
        .map_err(|_| UNAVAILABLE)?;
    if body.len() as u64 > MAX_RECEIPT {
        return Err("The application update manifest is too large.".into());
    }
    let manifest: Value =
        serde_json::from_slice(&body).map_err(|_| "The application update manifest is invalid.")?;
    *cache = ManifestCache {
        resource: Some(resource),
        etag,
        manifest: Some(manifest.clone()),
    };
    Ok(manifest)
}

pub fn check(webview: Webview, root: PathBuf) -> Result<Option<Metadata>, String> {
    let _operation = crate::app_updates::operation()?;
    let updater = webview
        .updater()
        .map_err(|_| "The application updater is unavailable.")?;
    if let Some((update, _)) = Cache::open(&root)?.load(&updater)? {
        return Ok(Some(metadata(&webview, update, true)));
    }
    let configuration = webview.config().plugins.0.get("updater");
    let endpoint = configuration
        .and_then(|config| config["endpoints"][0].as_str())
        .filter(|url| reqwest::Url::parse(url).is_ok_and(|url| download_host(&url)))
        .ok_or("The application update source is unavailable.")?;
    let mut cache = MANIFEST
        .lock()
        .map_err(|_| "The update cache is unavailable.")?;
    let manifest = fetch_manifest(endpoint, &mut cache)?;
    // Use the signed-version-aware restoration path for discovery and all later checks.
    let update = updater
        .restore_update(manifest)
        .map_err(|_| "The published application update is not supported.")?;
    Ok(update.map(|update| metadata(&webview, update, false)))
}

async fn receive(update: &Update, events: &Channel<DownloadEvent>) -> Result<Vec<u8>, String> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(120))
        .user_agent(concat!("xim3k-hub/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 || !download_host(attempt.url()) {
                attempt.error("Unexpected application update redirect")
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|_| "The update download could not be started.")?;
    if !download_host(&update.download_url) {
        return Err("The update download source is not supported.".into());
    }
    let mut response = client
        .get(update.download_url.clone())
        .header("Accept", "application/octet-stream")
        .send()
        .await
        .map_err(|_| "The application update download was interrupted.")?
        .error_for_status()
        .map_err(|_| "The update download source is unavailable. Try again shortly.")?;
    let total = response.content_length();
    if total.is_some_and(|total| total > MAX_PACKAGE) {
        return Err("The update exceeds its download size limit.".into());
    }
    let _ = events.send(DownloadEvent::Started {
        content_length: total,
    });
    let mut bytes = Vec::new();
    let mut pending = 0;
    let mut last = Instant::now();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "The application update download was interrupted.")?
    {
        if (bytes.len() as u64).saturating_add(chunk.len() as u64) > MAX_PACKAGE {
            return Err("The update exceeds its download size limit.".into());
        }
        pending += chunk.len();
        bytes.extend_from_slice(&chunk);
        if last.elapsed() >= Duration::from_millis(100) {
            let _ = events.send(DownloadEvent::Progress {
                chunk_length: pending,
            });
            pending = 0;
            last = Instant::now();
        }
    }
    if pending > 0 {
        let _ = events.send(DownloadEvent::Progress {
            chunk_length: pending,
        });
    }
    let _ = events.send(DownloadEvent::Finished);
    Ok(bytes)
}

fn download_host(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        && matches!(
            url.host_str(),
            Some(
                "github.com"
                    | "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
            )
        )
}

pub fn download(
    webview: Webview,
    root: PathBuf,
    rid: u32,
    events: Channel<DownloadEvent>,
) -> Result<(), String> {
    let _operation = crate::app_updates::operation()?;
    let update = webview
        .resources_table()
        .get::<Update>(rid)
        .map_err(|_| "Check application updates again before downloading.")?;
    let updater = webview
        .updater()
        .map_err(|_| "The application updater is unavailable.")?;
    let cache = Cache::open(&root)?;
    if cache
        .load(&updater)?
        .is_some_and(|(cached, _)| same(&cached, &update))
    {
        return Ok(());
    }
    let bytes = tauri::async_runtime::block_on(receive(&update, &events))?;
    cache.save(&update, &bytes)
}

fn same(a: &Update, b: &Update) -> bool {
    a.version == b.version
        && a.signature == b.signature
        && a.target == b.target
        && a.download_url == b.download_url
}

pub fn install(webview: Webview, root: PathBuf, rid: u32) -> Result<(), String> {
    crate::app_updates::require_prepared()?;
    let expected = webview
        .resources_table()
        .get::<Update>(rid)
        .map_err(|_| "Check application updates again before installing.")?;
    let updater = webview
        .updater()
        .map_err(|_| "The application updater is unavailable.")?;
    let cache = Cache::open(&root)?;
    let (update, bytes) = cache
        .load(&updater)?
        .filter(|(cached, _)| same(cached, &expected))
        .ok_or("APP_UPDATE_CACHE_INVALID")?;
    update
        .restart_after_install(true)
        .install(bytes)
        .map_err(|_| "The verified application installer could not start. Try again.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::json;
    use tauri_plugin_updater::UpdaterBuilder;

    // Public, disposable upstream Tauri test vector. No private key is present.
    const KEY: &str = "untrusted comment: minisign public key: A49EF4746FA6E6D7\nRWTX5qZvdPSepDGWg2bz8n6ArQnBMwgQK1geVosorcbLzcunD+KJ+cYe";
    const SIG: &str = "untrusted comment: signature from tauri secret key\nRUTX5qZvdPSepPF2zsjvP/L/TQtBLRnWRvaq+4omK1UEugtQp/USrGiI1v762sDy3id3aor7bRC9ETyeot6lMHHrWoZ5hjUM1Qc=\ntrusted comment: timestamp:1791649051\tfile:payload\tversion:2.0.0\nDDq2CLOEl5cQmC2eJRHlnZPVViOZsu1CjpPKQoei4A/XBfkDqGO0B+QMrcrHgEQ5qV3mne75tdFWhJpqUXh9AA==";

    fn builder() -> UpdaterBuilder {
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().plugins =
            serde_json::from_value(json!({"updater":{"pubkey":STANDARD.encode(KEY)}})).unwrap();
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap();
        app.updater_builder()
            .target("fixture-target")
            .executable_path("fixture/app")
            .endpoints(vec!["https://example.invalid/update".parse().unwrap()])
            .unwrap()
            .configure_client(|_| panic!("cache restoration must not use the network"))
    }
    fn updater() -> Updater {
        builder().build().unwrap()
    }
    fn manifest() -> Value {
        json!({"version":"2.0.0","platforms":{"fixture-target":{
            "url":"https://example.invalid/update", "signature":STANDARD.encode(SIG)
        }}})
    }
    fn candidate(updater: &Updater) -> Update {
        updater.restore_update(manifest()).unwrap().unwrap()
    }

    #[test]
    fn verified_package_survives_reopening_without_network_or_duplicate_files() {
        let root = tempfile::tempdir().unwrap();
        let updater = updater();
        let update = candidate(&updater);
        {
            let cache = Cache::open(root.path()).unwrap();
            cache.save(&update, b"test").unwrap();
        }
        for _ in 0..4 {
            let cache = Cache::open(root.path()).unwrap();
            let (restored, bytes) = cache.load(&updater).unwrap().unwrap();
            assert!(same(&restored, &update));
            assert_eq!(bytes, b"test");
            assert_eq!(fs::read_dir(&cache.directory).unwrap().count(), 3);
        }
    }

    #[test]
    fn corrupt_partial_or_forged_cache_is_discarded_without_deleting_foreign_files() {
        let updater = updater();
        for fault in [
            "receipt",
            "payload",
            "hash-and-payload",
            "version",
            "platform",
            "target",
            "signature",
            "partial",
        ] {
            let root = tempfile::tempdir().unwrap();
            let cache = Cache::open(root.path()).unwrap();
            cache.save(&candidate(&updater), b"test").unwrap();
            fs::write(cache.directory.join("keep.txt"), b"unrelated").unwrap();
            let receipt_path = cache.directory.join("receipt.json");
            let mut receipt: Value =
                serde_json::from_slice(&fs::read(&receipt_path).unwrap()).unwrap();
            match fault {
                "receipt" => {
                    fs::write(&receipt_path, b"{").unwrap();
                }
                "payload" => {
                    fs::write(cache.directory.join("package.bin"), b"bad!").unwrap();
                }
                "hash-and-payload" => {
                    fs::write(cache.directory.join("package.bin"), b"bad!").unwrap();
                    receipt["sha256"] = json!(io::sha256(b"bad!"));
                    io::atomic_json(&receipt_path, &receipt).unwrap();
                }
                "partial" => {
                    fs::remove_file(&receipt_path).unwrap();
                }
                other => {
                    match other {
                        "version" => receipt["manifest"]["version"] = json!("2.0.1"),
                        "platform" => receipt["platform"] = json!("other-arch"),
                        "target" => receipt["manifest"]["platforms"] = json!({}),
                        "signature" => {
                            receipt["manifest"]["platforms"]["fixture-target"]["signature"] =
                                json!("invalid")
                        }
                        _ => unreachable!(),
                    }
                    io::atomic_json(&receipt_path, &receipt).unwrap();
                }
            }
            assert!(cache.load(&updater).unwrap().is_none(), "{fault}");
            assert!(!cache.directory.join("package.bin").exists(), "{fault}");
            assert!(!receipt_path.exists(), "{fault}");
            assert_eq!(
                fs::read(cache.directory.join("keep.txt")).unwrap(),
                b"unrelated"
            );
        }
    }

    #[test]
    fn applying_the_version_cleans_cache_and_key_changes_invalidate_it() {
        let updater = updater();
        for changed in [
            builder().version_comparator(|_, _| false).build().unwrap(),
            builder().pubkey("invalid").build().unwrap(),
        ] {
            let root = tempfile::tempdir().unwrap();
            let cache = Cache::open(root.path()).unwrap();
            cache.save(&candidate(&updater), b"test").unwrap();
            assert!(cache.load(&changed).unwrap().is_none());
            assert!(!cache.directory.join("package.bin").exists());
        }
    }

    #[test]
    fn invalid_save_never_replaces_a_verified_package() {
        let root = tempfile::tempdir().unwrap();
        let updater = updater();
        let cache = Cache::open(root.path()).unwrap();
        let update = candidate(&updater);
        cache.save(&update, b"test").unwrap();
        assert!(cache.save(&update, b"bad!").is_err());
        assert!(cache.save(&update, b"").is_err());
        assert_eq!(cache.load(&updater).unwrap().unwrap().1, b"test");
    }

    #[test]
    fn interrupted_atomic_writes_are_bounded_and_only_owned_remnants_are_removed() {
        let root = tempfile::tempdir().unwrap();
        let cache = Cache::open(root.path()).unwrap();
        let leftover = cache
            .directory
            .join(format!(".write-{}", uuid::Uuid::new_v4()));
        fs::write(&leftover, b"partial").unwrap();
        fs::write(cache.directory.join(".write-personal"), b"keep").unwrap();
        let receipt = cache.directory.join("receipt.json");
        File::create(&receipt)
            .unwrap()
            .set_len(MAX_RECEIPT + 1)
            .unwrap();
        drop(cache);
        let cache = Cache::open(root.path()).unwrap();
        assert!(!leftover.exists());
        assert!(cache.directory.join(".write-personal").exists());
        assert!(cache.load(&updater()).unwrap().is_none());
        assert!(!receipt.exists());
    }

    #[test]
    fn oversized_payload_is_discarded_and_multiple_windows_cannot_write_concurrently() {
        let root = tempfile::tempdir().unwrap();
        let cache = Cache::open(root.path()).unwrap();
        assert!(Cache::open(root.path()).is_err());
        let updater = updater();
        cache.save(&candidate(&updater), b"test").unwrap();
        File::options()
            .write(true)
            .open(cache.directory.join("package.bin"))
            .unwrap()
            .set_len(MAX_PACKAGE + 1)
            .unwrap();
        assert!(cache.load(&updater).unwrap().is_none());
        drop(cache);
        assert!(Cache::open(root.path()).is_ok());
    }

    #[test]
    fn installer_downloads_require_https_on_release_asset_hosts() {
        for url in [
            "http://github.com/package",
            "https://github.com.evil.invalid/file",
            "file:///tmp/installer",
            "https://example.invalid/installer",
        ] {
            assert!(!download_host(&url.parse().unwrap()), "{url}");
        }
        assert!(download_host(
            &"https://release-assets.githubusercontent.com/package"
                .parse()
                .unwrap()
        ));
    }

    /// Explicit opt-in integration check: public release reads, isolated cache,
    /// native signature verification. Never calls install or launches an app.
    #[test]
    #[ignore = "requires public GitHub access; no installer is executed"]
    fn live_release_download_survives_native_cache_reopen() {
        let production: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().plugins =
            serde_json::from_value(json!({"updater":production["plugins"]["updater"]})).unwrap();
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap();
        let updater = app
            .updater_builder()
            .target("windows-x86_64")
            .executable_path("fixture/app")
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap();
        let announced = tauri::async_runtime::block_on(updater.check())
            .unwrap()
            .unwrap();
        let update = updater.restore_update(announced.raw_json).unwrap().unwrap();
        let events = Channel::new(|_| Ok(()));
        let bytes = tauri::async_runtime::block_on(receive(&update, &events)).unwrap();
        let root = tempfile::tempdir().unwrap();
        {
            let cache = Cache::open(root.path()).unwrap();
            cache.save(&update, &bytes).unwrap();
        }
        // A network-disabled updater demonstrates that restoration itself is
        // independent of GitHub. The runtime key and target remain authoritative.
        let offline = app
            .updater_builder()
            .target("windows-x86_64")
            .executable_path("fixture/app")
            .configure_client(|_| panic!("unexpected network after cache reopen"))
            .build()
            .unwrap();
        for _ in 0..3 {
            let cache = Cache::open(root.path()).unwrap();
            let (restored, saved) = cache.load(&offline).unwrap().unwrap();
            assert!(same(&restored, &update));
            assert_eq!(saved, bytes);
            assert_eq!(fs::read_dir(&cache.directory).unwrap().count(), 3);
        }
        println!(
            "LIVE_CACHE {}",
            json!({"version":update.version,"bytes":bytes.len(),"sha256":io::sha256(&bytes),
            "signatureVerified":true,"offlineReopens":3,"payloadFiles":1,"installerExecuted":false})
        );
    }
}
