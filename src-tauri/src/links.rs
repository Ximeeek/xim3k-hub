//! Public, credential-free page previews and user-initiated downloads.
use reqwest::{
    blocking::{Client, Response},
    redirect::Policy,
    Url,
};
use std::{
    collections::HashSet,
    io::{Read, Write},
    net::{Ipv4Addr, ToSocketAddrs},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use tauri_plugin_dialog::DialogExt;

mod raster;
const FAILED: &str = "Preview unavailable. Open in browser instead.";
const LIMIT: u64 = 512 * 1024 * 1024;
static ACTIVE: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);
fn public(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !ip.is_private()
        && !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_documentation()
        && a != 0
        && a < 224
        && !(a == 100 && (64..128).contains(&b))
        && !(a == 198 && (18..20).contains(&b))
        && !(a == 192 && ((b == 0 && c == 0) || (b == 88 && c == 99)))
}
fn routable(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v) => public(v) && v.octets() != [168, 63, 129, 16],
        std::net::IpAddr::V6(v) => {
            let [a, b, ..] = v.segments();
            (0x2000..0x4000).contains(&a)
                && !(a == 0x2001 && (b < 0x200 || b == 0xdb8))
                && a != 0x2002
                && a & 0xfff0 != 0x3ff0
        }
    }
}
fn safe(url: &Url) -> bool {
    let path = percent_encoding::percent_decode_str(url.path())
        .decode_utf8_lossy()
        .to_lowercase();
    url.query_pairs().all(|(k, v)| {
        matches!(
            k.as_ref(),
            "page" | "v" | "lang" | "sort" | "tab" | "download" | "ref"
        ) && v.len() <= 16
            && v.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    }) && path.split('/').all(|part| {
        let commit = matches!(part.len(), 40 | 64) && part.bytes().all(|c| c.is_ascii_hexdigit());
        !part.contains(['%', ';', '=', '@', '?', '#'])
            && part.len() <= 200
            && !part.split(|c: char| !c.is_alphanumeric()).any(|word| {
                matches!(
                    word,
                    "token"
                        | "secret"
                        | "login"
                        | "logout"
                        | "oauth"
                        | "sign"
                        | "signin"
                        | "auth"
                        | "reset"
                        | "invite"
                        | "verify"
                        | "unsubscribe"
                        | "password"
                        | "session"
                        | "access"
                        | "magic"
                        | "authorize"
                        | "callback"
                )
            })
            && (commit
                || !part
                    .split(['.', '-', '_'])
                    .any(|w| w.len() >= 20 && w.bytes().any(|c| c.is_ascii_digit())))
    }) && destination(url)
}
fn destination(url: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && matches!(url.scheme(), "http" | "https")
        && matches!(url.port(), None | Some(8080 | 8443))
        && match url.host() {
            Some(url::Host::Domain(d)) => {
                d.contains('.')
                    && !d.ends_with('.')
                    && ![
                        ".local",
                        ".internal",
                        ".localhost",
                        ".lan",
                        ".home",
                        ".arpa",
                    ]
                    .iter()
                    .any(|suffix| d.ends_with(suffix))
            }
            Some(url::Host::Ipv4(v)) => routable(v.into()),
            Some(url::Host::Ipv6(v)) => routable(v.into()),
            None => false,
        }
}
fn asset_redirect(from: &Url, to: &Url) -> bool {
    from.scheme() == "https"
        && from.domain() == Some("github.com")
        && from.port().is_none()
        && from.path().contains("/releases/download/")
        && to.scheme() == "https"
        && to.port().is_none()
        && to.domain() == Some("release-assets.githubusercontent.com")
        && to.path().starts_with("/github-production-release-asset/")
}
fn range_fallback(status: u16, file: bool) -> bool {
    matches!(status, 400 | 403 | 405 | 501) || ((200..300).contains(&status) && !file)
}
fn successful(status: u16, download: bool) -> Result<(), String> {
    match status {
        200 => Ok(()),
        206 if !download => Ok(()),
        code => Err(format!("Server returned HTTP {code}.")),
    }
}
fn request(url: Url, download: bool) -> Result<Response, String> {
    fetch(url, download, false)
}
fn fetch(mut url: Url, download: bool, body: bool) -> Result<Response, String> {
    let deadline = Instant::now() + Duration::from_secs(if download { 180 } else { 8 });
    let mut cdn = false;
    for _ in 0..6 {
        url.set_fragment(None);
        if !destination(&url) || (!download && !cdn && !safe(&url)) {
            return Err("Blocked by public preview policy.".into());
        }
        let host = url.host_str().ok_or(FAILED)?.trim_matches(['[', ']']);
        let addresses: Vec<_> = (host, url.port_or_known_default().ok_or(FAILED)?)
            .to_socket_addrs()
            .map_err(|_| "DNS lookup failed.")?
            .collect();
        if addresses.is_empty() || addresses.iter().any(|a| !routable(a.ip())) {
            return Err("Blocked non-public address.".into());
        }
        let build = || {
            Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .referer(false)
                .user_agent("xim3k-Hub/1.0 (public link metadata)")
                .resolve_to_addrs(host, &addresses)
                .connect_timeout(Duration::from_secs(3))
                .timeout(
                    deadline
                        .checked_duration_since(Instant::now())
                        .ok_or("Request timed out.")?,
                )
                .build()
                .map_err(|_| FAILED)
        };
        let send = |req: reqwest::blocking::RequestBuilder| {
            req.send().map_err(|e| {
                if e.is_timeout() {
                    "Request timed out."
                } else {
                    "Direct connection failed. Check network or proxy."
                }
            })
        };
        let mut res = if download || body {
            send(build()?.get(url.clone()))?
        } else {
            send(build()?.head(url.clone()))?
        };
        if !body && !download && range_fallback(res.status().as_u16(), meta(&res).2) {
            res = send(build()?.get(url.clone()).header("Range", "bytes=0-1048575"))?;
            if res.status().as_u16() == 416 {
                res = send(build()?.get(url.clone()))?;
            }
        }
        match res.status().as_u16() {
            301 | 302 | 303 | 307 | 308 => {
                let next = url.join(header(&res, "location")).map_err(|_| FAILED)?;
                if url.scheme() == "https" && next.scheme() != "https" {
                    return Err("Insecure redirect.".into());
                }
                cdn = asset_redirect(&url, &next);
                url = next;
            }
            code => {
                successful(code, download)?;
                return Ok(res);
            }
        }
    }
    Err("Too many redirects.".into())
}
fn header<'a>(res: &'a Response, key: &str) -> &'a str {
    res.headers()
        .get(key)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
}
fn display_filename(disposition: &str, path: &str) -> String {
    let param = |name: &str| {
        disposition
            .split(';')
            .skip(1)
            .filter_map(|s| s.trim().split_once('='))
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.trim_matches('"'))
    };
    let name = param("filename*")
        .and_then(|v| v.split_once("''").map(|(_, v)| v))
        .or_else(|| param("filename"))
        .unwrap_or(path);
    let decoded = percent_encoding::percent_decode_str(name).decode_utf8_lossy();
    let plain: String = decoded
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(*c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take(255)
        .collect();
    plain.trim_matches([' ', '.']).to_owned()
}

