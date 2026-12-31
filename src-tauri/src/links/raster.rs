//! One-shot offline Chromium capture. Only the Rust broker sees external URLs.
//! Rebuild a passive DOM instead of navigating a browser to untrusted origins.
use super::{fetch, safe, Url};
use base64::{engine::general_purpose::STANDARD, Engine};
use scraper::{Html, Node, Selector};
use std::{
    io::{Cursor, Read},
    process::Stdio,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

static CURRENT: LazyLock<Mutex<Option<String>>> = LazyLock::new(Default::default);
static RENDER: Mutex<()> = Mutex::new(());
pub(super) struct Lease(String, Instant);
impl Lease {
    pub(super) fn start(id: Option<String>) -> Result<Self, String> {
        let id = id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        uuid::Uuid::parse_str(&id).map_err(|_| "Invalid preview identifier")?;
        *CURRENT.lock().map_err(|_| "Preview unavailable")? = Some(id.clone());
        Ok(Self(id, Instant::now()))
    }
    fn check(&self) -> Result<(), String> {
        if self.1.elapsed() > Duration::from_secs(14) {
            return Err("Page preview timed out.".into());
        }
        if CURRENT.lock().map_err(|_| "Preview unavailable")?.as_ref() != Some(&self.0) {
            return Err("Preview cancelled.".into());
        }
        Ok(())
    }
}
pub(super) fn cancel(id: &str) {
    if let Ok(mut active) = CURRENT.lock() {
        if active.as_deref() == Some(id) {
            *active = None;
        }
    }
}

fn escape(text: &str, out: &mut String) {
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
}
fn passive(node: ego_tree::NodeRef<'_, Node>, out: &mut String, depth: usize) {
    if depth > 80 || out.len() > 1_500_000 {
        return;
    }
    match node.value() {
        Node::Text(text) => escape(text, out),
        Node::Element(el) => {
            let tag = match el.name() {
                "script" | "noscript" | "iframe" | "object" | "template" | "embed" | "head"
                | "style" | "canvas" | "video" | "audio" | "math" | "textarea" | "select" => return,
                "div" | "span" | "article" | "aside" | "body" | "section" | "main" | "header"
                | "footer" | "nav" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "p" | "ol"
                | "ul" | "li" | "pre" | "code" | "em" | "strong" | "small" | "b" | "i"
                | "table" | "thead" | "tr" | "tbody" | "th" | "td" | "br" | "hr" | "a" | "svg"
                | "path" | "button" | "details" | "summary" | "blockquote" | "time" => el.name(),
                _ => "span",
            };
            out.push('<');
            out.push_str(tag);
            for (key, value) in el.attrs() {
                if matches!(
                    key,
                    "class"
                        | "viewBox"
                        | "d"
                        | "width"
                        | "height"
                        | "fill"
                        | "aria-hidden"
                        | "aria-expanded"
                        | "data-component"
                        | "data-marketing-header"
                        | "id"
                        | "dir"
                        | "hidden"
                        | "style"
                        | "role"
                        | "data-color-mode"
                        | "data-light-theme"
                        | "data-dark-theme"
                ) {
                    out.push(' ');
                    out.push_str(key);
                    out.push_str("=\"");
                    escape(value, out);
                    out.push('"');
                }
            }
            out.push('>');
            for child in node.children() {
                passive(child, out, depth + 1);
            }
            if !matches!(tag, "br" | "hr") {
                out.push_str("</");
                out.push_str(tag);
                out.push('>');
            }
        }
        _ => {}
    }
}

fn asset(url: Url, css: bool) -> Option<Vec<u8>> {
    if !safe(&url) {
        return None;
    }
    let response = fetch(url, false, true).ok()?;
    let (_, mime, _) = super::meta(&response);
    if css && mime != "text/css" {
        return None;
    }
    let limit = if css { 1024 * 1024 } else { 65536 };
    let mut bytes = Vec::new();
    response.take(limit + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= limit as usize).then_some(bytes)
}

fn icon(bytes: &[u8]) -> Option<String> {
    let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") && bytes.len() >= 24 {
        let (width, height) = png_size(bytes)?;
        if width > 512 || height > 512 {
            return None;
        }
        "image/png"
    } else if bytes.starts_with(&[0, 0, 1, 0]) && bytes.len() >= 22 {
        let count = u16::from_le_bytes([bytes[4], bytes[5]]) as usize;
        if count == 0 || count > 16 || bytes.len() < 6 + 16 * count {
            return None;
        }
        for frame in bytes[6..6 + 16 * count].as_chunks::<16>().0 {
            let size = u32::from_le_bytes(frame[8..12].try_into().ok()?) as usize;
            let start = u32::from_le_bytes(frame[12..16].try_into().ok()?) as usize;
            if size == 0 || start < 6 + 16 * count || start.checked_add(size)? > bytes.len() {
                return None;
            }
        }
        "image/x-icon"
    } else {
        return None;
    };
    Some(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

fn png_size(bytes: &[u8]) -> Option<(u32, u32)> {
    let info = png::Decoder::new(Cursor::new(bytes)).read_info().ok()?;
    Some(info.info().size())
}

pub(super) fn preview(
    url: &Url,
    html: &str,
    lease: &Lease,
) -> Result<(String, Option<String>), String> {
    lease.check()?;
    if html.trim().is_empty() {
        return Err("No page content returned.".into());
    }
    let dom = Html::parse_document(html);
    let mut page = String::from(
        r#"<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'"><meta name="referrer" content="no-referrer">"#,
    );
    for key in [
        "data-color-mode",
        "data-light-theme",
        "data-dark-theme",
        "lang",
    ] {
        if let Some(value) = dom.root_element().attr(key) {
            // Merge root attributes into the implicit html element.
            page.push_str("<html ");
            page.push_str(key);
            page.push_str("=\"");
            escape(value, &mut page);
            page.push_str("\">");
        }
    }
    let mut sheets = Vec::new();
    let mut styles = Vec::new();
    let mut favicon = None;
    for el in dom.select(&Selector::parse("style,link[href]").unwrap()) {
        lease.check()?;
        let rel = el.attr("rel").unwrap_or("");
        let href = el.attr("href").and_then(|v| url.join(v).ok()).filter(|u| {
            u.origin() == url.origin()
                || (url.domain() == Some("github.com")
                    && u.domain() == Some("github.githubassets.com")
                    && u.scheme() == "https")
        });
        if rel.contains("icon") && favicon.is_none() {
            favicon = href.clone();
        }
        if el.value().name() == "style" {
            styles.push((None, el.text().collect::<String>()));
        } else if rel == "stylesheet"
            && sheets.len()
                < if url.domain() == Some("github.com") {
                    20
                } else {
                    8
                }
        {
            let Some(href) = href else { continue };
            if href.domain() == Some("github.githubassets.com")
                && href
                    .path()
                    .rsplit('/')
                    .next()
                    .is_some_and(|name| name.starts_with("dark") || name.starts_with("light_"))
            {
                continue;
            }
            if sheets.contains(&href) {
                continue;
            }
            styles.push((Some(sheets.len()), String::new()));
            sheets.push(href);
        }
    }
    let mut fetched = Vec::new();
    for batch in sheets.chunks(4) {
        lease.check()?;
        if lease.1.elapsed() > Duration::from_secs(6) {
            break;
        }
        std::thread::scope(|scope| {
            let jobs: Vec<_> = batch
                .iter()
                .cloned()
                .map(|u| scope.spawn(move || asset(u, true)))
                .collect();
            for job in jobs {
                fetched.push(job.join().ok().flatten());
            }
        });
    }
    for (index, inline) in styles {
        let css = match index {
            Some(i) => {
                let Some(Some(bytes)) = fetched.get(i) else {
                    continue;
                };
                String::from_utf8_lossy(bytes)
            }
            None => inline.into(),
        };
        if page.len() + css.len() > 5_000_000 {
            continue;
        }
        page.push_str("<style>");
        page.push_str(&css.replace('<', "\\3c "));
        page.push_str("</style>");
    }
    page.push_str(
        "<style>*,*::before,*::after{animation:none!important;transition:none!important}</style>",
    );
    let body = dom
        .select(&Selector::parse("body").unwrap())
        .next()
        .ok_or("Missing page body.")?;
    let mut content = String::new();
    passive(*body, &mut content, 0);
    page.push_str(&content);
    lease.check()?;
    let image = capture(&page, lease)?;
    let icon = if lease.1.elapsed() < Duration::from_secs(10) {
        favicon
            .or_else(|| url.join("/favicon.ico").ok())
            .and_then(|u| asset(u, false))
            .and_then(|b| icon(&b))
    } else {
        None
    };
    lease.check()?;
    Ok((
        format!("data:image/png;base64,{}", STANDARD.encode(image)),
        icon,
    ))
}

fn capture(html: &str, lease: &Lease) -> Result<Vec<u8>, String> {
    let _guard = RENDER.lock().map_err(|_| "Renderer unavailable")?;
    lease.check()?;
    let browser = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    .into_iter()
    .find(|p| std::path::Path::new(p).is_file())
    .ok_or("Page capture requires a system installation of Edge or Chrome.")?;
    let dir = tempfile::Builder::new()
        .prefix("hub-page-")
        .tempdir()
        .map_err(|_| "Cannot create isolated profile.")?;
    let page = dir.path().join("page.html");
    let shot = dir.path().join("page.png");
    std::fs::write(&page, html).map_err(|_| "Cannot stage page.")?;
    let mut cmd = crate::io::command(browser);
    cmd.args([
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-gpu",
        "--host-resolver-rules=MAP * ~NOTFOUND",
        "--proxy-server=socks5://127.0.0.1:0",
        "--proxy-bypass-list=<-loopback>",
        "--window-size=1024,640",
        "--hide-scrollbars",
        "--virtual-time-budget=700",
    ])
    .arg(format!(
        "--user-data-dir={}",
        dir.path().join("profile").display()
    ))
    .arg(format!("--screenshot={}", shot.display()))
    .arg(
        Url::from_file_path(page)
            .map_err(|_| "Cannot locate staged page.")?
            .as_str(),
    )
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());
    let mut child = cmd
        .spawn()
        .map_err(|_| "Could not start isolated browser.")?;
    let job = crate::io::ProcessJob::attach(&child).inspect_err(|_| {
        let _ = child.kill();
        let _ = child.wait();
    })?;
    let start = Instant::now();
    loop {
        if lease.check().is_err() || start.elapsed() > Duration::from_secs(6) {
            drop(job);
            let _ = child.kill();
            let _ = child.wait();
            return Err("Page capture timed out or was cancelled.".into());
        }
        if let Some(status) = child.try_wait().map_err(|_| "Browser disconnected.")? {
            if !status.success() {
                return Err("Isolated browser could not paint this page.".into());
            }
            break;
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    drop(job);
    let bytes = std::fs::read(shot).map_err(|_| "Browser returned no image.")?;
    let mut reader = png::Decoder::new(Cursor::new(&bytes))
        .read_info()
        .map_err(|_| "Invalid page image.")?;
    let (w, h) = reader.info().size();
    if !(800..=2048).contains(&w) || !(400..=1280).contains(&h) || bytes.len() > 2_000_000 {
        return Err("Unexpected page dimensions.".into());
    }
    let mut pixels = vec![
        0;
        reader
            .output_buffer_size()
            .filter(|n| *n <= 12_000_000)
            .ok_or("Page too large.")?
    ];
    let frame = reader
        .next_frame(&mut pixels)
        .map_err(|_| "Invalid page pixels.")?;
    let channels = frame.color_type.samples();
    if pixels
        .chunks_exact(channels)
        .filter(|pixel| pixel[..channels] != pixels[..channels])
        .take(400)
        .count()
        < 400
    {
        return Err("This site did not paint readable content without scripts.".into());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn removes_active_markup_and_network_attributes() {
        let dom = Html::parse_document(
            r#"<body onload="bad()"><script>bad()</script><meta http-equiv="refresh" content="0"><iframe src="http://localhost"></iframe><a href="file:///C:/test">visible</a><img src="http://localhost"></body>"#,
        );
        let mut html = String::new();
        passive(
            *dom.select(&Selector::parse("body").unwrap())
                .next()
                .unwrap(),
            &mut html,
            0,
        );
        assert!(html.contains("visible"));
        for value in ["bad()", "refresh", "localhost", "file:", "src="] {
            assert!(!html.contains(value));
        }
    }
    #[test]
    #[cfg(windows)]
    fn isolated_chromium_paints_script_generated_fixture_and_cancels() {
        let lease = Lease::start(None).unwrap();
        let image=capture(r#"<!doctype html><body><script>document.body.style.background='rgb(15,100,200)';document.body.innerHTML='<div style="background:#fff;height:180px;width:300px">Fixture</div>';</script>"#,&lease).unwrap();
        let mut decoder = png::Decoder::new(Cursor::new(&image)).read_info().unwrap();
        let mut buf = vec![0; decoder.output_buffer_size().unwrap()];
        let frame = decoder.next_frame(&mut buf).unwrap();
        assert!(
            buf.chunks_exact(frame.color_type.samples())
                .filter(|p| p[..3] == [15, 100, 200])
                .count()
                > 100000
        );
        let mut fixture_icon = Vec::new();
        {
            let encoder = png::Encoder::new(&mut fixture_icon, 1, 1);
            encoder
                .write_header()
                .unwrap()
                .write_image_data(&[128])
                .unwrap();
        }
        assert!(icon(&fixture_icon)
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert!(icon(b"<svg onload='bad()'>").is_none());
        cancel(&lease.0);
        assert!(capture("cancelled", &lease).is_err());
    }
}
