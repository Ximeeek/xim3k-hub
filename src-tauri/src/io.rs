use reqwest::blocking::Client;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

pub struct HttpBytes {
    pub status: u16,
    pub headers: reqwest::header::HeaderMap,
    pub bytes: Vec<u8>,
}

fn async_http_client() -> Result<reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
        std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .user_agent(concat!(
                    "xim3k-hub/",
                    env!("CARGO_PKG_VERSION"),
                    " (github.com/Ximeeek)"
                ))
                .connect_timeout(Duration::from_secs(20))
                .timeout(Duration::from_secs(180))
                .redirect(reqwest::redirect::Policy::custom(|attempt| {
                    if attempt.previous().len() >= 5 {
                        attempt.error("Too many redirects")
                    } else if attempt.url().scheme() != "https"
                        || !matches!(
                            attempt.url().host_str(),
                            Some(
                                "api.github.com"
                                    | "github.com"
                                    | "codeload.github.com"
                                    | "nodejs.org"
                            )
                        )
                    {
                        attempt.error("Unexpected download redirect")
                    } else {
                        attempt.follow()
                    }
                }))
                .build()
                .map_err(|_| "The installation download client could not be prepared.".into())
        })
        .clone()
}

async fn cancellable<F: std::future::Future>(
    future: F,
    job: &crate::install_jobs::Job,
) -> Result<F::Output, String> {
    let mut future = std::pin::pin!(future);
    loop {
        job.check()?;
        if let Ok(value) = tokio::time::timeout(Duration::from_millis(40), future.as_mut()).await {
            job.check()?;
            return Ok(value);
        }
    }
}

async fn request_async(
    client: reqwest::Client,
    url: &str,
    headers: reqwest::header::HeaderMap,
    max: u64,
    timeout: Duration,
    job: &crate::install_jobs::Job,
    mut progress: impl FnMut(u64, Option<u64>),
) -> Result<HttpBytes, String> {
    let mut response = cancellable(
        client.get(url).headers(headers).timeout(timeout).send(),
        job,
    )
    .await?
    .map_err(|_| {
        "The download source could not be reached. Retry when your connection is ready."
    })?;
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    if !(200..300).contains(&status) {
        job.check()?;
        // Callers inspect status/headers only for errors and cache hits. Never
        // wait for an irrelevant or stalled upstream error response body.
        return Ok(HttpBytes {
            status,
            headers,
            bytes: Vec::new(),
        });
    }
    let total = response.content_length();
    if total.unwrap_or(0) > max {
        return Err("Download exceeds the size limit.".into());
    }
    let mut bytes = Vec::new();
    let mut last_report = Instant::now();
    progress(0, total);
    while let Some(chunk) = cancellable(response.chunk(), job)
        .await?
        .map_err(|_| "The download was interrupted. The current MCP version is preserved.")?
    {
        if (bytes.len() as u64).saturating_add(chunk.len() as u64) > max {
            return Err("Download exceeds the size limit.".into());
        }
        bytes.extend_from_slice(&chunk);
        if last_report.elapsed() >= Duration::from_millis(150) {
            progress(bytes.len() as u64, total);
            last_report = Instant::now();
        }
    }
    job.check()?;
    progress(bytes.len() as u64, total);
    Ok(HttpBytes {
        status,
        headers,
        bytes,
    })
}

pub fn request_bytes(
    client: &Client,
    url: &str,
    headers: reqwest::header::HeaderMap,
    max: u64,
    timeout: Duration,
) -> Result<HttpBytes, String> {
    if let Some(job) = crate::install_jobs::current() {
        return tauri::async_runtime::block_on(request_async(
            async_http_client()?,
            url,
            headers,
            max,
            timeout,
            &job,
            |_, _| {},
        ));
    }
    let mut response = client
        .get(url)
        .headers(headers)
        .timeout(timeout)
        .send()
        .map_err(|_| "The download source could not be reached.")?;
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    if !(200..300).contains(&status) {
        return Ok(HttpBytes {
            status,
            headers,
            bytes: Vec::new(),
        });
    }
    let mut bytes = Vec::new();
    response
        .by_ref()
        .take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "The download was interrupted.")?;
    if bytes.len() as u64 > max {
        return Err("Download exceeds the size limit.".into());
    }
    Ok(HttpBytes {
        status,
        headers,
        bytes,
    })
}