fn filename(disposition: &str, path: &str) -> String {
    let plain: String = display_filename(disposition, path)
        .chars()
        .filter(|c| c.is_alphanumeric() || " ._-".contains(*c))
        .take(112)
        .collect();
    let plain = plain.trim_matches([' ', '.']);
    if plain.is_empty() {
        "download.bin".into()
    } else {
        let stem = plain.split('.').next().unwrap_or("").trim().to_uppercase();
        if matches!(stem.as_str(), "CON" | "NUL" | "AUX" | "PRN")
            || ["COM", "LPT"].iter().any(|prefix| {
                stem.strip_prefix(prefix)
                    .is_some_and(|s| s.len() == 1 && s.as_bytes()[0].is_ascii_digit())
            })
        {
            format!("_{plain}")
        } else {
            plain.to_owned()
        }
    }
}
fn meta(res: &Response) -> (String, String, bool) {
    let disposition = header(res, "content-disposition");
    let mime = header(res, "content-type")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let name = filename(disposition, res.url().path());
    let file = downloadable(disposition, &mime);
    (name, mime, file)
}
fn downloadable(disposition: &str, mime: &str) -> bool {
    !mime.contains("html")
        && (disposition.to_ascii_lowercase().starts_with("attachment")
            || disposition.to_ascii_lowercase().contains("filename=")
            || disposition.contains("filename*=")
            || matches!(
                mime,
                "application/pdf"
                    | "application/zip"
                    | "application/x-zip-compressed"
                    | "application/octet-stream"
                    | "application/gzip"
                    | "application/x-gzip"
                    | "application/x-tar"
                    | "application/x-7z-compressed"
                    | "application/x-msdownload"
                    | "application/x-msi"
                    | "application/x-dosexec"
                    | "application/vnd.microsoft.portable-executable"
                    | "application/msword"
                    | "text/csv"
                    | "text/plain"
            )
            || [
                "application/vnd.openxmlformats-officedocument.",
                "application/vnd.ms-",
                "image/",
                "audio/",
                "video/",
            ]
            .iter()
            .any(|prefix| mime.starts_with(prefix)))
}
fn extract(html: &str) -> (String, String) {
    let dom = scraper::Html::parse_document(html);
    let clean = |s: &str| {
        s.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(240)
            .collect::<String>()
    };
    let mut title = String::new();
    let mut description = String::new();
    for el in dom.select(&scraper::Selector::parse("title,meta").unwrap()) {
        if el.value().name() == "title" && title.is_empty() {
            title = clean(&el.text().collect::<String>());
        }
        let value = el.attr("content").unwrap_or_default();
        match el
            .attr("property")
            .or(el.attr("name"))
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "og:title" => title = clean(value),
            "og:description" | "description" => description = clean(value),
            _ => (),
        }
    }
    (title, description)
}
#[tauri::command]
pub fn cancel_link_preview(id: String) {
    raster::cancel(&id);
}
#[tauri::command]
pub async fn link_preview(url: String, id: Option<String>) -> Result<serde_json::Value, String> {
    super::blocking(move || {
        let lease = raster::Lease::start(id)?;
        let res = request(super::web_url(&url)?, false)?;
        let (name, mime, file) = meta(&res);
        let size = if res.status().as_u16() == 206 {
            header(&res, "content-range")
                .rsplit_once('/')
                .and_then(|(_, n)| n.parse().ok())
        } else {
            header(&res, "content-length").parse::<u64>().ok()
        };
        let kind = if file {
            if ["image/", "video/", "audio/"]
                .iter()
                .any(|p| mime.starts_with(p))
            {
                "media"
            } else {
                "file"
            }
        } else if mime.contains("html") {
            "page"
        } else {
            "unknown"
        };
        if kind == "page"
            && header(&res, "content-disposition")
                .trim_start()
                .to_ascii_lowercase()
                .starts_with("attachment")
        {
            return Err("HTML downloads cannot be previewed.".into());
        }
        let display = display_filename(header(&res, "content-disposition"), res.url().path());
        let target = res.url().clone();
        let mut text = Vec::new();
        if kind == "page" {
            res.take(1024 * 1024)
                .read_to_end(&mut text)
                .map_err(|_| FAILED)?;
        }
        let html = String::from_utf8_lossy(&text);
        let (title, description) = extract(&html);
        let (capture, icon, reason) = if kind == "page" {
            match raster::preview(&target, &html, &lease) {
                Ok((image, favicon)) => (Some(image), favicon, None),
                Err(message) => (None, None, Some(message)),
            }
        } else {
            (None, None, None)
        };
        Ok(serde_json::json!({
            "capture":capture,"icon":icon,"reason":reason,
            "kind":kind, "title":title, "description":description, "file":file,
            "name":if display.is_empty() {name} else {display}, "mime":mime, "size":size
        }))
    })
    .await
}
#[tauri::command]
pub fn cancel_download(id: String) {
    if let Ok(mut active) = ACTIVE.lock() {
        active.remove(&id);
    }
}
type Completed = std::collections::VecDeque<(String, std::path::PathBuf)>;
static COMPLETED: LazyLock<Mutex<Completed>> = LazyLock::new(Default::default);

