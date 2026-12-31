//! Public, credential-free link metadata and user-initiated downloads.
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
fn safe(url: &Url) -> bool {
    let path = percent_encoding::percent_decode_str(url.path())
        .decode_utf8_lossy()
        .to_lowercase();
    url.query().is_none()
        && url.fragment().is_none()
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(url.scheme(), "http" | "https")
        && url.domain().is_some_and(|d| {
            d.contains('.')
                && ![".local", ".internal", ".localhost", ".lan", ".home"]
                    .iter()
                    .any(|suffix| d.ends_with(suffix))
        })
        && ![
            "token",
            "secret",
            "login",
            "logout",
            "oauth",
            "sign",
            "auth",
            "reset",
            "invite",
            "verify",
            "unsubscribe",
            "password",
            "session",
            "access",
            "magic",
            "@",
        ]
        .iter()
        .any(|s| path.contains(s))
        && path.split('/').all(|part| {
            part.len() < 48
                && !part.contains(['%', ';', '='])
                && !(part.len() >= 20 && part.bytes().any(|b| b.is_ascii_digit()))
        })
}
fn request(mut url: Url, download: bool) -> Result<Response, String> {
    let deadline = Instant::now() + Duration::from_secs(if download { 180 } else { 5 });
    for _ in 0..4 {
        if !safe(&url) {
            return Err(FAILED.into());
        }
        let host = url.domain().ok_or(FAILED)?;
        let port = url.port_or_known_default().ok_or(FAILED)?;
        // Pin the validated address. A second DNS lookup could yield a different network.
        let address = (host, port)
            .to_socket_addrs()
            .map_err(|_| FAILED)?
            .find(|a| a.is_ipv4())
            .ok_or(FAILED)?;
        if !matches!(address.ip(),std::net::IpAddr::V4(ip) if public(ip)) {
            return Err(FAILED.into());
        }
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or(FAILED)?;
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .referer(false)
            .resolve(host, address)
            .connect_timeout(Duration::from_secs(3))
            .timeout(remaining)
            .build()
            .map_err(|_| FAILED)?;
        let res = client.get(url.clone()).send().map_err(|_| FAILED)?;
        if res.status().is_redirection() {
            let next = url.join(header(&res, "location")).map_err(|_| FAILED)?;
            if url.scheme() == "https" && next.scheme() != "https" {
                return Err(FAILED.into());
            }
            url = next;
        } else if res.status().as_u16() == 200 {
            return Ok(res);
        } else {
            return Err(FAILED.into());
        }
    }
    Err(FAILED.into())
}
fn header<'a>(res: &'a Response, key: &str) -> &'a str {
    res.headers()
        .get(key)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
}
fn filename(disposition: &str, path: &str) -> String {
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
        .filter(|c| c.is_ascii_alphanumeric() || " ._-".contains(*c))
        .take(112)
        .collect();
    let plain = plain.trim_matches([' ', '.']);
    if plain.is_empty() {
        "download.bin".into()
    } else {
        format!("download-{plain}")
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
    let file = disposition
        .split(';')
        .next()
        .is_some_and(|s| s.trim().eq_ignore_ascii_case("attachment"))
        || matches!(
            mime.as_str(),
            "application/pdf"
                | "application/zip"
                | "application/octet-stream"
                | "application/gzip"
                | "text/csv"
        )
        || mime.starts_with("image/")
        || mime.starts_with("audio/")
        || mime.starts_with("video/");
    (name, mime, file)
}
fn extract(html: &str, pattern: &str) -> String {
    regex::Regex::new(pattern)
        .ok()
        .and_then(|r| r.captures(html))
        .and_then(|c| c.get(1))
        .map(|v| {
            v.as_str()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .replace("&amp;", "&")
                .chars()
                .take(240)
                .collect()
        })
        .unwrap_or_default()
}
#[tauri::command]
pub async fn link_preview(url: String) -> Result<serde_json::Value, String> {
    super::blocking(move ||{
 let res=request(super::web_url(&url)?,false)?;
 let (name,mime,file)=meta(&res);
 let size=res.content_length();
 let mut text=Vec::new();
 if !file && mime=="text/html"{res.take(128*1024).read_to_end(&mut text).map_err(|_|FAILED)?;}
 let html=String::from_utf8_lossy(&text);
 let title=extract(&html,r"(?is)<title[^>]*>([^<]+)");
 let description=extract(&html,r#"(?is)<meta\s+[^>]*(?:name|property)=["'](?:og:)?description["'][^>]*content=["']([^"']+)"#);
 Ok(serde_json::json!({ "title":title,"description":description,"file":file,"name":name,"mime":mime,"size":size }))
 }).await
}
#[tauri::command]
pub fn cancel_download(id: String) {
    if let Ok(mut active) = ACTIVE.lock() {
        active.remove(&id);
    }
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
        let (name, _, file) = meta(&res);
        if !file {
            return Err(FAILED.into());
        }
        let too_big = "File exceeds 512 MiB. Open in browser.";
        if res.content_length().is_some_and(|n| n > LIMIT) {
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
            total += n as u64;
            if total > LIMIT {
                return Err(too_big.into());
            }
            tmp.write_all(&buf[..n])
                .map_err(|_| "Cannot write download.")?;
            if last.elapsed().as_millis() > 100 {
                progress.send(total).map_err(|_| "Cancelled")?;
                last = Instant::now();
            }
        }
        check()?;
        tmp.persist_noclobber(path)
            .map_err(|_| "Cannot save. Choose a new filename.")?;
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
        "download-reports June.csv"
    );
}