pub fn http_client() -> Result<Client, String> {
    Client::builder()
        .user_agent(concat!(
            "xim3k-hub/",
            env!("CARGO_PKG_VERSION"),
            " (github.com/Ximeeek)"
        ))
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                attempt.error("Too many redirects")
            } else if attempt.url().scheme() != "https"
                || !matches!(
                    attempt.url().host_str(),
                    Some("api.github.com" | "github.com" | "codeload.github.com" | "nodejs.org")
                )
            {
                attempt.error("Unexpected download redirect")
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|e| e.to_string())
}
pub fn download(client: &Client, url: &str, max: u64) -> Result<Vec<u8>, String> {
    download_with_progress(client, url, max, |_, _| {})
}
pub fn download_with_progress(
    client: &Client,
    url: &str,
    max: u64,
    progress: impl FnMut(u64, Option<u64>),
) -> Result<Vec<u8>, String> {
    if let Some(job) = crate::install_jobs::current() {
        let response = tauri::async_runtime::block_on(request_async(
            async_http_client()?,
            url,
            Default::default(),
            max,
            Duration::from_secs(180),
            &job,
            progress,
        ))?;
        if !(200..300).contains(&response.status) {
            return Err(match response.status { 403 | 429 => "Download source rate limit reached. Wait before checking again; the current installation is preserved.".into(), other => format!("Download source returned HTTP {other}.") });
        }
        return Ok(response.bytes);
    }
    let response = client
        .get(url)
        .send()
        .map_err(|e| format!("Cannot reach download source: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        if status.as_u16() == 403 || status.as_u16() == 429 {
            return Err("Download source rate limit reached. Wait before checking again; the current installation is preserved.".into());
        }
        return Err(format!("Download source returned HTTP {status}."));
    }
    let total = response.content_length();
    if total.unwrap_or(0) > max {
        return Err("Download exceeds the size limit.".into());
    }
    collect_download(response, max, total, progress)
}
fn collect_download(
    response: impl Read,
    max: u64,
    total: Option<u64>,
    mut progress: impl FnMut(u64, Option<u64>),
) -> Result<Vec<u8>, String> {
    let mut response = response.take(max.saturating_add(1));
    let mut body = Vec::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut last_report = Instant::now();
    progress(0, total);
    loop {
        let count = response
            .read(&mut buffer)
            .map_err(|e| format!("Download interrupted: {e}"))?;
        if count == 0 {
            break;
        }
        if body.len() as u64 + count as u64 > max {
            return Err("Download exceeds the size limit.".into());
        }
        body.extend_from_slice(&buffer[..count]);
        if last_report.elapsed() >= Duration::from_millis(150) {
            progress(body.len() as u64, total);
            last_report = Instant::now();
        }
    }
    progress(body.len() as u64, total);
    Ok(body)
}
pub fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub fn atomic_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    atomic_write(
        path,
        &serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?,
    )
}
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("Missing storage parent")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temporary = parent.join(format!(".write-{}", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|e| e.to_string())?;
        file.write_all(bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        fs::rename(&temporary, path).map_err(|e| format!("Cannot save state atomically: {e}"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}
pub fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    command
}
pub fn run_process(mut cmd: Command, timeout: Duration) -> Result<String, String> {
    crate::install_jobs::check()?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start the required process: {e}"))?;
    let job = match ProcessJob::attach(&child) {
        Ok(job) => job,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };
    let output = Arc::new(Mutex::new(Vec::<u8>::new()));
    let (done_tx, done_rx) = mpsc::channel();
    let mut readers = 0;
    for mut pipe in [
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    ]
    .into_iter()
    .flatten()
    {
        readers += 1;
        let shared = output.clone();
        let done = done_tx.clone();
        thread::spawn(move || {
            let mut buf = [0; 8192];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if let Ok(mut target) = shared.lock() {
                    target.extend_from_slice(&buf[..n]);
                    if target.len() > 64000 {
                        let count = target.len() - 64000;
                        target.drain(..count);
                    }
                }
            }
            let _ = done.send(());
        });
    }
    let started = Instant::now();
    let status = loop {
        if let Err(error) = crate::install_jobs::check() {
            // Closing this owned job kills its descendants; no user AI process
            // is selected by image name or an externally supplied PID.
            drop(job);
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(e) => {
                drop(job);
                let _ = child.kill();
                let _ = child.wait();
                return Err(e.to_string());
            }
        }
        if started.elapsed() > timeout {
            drop(job);
            let _ = child.kill();
            let _ = child.wait();
            return Err(
                "Installation step exceeded its time budget. The current version is preserved."
                    .into(),
            );
        }
        thread::sleep(Duration::from_millis(100));
    };
    // Closing the job/group kills grandchildren retaining inherited stdout/stderr.
    drop(job);
    let drain_deadline = (started + timeout).min(Instant::now() + Duration::from_secs(3));
    for _ in 0..readers {
        let remaining = drain_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || done_rx.recv_timeout(remaining).is_err() {
            return Err("Installation output did not close within its deadline; the version was not activated.".into());
        }
    }
    let bytes = output.lock().map_err(|_| "Process output lock failed")?;
    let text = String::from_utf8_lossy(&bytes).to_string();
    if !status.success() {
        return Err(format!(
            "Installation process failed ({status}). Process output is withheld because it can contain credentials or private paths. The current version is preserved."
        ));
    }
    Ok(text)
}
pub struct ProcessJob {
    #[cfg(windows)]
    handle: windows_sys::Win32::Foundation::HANDLE,
    #[cfg(unix)]
    pid: u32,
}
impl ProcessJob {
    pub fn attach(child: &Child) -> Result<Self, String> {
        #[cfg(windows)]
        unsafe {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::{Foundation::CloseHandle, System::JobObjects::*};
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err("Could not create an isolated installation process job.".into());
            }
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                std::mem::size_of_val(&limits) as u32,
            ) == 0
                || AssignProcessToJobObject(handle, child.as_raw_handle() as _) == 0
            {
                CloseHandle(handle);
                return Err(format!(
                    "Could not isolate installation subprocesses: {}",
                    std::io::Error::last_os_error()
                ));
            }
            Ok(Self { handle })
        }
        #[cfg(unix)]
        {
            Ok(Self { pid: child.id() })
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = child;
            Ok(Self {})
        }
    }
}
// SAFETY: the job HANDLE is only closed on drop; Win32 handles may be used from any thread.
#[cfg(windows)]
unsafe impl Send for ProcessJob {}
impl Drop for ProcessJob {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.handle);
        }
        #[cfg(unix)]
        unsafe {
            if self.pid > 0 {
                libc::kill(-(self.pid as i32), libc::SIGKILL);
            }
        }
    }
}