#[tauri::command]
pub fn reveal_download(id: String) -> Result<(), String> {
    let path = COMPLETED
        .lock()
        .map_err(|_| FAILED)?
        .iter()
        .rev()
        .find(|(key, _)| key == &id)
        .map(|(_, path)| path.clone())
        .ok_or("Download expired")?;
    if !path.is_file() {
        return Err("File no longer available".into());
    }
    std::process::Command::new("explorer.exe")
        .arg("/select,")
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|_| "Cannot open folder".into())
}

#[tauri::command]
pub async fn save_download(
    app: tauri::AppHandle,
    url: String,
    id: String,
    progress: tauri::ipc::Channel<u64>,
) -> Result<(), String> {
    let key = id.clone();
    if !ACTIVE.lock().map_err(|_| FAILED)?.insert(id.clone()) {
        return Err(FAILED.into());
    }
    let result = super::blocking(move || {
        let mut res = request(super::web_url(&url)?, true)?;
        let (name, mime, file) = meta(&res);
        if !file
            || (mime.starts_with("text/")
                && ["exe", "msi", "zip", "7z"]
                    .iter()
                    .any(|ext| name.to_lowercase().ends_with(&format!(".{ext}"))))
        {
            return Err("The server did not return a downloadable file.".into());
        }
        let too_big = "File exceeds 512 MiB. Open in browser.";
        let expected = res.content_length();
        if expected.is_some_and(|n| n > LIMIT) {
            return Err(too_big.into());
        }
        let check = || {
            if ACTIVE.lock().is_ok_and(|set| set.contains(&id)) {
                Ok(())
            } else {
                Err("Cancelled")
            }
        };
        check()?;
        let path = app
            .dialog()
            .file()
            .set_file_name(name)
            .blocking_save_file()
            .and_then(|p| p.into_path().ok())
            .ok_or("Cancelled")?;
        persist_download(&mut res, &path, expected, check, |n| {
            progress.send(n).map_err(|_| "Cancelled")
        })?;
        let mut completed = COMPLETED.lock().map_err(|_| FAILED)?;
        if completed.len() >= 32 {
            completed.pop_front();
        }
        completed.push_back((id, path));
        Ok(())
    })
    .await;
    cancel_download(key);
    result
}
#[test]
fn rejects_sensitive_and_non_public() {
    for s in [
        "https://localhost/a",
        "https://example.org/a?sig=x",
        "https://x.example/reset/abc",
        "https://example.org/%74oken",
        "http://127.0.0.1/",
    ] {
        assert!(!safe(&Url::parse(s).unwrap()));
    }
    for ip in [
        "127.0.0.1",
        "169.254.169.254",
        "10.0.0.1",
        "192.168.10.1",
        "100.64.0.1",
        "224.1.1.1",
    ] {
        assert!(!public(ip.parse().unwrap()))
    }
    assert_eq!(
        filename("attachment; filename*=UTF-8''..%2Freports%20June.csv", ""),
        "reports June.csv"
    );
}

#[test]
fn public_links() {
    assert!(safe(&Url::parse(ASSET).unwrap()));
    assert!(safe(
        &Url::parse("https://example.org/design?page=2#top").unwrap()
    ));
    assert!(!routable("::1".parse().unwrap()));
    assert_eq!(
        extract("<meta content='A &amp; B' name=description><title>ok</title>"),
        ("ok".into(), "A & B".into())
    );
}
#[cfg(test)]
const ASSET: &str =
    "https://github.com/Ximeeek/treaddock/releases/download/v0.3.0/TreadDock_0.3.0_x64-setup.exe";
#[test]
#[ignore]
fn live_asset() {
    let res = request(Url::parse(ASSET).unwrap(), false).unwrap();
    assert!(meta(&res).2);
    println!("{:?} {}", meta(&res), header(&res, "content-length"));
}

#[test]
fn classification_and_redirect_scope() {
    for mime in [
        "application/x-7z-compressed",
        "application/pdf",
        "text/csv",
        "application/vnd.ms-excel",
        "audio/ogg",
        "video/mp4",
        "image/png",
    ] {
        assert!(downloadable("", mime))
    }
    assert_eq!(filename("", "/CON.exe"), "_CON.exe");
    assert_eq!(
        filename("", "/xim3k-hub_0.10.9_x64-setup.exe"),
        "xim3k-hub_0.10.9_x64-setup.exe"
    );
    assert!(downloadable("attachment; filename=x", ""));
    assert!(!downloadable("attachment; filename=x.exe", "text/html"));
    let cdn=Url::parse("https://release-assets.githubusercontent.com/github-production-release-asset/a?sig=example").unwrap();
    assert!(asset_redirect(&Url::parse(ASSET).unwrap(), &cdn));
    assert!(!safe(&cdn));
    assert!(!asset_redirect(
        &Url::parse("https://example.org/releases/download/a").unwrap(),
        &cdn
    ));
    for blocked in [
        "http://[::ffff:7f00:1]/",
        "http://[fd00::1]/",
        "http://169.254.169.254/",
        "https://user@example.com",
        "https://example.com/?token=abc",
    ] {
        assert!(!safe(&Url::parse(blocked).unwrap()))
    }
    assert!(safe(
        &Url::parse(
            "https://github.com/Ximeeek/xim3k-hub/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1"
        )
        .unwrap()
    ))
}