fn safe_zip_component(value: &str) -> bool {
    if value.is_empty()
        || value == "."
        || value == ".."
        || value.contains(':')
        || value.contains('\\')
        || value.ends_with('.')
        || value.ends_with(' ')
        || value.chars().any(|c| c.is_control())
    {
        return false;
    }
    let stem = value.split('.').next().unwrap_or("").to_ascii_uppercase();
    !matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}
/// Bound cancellation latency inside a large compressed archive entry as well
/// as between files. Filesystem writes themselves retain the OS's semantics.
pub struct CancellableRead<R>(pub R);
impl<R: Read> Read for CancellableRead<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        crate::install_jobs::check().map_err(std::io::Error::other)?;
        self.0.read(buffer)
    }
}
pub fn extract_zip(
    bytes: &[u8],
    destination: &Path,
    strip_root: bool,
    max_size: u64,
) -> Result<(), String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))
        .map_err(|e| format!("Invalid download archive: {e}"))?;
    if archive.len() > 50000 {
        return Err("Archive contains too many files.".into());
    }
    let mut total = 0u64;
    let mut root = None;
    for i in 0..archive.len() {
        crate::install_jobs::check()?;
        let file = archive.by_index(i).map_err(|e| e.to_string())?;
        if file
            .unix_mode()
            .map(|m| m & 0o170000 == 0o120000)
            .unwrap_or(false)
        {
            return Err("Archive symlinks are not supported.".into());
        }
        let name = file.name().trim_end_matches('/').to_owned();
        let parts = name.split('/').collect::<Vec<_>>();
        if parts.iter().any(|p| !safe_zip_component(p)) {
            return Err("Archive contains an unsafe file path.".into());
        }
        if strip_root {
            match &root {
                None => root = parts.first().map(|p| p.to_string()),
                Some(r) if parts.first().copied() != Some(r.as_str()) => {
                    return Err("Archive contains multiple source roots.".into())
                }
                _ => {}
            }
        }
        let relative: PathBuf = parts.iter().skip(if strip_root { 1 } else { 0 }).collect();
        if relative.as_os_str().is_empty() {
            continue;
        }
        total = total
            .checked_add(file.size())
            .ok_or("Archive size overflow")?;
        if total > max_size {
            return Err("Expanded archive exceeds the size limit.".into());
        }
        let target = destination.join(relative);
        if file.is_dir() {
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            continue;
        }
        fs::create_dir_all(target.parent().ok_or("Invalid archive parent")?)
            .map_err(|e| e.to_string())?;
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|e| format!("Archive contains duplicate or invalid path: {e}"))?;
        let written = std::io::copy(&mut CancellableRead(file.take(max_size + 1)), &mut output)
            .map_err(|e| e.to_string())?;
        if written > max_size {
            return Err("Archive entry exceeds size limit.".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(
                &target,
                fs::Permissions::from_mode(if name.ends_with("/node") {
                    0o755
                } else {
                    0o644
                }),
            )
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
pub fn locked_file(path: &Path, exclusive: bool) -> Result<File, String> {
    fs::create_dir_all(path.parent().ok_or("Missing lock parent")?).map_err(|e| e.to_string())?;
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    let result = if exclusive {
        fs2::FileExt::try_lock_exclusive(&file)
    } else {
        fs2::FileExt::try_lock_shared(&file)
    };
    result.map_err(|_|"Another operation or MCP process is using this installation. Try again when it finishes.".to_string())?;
    Ok(file)
}

/// Wait only for short, serialized metadata commits or shared provisioning.
/// Package/session locks still use `locked_file` so duplicate operations fail fast.
pub fn locked_file_wait(path: &Path, exclusive: bool, timeout: Duration) -> Result<File, String> {
    fs::create_dir_all(path.parent().ok_or("Missing lock parent")?).map_err(|e| e.to_string())?;
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    let started = Instant::now();
    loop {
        crate::install_jobs::check()?;
        let result = if exclusive {
            fs2::FileExt::try_lock_exclusive(&file)
        } else {
            fs2::FileExt::try_lock_shared(&file)
        };
        match result {
            Ok(()) => return Ok(file),
            Err(error)
                if error.kind() != std::io::ErrorKind::WouldBlock
                    && error.raw_os_error() != fs2::lock_contended_error().raw_os_error() =>
            {
                return Err(format!("Cannot acquire the hub storage lock: {error}"));
            }
            Err(_) if started.elapsed() >= timeout => {
                return Err(
                    "Hub storage is still busy. Retry after the current operation finishes.".into(),
                );
            }
            Err(_) => thread::sleep(Duration::from_millis(10)),
        }
    }
}

pub fn retry_after(headers: &reqwest::header::HeaderMap) -> Option<std::time::Duration> {
    let value = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    match value.parse::<u64>() {
        Ok(seconds) => Some(std::time::Duration::from_secs(seconds)),
        Err(_) => Some(
            httpdate::parse_http_date(value)
                .ok()?
                .duration_since(std::time::SystemTime::now())
                .unwrap_or_default(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn metadata_errors_never_wait_for_a_stalled_error_body() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (stop_tx, stop_rx) = mpsc::channel();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut request = [0; 8192];
            assert!(stream.read(&mut request).unwrap() > 0);
            stream
                .write_all(
                    b"HTTP/1.1 403 Forbidden\r\nContent-Length: 4000\r\nRetry-After: 180\r\n\r\n",
                )
                .unwrap();
            let _ = stop_rx.recv_timeout(Duration::from_secs(3));
        });
        let result = request_bytes(
            &http_client().unwrap(),
            &url,
            Default::default(),
            1024,
            Duration::from_millis(500),
        )
        .unwrap();
        assert_eq!(result.status, 403);
        assert!(result.bytes.is_empty());
        assert_eq!(result.headers["retry-after"], "180");
        stop_tx.send(()).unwrap();
        server.join().unwrap();
    }

    #[test]
    fn metadata_success_body_has_its_own_bounded_timeout() {
        let (url, ready, stop, server) = local_http_stall(true);
        let request = thread::spawn(move || {
            request_bytes(
                &http_client().unwrap(),
                &url,
                Default::default(),
                1024,
                Duration::from_millis(200),
            )
        });
        ready.recv_timeout(Duration::from_secs(3)).unwrap();
        assert!(request
            .join()
            .unwrap()
            .err()
            .unwrap()
            .contains("interrupted"));
        stop.send(()).unwrap();
        server.join().unwrap();
    }
    fn local_http_stall(
        body: bool,
    ) -> (
        String,
        mpsc::Receiver<()>,
        mpsc::Sender<()>,
        thread::JoinHandle<()>,
    ) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (ready_tx, ready_rx) = mpsc::channel();
        let (stop_tx, stop_rx) = mpsc::channel();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut request = [0; 8192];
            let _ = stream.read(&mut request).unwrap();
            if body {
                stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 200\r\n\r\nx")
                    .unwrap();
            }
            ready_tx.send(()).unwrap();
            let _ = stop_rx.recv_timeout(Duration::from_secs(10));
        });
        (url, ready_rx, stop_tx, server)
    }
    #[test]
    fn cancellation_interrupts_stalled_headers_and_body_without_waiting_for_timeout() {
        for body in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let jobs = crate::install_jobs::InstallJobs::default();
            let guard = jobs.begin("reddit", root.path()).unwrap();
            let (url, ready, stop, server) = local_http_stall(body);
            let job = guard.job.clone();
            let download = thread::spawn(move || {
                tauri::async_runtime::block_on(request_async(
                    reqwest::Client::new(),
                    &url,
                    Default::default(),
                    1024,
                    Duration::from_secs(180),
                    &job,
                    |_, _| {},
                ))
            });
            ready.recv_timeout(Duration::from_secs(3)).unwrap();
            let started = Instant::now();
            assert!(
                jobs.cancel("reddit", &guard.job.operation_id)
                    .unwrap()
                    .accepted
            );
            assert_eq!(
                download.join().unwrap().err().unwrap(),
                crate::install_jobs::CANCELLED
            );
            assert!(started.elapsed() < Duration::from_secs(2));
            stop.send(()).unwrap();
            server.join().unwrap();
        }
    }
    #[test]
    fn parallel_http_transfers_continue_when_one_generation_is_cancelled() {
        let root = tempfile::tempdir().unwrap();
        let jobs = crate::install_jobs::InstallJobs::default();
        let blocked = jobs.begin("reddit", root.path()).unwrap();
        let peer = jobs.begin("elhacker", root.path()).unwrap();
        let lane_a = crate::install_jobs::heavy_lane(root.path(), || {}).unwrap();
        let lane_b = crate::install_jobs::heavy_lane(root.path(), || {}).unwrap();
        let (url, ready, stop, server) = local_http_stall(true);
        let job = blocked.job.clone();
        let transfer = thread::spawn(move || {
            tauri::async_runtime::block_on(request_async(
                reqwest::Client::new(),
                &url,
                Default::default(),
                1024,
                Duration::from_secs(180),
                &job,
                |_, _| {},
            ))
        });
        ready.recv_timeout(Duration::from_secs(3)).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let peer_server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buffer = [0; 8192];
            assert!(stream.read(&mut buffer).unwrap() > 0);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\npeer")
                .unwrap();
        });
        assert!(
            jobs.cancel("reddit", &blocked.job.operation_id)
                .unwrap()
                .accepted
        );
        let result = tauri::async_runtime::block_on(request_async(
            reqwest::Client::new(),
            &url,
            Default::default(),
            1024,
            Duration::from_secs(180),
            &peer.job,
            |_, _| {},
        ))
        .unwrap();
        assert_eq!(result.bytes, b"peer");
        assert_eq!(
            transfer.join().unwrap().err().unwrap(),
            crate::install_jobs::CANCELLED
        );
        assert!(peer.job.check().is_ok());
        stop.send(()).unwrap();
        server.join().unwrap();
        peer_server.join().unwrap();
        drop((lane_a, lane_b));
    }
    #[test]
    fn cancellation_while_waiting_for_shared_runtime_lock_preserves_owner() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("runtime/setup.lock");
        let owner = locked_file(&path, true).unwrap();
        let jobs = crate::install_jobs::InstallJobs::default();
        let registry = jobs.clone();
        let directory = root.path().to_owned();
        let lock = path.clone();
        let (tx, rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            let guard = registry.begin("reddit", &directory).unwrap();
            tx.send(guard.job.operation_id.clone()).unwrap();
            locked_file_wait(&lock, true, Duration::from_secs(60))
        });
        let token = rx.recv_timeout(Duration::from_secs(3)).unwrap();
        jobs.cancel("reddit", &token).unwrap();
        assert_eq!(
            worker.join().unwrap().unwrap_err(),
            crate::install_jobs::CANCELLED
        );
        assert!(locked_file(&path, true).is_err());
        drop(owner);
        assert!(locked_file(&path, true).is_ok());
    }
    #[test]
    fn cancelling_owned_process_reaps_descendants_and_leaves_peer_running() {
        let root = tempfile::tempdir().unwrap();
        let marker = root.path().join("child-ready");
        let script = root.path().join("owned.cjs");
        fs::write(&script, "require('node:child_process').spawn(process.execPath,['-e',`require('fs').writeFileSync(process.argv[1],'ready'); setInterval(()=>require('fs').appendFileSync(process.argv[1],'.'),30)`,process.argv[2]],{stdio:'inherit'});setInterval(()=>{},1000);").unwrap();
        let mut peer = command("node")
            .args(["-e", "setInterval(()=>{},1000)"])
            .spawn()
            .unwrap();
        let peer_job = ProcessJob::attach(&peer).unwrap();
        let jobs = crate::install_jobs::InstallJobs::default();
        let registry = jobs.clone();
        let directory = root.path().to_owned();
        let file = marker.clone();
        let (tx, rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            let guard = registry.begin("reddit", &directory).unwrap();
            tx.send(guard.job.operation_id.clone()).unwrap();
            let mut node = command("node");
            node.arg(script).arg(file);
            run_process(node, Duration::from_secs(60))
        });
        let token = rx.recv_timeout(Duration::from_secs(3)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !marker.exists() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(marker.exists());
        let started = Instant::now();
        jobs.cancel("reddit", &token).unwrap();
        assert_eq!(
            worker.join().unwrap().unwrap_err(),
            crate::install_jobs::CANCELLED
        );
        assert!(started.elapsed() < Duration::from_secs(3));
        let after = fs::read(&marker).unwrap();
        thread::sleep(Duration::from_millis(160));
        assert_eq!(fs::read(&marker).unwrap(), after);
        assert!(peer.try_wait().unwrap().is_none());
        drop(peer_job);
        let _ = peer.kill();
        peer.wait().unwrap();
    }
    #[test]
    fn streamed_download_reports_actual_bytes_and_enforces_size_limit() {
        let mut reports = Vec::new();
        let bytes = collect_download(&b"verified bytes"[..], 100, Some(14), |bytes, total| {
            reports.push((bytes, total));
        })
        .unwrap();
        assert_eq!(bytes, b"verified bytes");
        assert_eq!(reports.first(), Some(&(0, Some(14))));
        assert_eq!(reports.last(), Some(&(14, Some(14))));
        assert!(collect_download(&b"too many bytes"[..], 3, None, |_, _| {}).is_err());
    }

    #[test]
    fn metadata_writer_waits_for_short_commit_then_succeeds() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("metadata.lock");
        let first = locked_file(&path, true).unwrap();
        let second_path = path.clone();
        let ready = Arc::new(std::sync::Barrier::new(2));
        let thread_ready = ready.clone();
        let writer = thread::spawn(move || {
            thread_ready.wait();
            locked_file_wait(&second_path, true, Duration::from_secs(2))
        });
        ready.wait();
        thread::sleep(Duration::from_millis(30));
        drop(first);
        assert!(writer.join().unwrap().is_ok());
    }

    #[test]
    fn metadata_lock_wait_has_a_deadline() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("metadata.lock");
        let _first = locked_file(&path, true).unwrap();
        let started = Instant::now();
        assert!(locked_file_wait(&path, true, Duration::from_millis(30)).is_err());
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn failed_process_never_exposes_stdout_or_stderr() {
        let mut node = command("node");
        node.args(["-e", "console.log('private-stdout-canary'); console.error('private-stderr-canary'); process.exit(7);"]);
        let error = run_process(node, Duration::from_secs(10)).unwrap_err();
        assert!(error.contains("failed"));
        assert!(error.contains("withheld"));
        assert!(!error.contains("canary"));
    }
    #[test]
    fn atomic_replaces_existing() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("state.json");
        atomic_write(&p, b"old").unwrap();
        atomic_write(&p, b"new").unwrap();
        assert_eq!(fs::read(p).unwrap(), b"new");
    }
    #[test]
    fn archive_rejects_windows_devices() {
        for p in ["..", "a:b", "a\\b", "CON", "nul.txt", "bad.", "bad "] {
            assert!(!safe_zip_component(p), "{p}");
        }
        assert!(safe_zip_component("package-lock.json"));
    }
    #[test]
    fn lock_excludes_second_writer() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("lock");
        let _a = locked_file(&p, true).unwrap();
        assert!(locked_file(&p, true).is_err());
    }
    #[test]
    fn digest_matches_known_vector() {
        assert_eq!(
            sha256(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
    #[test]
    fn descendant_cannot_hold_output_pipe_after_parent_exit() {
        let mut node = command("node");
        node.args(["-e", "require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'}).unref();"]);
        let start = Instant::now();
        run_process(node, Duration::from_secs(10)).unwrap();
        assert!(start.elapsed() < Duration::from_secs(5));
    }
}