#[test]
#[ignore]
fn live_public_examples() {
    for raw in [
        "https://github.com/Ximeeek/xim3k-hub",
        "https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.10.8",
        "https://github.com/Ximeeek/xim3k-hub/commit/b0381fae6d9d869d77825695cd7af853f1f27f57",
    ] {
        let res = request(Url::parse(raw).unwrap(), false).unwrap();
        assert_eq!(meta(&res).1, "text/html");
        let mut bytes = Vec::new();
        res.take(128 * 1024).read_to_end(&mut bytes).unwrap();
        let title = extract(&String::from_utf8_lossy(&bytes)).0;
        assert!(!title.is_empty());
        println!("{title}");
    }
    let mut res = request(
        Url::parse("https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf")
            .unwrap(),
        true,
    )
    .unwrap();
    assert!(meta(&res).2);
    let mut bytes = Vec::new();
    let expected = res.content_length();
    (&mut res).take(100000).read_to_end(&mut bytes).unwrap();
    assert!(bytes.starts_with(b"%PDF-"));
    assert_eq!(Some(bytes.len() as u64), expected);
    println!("Downloaded {} PDF bytes", bytes.len());
}

fn persist_download(
    res: &mut impl Read,
    path: &std::path::Path,
    expected: Option<u64>,
    check: impl Fn() -> Result<(), &'static str>,
    progress: impl Fn(u64) -> Result<(), &'static str>,
) -> Result<(), String> {
    let too_big = "File exceeds 512 MiB. Open in browser.";
    if path.exists() {
        return Err("Choose a new filename.".into());
    }
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or(FAILED)?)
        .map_err(|_| "Cannot create download.")?;
    let mut total = 0;
    let mut last = Instant::now();
    let mut buf = [0; 65536];
    loop {
        check()?;
        let n = res.read(&mut buf).map_err(|_| "Download interrupted.")?;
        if n == 0 {
            break;
        }
        if total == 0 {
            let start = String::from_utf8_lossy(&buf[..n])
                .trim_start()
                .to_ascii_lowercase();
            if start.starts_with("<!doctype html") || start.starts_with("<html") {
                return Err("The server returned a web page instead of a file.".into());
            }
        }
        total += n as u64;
        if total > LIMIT {
            return Err(too_big.into());
        }
        tmp.write_all(&buf[..n])
            .map_err(|_| "Cannot write download.")?;
        if last.elapsed().as_millis() > 100 {
            progress(total)?;
            last = Instant::now();
        }
    }
    check()?;
    if total == 0 || expected.is_some_and(|size| size != total) {
        return Err("Incomplete download.".into());
    }
    tmp.persist_noclobber(path)
        .map_err(|_| "Cannot save. Choose a new filename.")?;
    Ok(())
}

#[test]
fn download_integrity_and_cancel_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("archive.zip");
    let bytes = vec![42u8; 130000];
    let calls = std::cell::Cell::new(0);
    let cancel = || {
        calls.set(calls.get() + 1);
        if calls.get() > 1 {
            Err("Cancelled")
        } else {
            Ok(())
        }
    };
    assert!(persist_download(&mut bytes.as_slice(), &path, None, cancel, |_| Ok(())).is_err());
    assert_eq!(dir.path().read_dir().unwrap().count(), 0);
    assert!(persist_download(
        &mut bytes.as_slice(),
        &path,
        Some(130001),
        || Ok(()),
        |_| Ok(())
    )
    .is_err());
    assert!(
        persist_download(&mut &b"<html>Login"[..], &path, None, || Ok(()), |_| Ok(())).is_err()
    );
    assert_eq!(dir.path().read_dir().unwrap().count(), 0);
    persist_download(&mut bytes.as_slice(), &path, None, || Ok(()), |_| Ok(())).unwrap();
    assert!(persist_download(&mut &b"overwrite"[..], &path, None, || Ok(()), |_| Ok(())).is_err());
    assert_eq!(std::fs::read(path).unwrap(), bytes);
}

#[test]
fn metadata_status_fixtures() {
    assert!(range_fallback(405, false));
    assert!(range_fallback(200, false));
    assert!(!range_fallback(200, true));
    assert!(!range_fallback(429, false));
    assert!(successful(206, false).is_ok());
    assert!(successful(206, true).is_err());
    for code in [403, 429] {
        assert_eq!(
            successful(code, false).unwrap_err(),
            format!("Server returned HTTP {code}.")
        )
    }
    assert_eq!(
        filename("attachment; filename*=UTF-8''%C5%BC%C3%B3%C5%82ty.zip", ""),
        "żółty.zip"
    );
}
