//! Public Git ref discovery does not consume GitHub's REST API quota. The API
//! is a bounded fallback only; neither transport reads credentials from the PC.
use crate::{catalog, io, manager::RemoteRevision};
use reqwest::{
    blocking::Client,
    header::{HeaderMap, HeaderValue, ACCEPT, ETAG, IF_NONE_MATCH},
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Read,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const FRESH_SECONDS: u64 = 5 * 60;
const FAILURE_SECONDS: u64 = 60;
const MAX_BACKOFF: u64 = 24 * 60 * 60;
const MAX_METADATA: u64 = 2 * 1024 * 1024;
const MAX_CACHE: u64 = 16 * 1024;
const GIT_TYPE: &str = "application/x-git-upload-pack-advertisement";

#[derive(Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Cached {
    revision: Option<RemoteRevision>,
    checked_at: u64,
    retry_at: u64,
    error: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct ApiCooldown {
    retry_at: u64,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn read_cache<T: serde::de::DeserializeOwned + Default>(path: &Path) -> T {
    let read = || -> Option<T> {
        let file = fs::File::open(path).ok()?;
        let mut bytes = Vec::new();
        file.take(MAX_CACHE + 1).read_to_end(&mut bytes).ok()?;
        (bytes.len() as u64 <= MAX_CACHE)
            .then(|| serde_json::from_slice(&bytes).ok())
            .flatten()
    };
    read().unwrap_or_default()
}

fn valid_revision(revision: &RemoteRevision) -> bool {
    catalog::valid_commit(&revision.commit)
        && !revision.commit.bytes().all(|byte| byte == b'0')
        && revision
            .etag
            .as_ref()
            .is_none_or(|tag| tag.len() <= 1024 && HeaderValue::from_str(tag).is_ok())
}

fn remaining(retry_at: u64, time: u64) -> Option<u64> {
    retry_at
        .checked_sub(time)
        .filter(|seconds| (1..=MAX_BACKOFF).contains(seconds))
}

fn cooldown_message(seconds: u64) -> String {
    format!("GitHub temporarily limited update checks. Retry in {} minute(s). Installed MCPs keep working.", seconds.div_ceil(60))
}

/// Parses the length-delimited Git protocol v0 advertisement. Never accepts HEAD
/// or a tag in place of the exact main branch, nor partially parsed responses.
fn git_main(bytes: &[u8]) -> Result<String, String> {
    let invalid = || "GitHub returned invalid Git reference metadata.".to_string();
    let mut offset = 0;
    let mut packets = 0;
    let mut commit = None;
    let mut finished = false;
    while offset < bytes.len() {
        let prefix = bytes.get(offset..offset + 4).ok_or_else(invalid)?;
        if !prefix.iter().all(u8::is_ascii_hexdigit) {
            return Err(invalid());
        }
        let length = usize::from_str_radix(std::str::from_utf8(prefix).map_err(|_| invalid())?, 16)
            .map_err(|_| invalid())?;
        offset += 4;
        if length == 0 {
            if packets == 1 && !finished {
                finished = true;
                continue;
            }
            if !finished || offset != bytes.len() {
                return Err(invalid());
            }
            return commit
                .ok_or_else(|| "The repository main branch was not found on GitHub.".into());
        }
        if !(4..=65520).contains(&length) {
            return Err(invalid());
        }
        let payload = bytes.get(offset..offset + length - 4).ok_or_else(invalid)?;
        offset += length - 4;
        if packets == 0 {
            if payload != b"# service=git-upload-pack\n" {
                return Err(invalid());
            }
        } else {
            if !finished {
                return Err(invalid());
            }
            let line = std::str::from_utf8(payload).map_err(|_| invalid())?;
            let line = line.strip_suffix('\n').ok_or_else(invalid)?;
            let reference = line.split('\0').next().ok_or_else(invalid)?;
            let (sha, name) = reference.split_once(' ').ok_or_else(invalid)?;
            if !catalog::valid_commit(sha) {
                return Err(invalid());
            }
            if name == "refs/heads/main" {
                if commit.is_some() || sha.bytes().all(|byte| byte == b'0') {
                    return Err(invalid());
                }
                commit = Some(sha.to_ascii_lowercase());
            }
        }
        packets += 1;
    }
    Err(invalid())
}

fn retry_time(headers: &HeaderMap, time: u64) -> u64 {
    let number = |key| {
        headers
            .get(key)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
    };
    // GitHub sends Retry-After in seconds and X-RateLimit-Reset as a Unix time.
    let after = number("retry-after").map(|seconds| time.saturating_add(seconds));
    let reset = number("x-ratelimit-reset");
    after
        .into_iter()
        .chain(reset)
        .max()
        .unwrap_or(time.saturating_add(FAILURE_SECONDS))
        .clamp(
            time.saturating_add(FAILURE_SECONDS),
            time.saturating_add(MAX_BACKOFF),
        )
}

pub fn resolve(
    root: &Path,
    client: &Client,
    entry: &catalog::CatalogEntry,
    prior: Option<&RemoteRevision>,
) -> Result<RemoteRevision, String> {
    resolve_with(root, entry, prior, now, |url, headers| {
        io::request_bytes(client, url, headers, MAX_METADATA, Duration::from_secs(20))
    })
}

fn resolve_with(
    root: &Path,
    entry: &catalog::CatalogEntry,
    prior: Option<&RemoteRevision>,
    clock: impl Fn() -> u64,
    mut request: impl FnMut(&str, HeaderMap) -> Result<io::HttpBytes, String>,
) -> Result<RemoteRevision, String> {
    let _lock = io::locked_file_wait(
        &root
            .join("locks/repositories")
            .join(format!("{}.lock", entry.id)),
        true,
        Duration::from_secs(50),
    )?;
    let path = root
        .join("repository-cache")
        .join(format!("{}.json", entry.id));
    let mut cache: Cached = read_cache(&path);
    cache.revision = cache.revision.filter(valid_revision);
    let time = clock();
    if cache.checked_at <= time && time - cache.checked_at < FRESH_SECONDS {
        if let Some(revision) = cache.revision.as_ref() {
            return Ok(revision.clone());
        }
    }
    if let Some(seconds) = remaining(cache.retry_at, time) {
        return Err(cache.error.unwrap_or_else(|| cooldown_message(seconds)));
    }
    crate::install_jobs::check()?;
    let outcome = (|| {
        let url = format!(
            "https://github.com/Ximeeek/{}.git/info/refs?service=git-upload-pack",
            entry.repo
        );
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static(GIT_TYPE));
        let git = request(&url, headers).and_then(|response| {
            if response.status != 200
                || !response
                    .headers
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok())
                    .is_some_and(|value| value.split(';').next() == Some(GIT_TYPE))
            {
                return Err("The Git reference endpoint is unavailable.".to_string());
            }
            git_main(&response.bytes).map(|commit| RemoteRevision { commit, etag: None })
        });
        crate::install_jobs::check()?;
        if let Ok(revision) = git {
            return Ok(revision);
        }

        // Serialize only the fallback so one exhausted shared API quota cannot
        // cause a separate API request for every repository or concurrent job.
        let _api_lock = io::locked_file_wait(
            &root.join("locks/repository-api.lock"),
            true,
            Duration::from_secs(25),
        )?;
        let cooldown_path = root.join("repository-cache/api-cooldown.json");
        let cooldown: ApiCooldown = read_cache(&cooldown_path);
        if let Some(seconds) = remaining(cooldown.retry_at, clock()) {
            return Err(cooldown_message(seconds));
        }
        let prior = cache
            .revision
            .as_ref()
            .or(prior)
            .filter(|revision| valid_revision(revision));
        let mut headers = HeaderMap::new();
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("application/vnd.github+json"),
        );
        if let Some(etag) = prior.and_then(|revision| revision.etag.as_ref()) {
            headers.insert(
                IF_NONE_MATCH,
                HeaderValue::from_str(etag)
                    .map_err(|_| "Saved GitHub cache metadata is invalid.")?,
            );
        }
        let response = request(
            &format!(
                "https://api.github.com/repos/Ximeeek/{}/commits/main",
                entry.repo
            ),
            headers,
        )?;
        crate::install_jobs::check()?;
        // A conditional cache hit can also spend the final API request.
        if matches!(response.status, 200 | 304)
            && response
                .headers
                .get("x-ratelimit-remaining")
                .is_some_and(|v| v == "0")
        {
            io::atomic_json(
                &cooldown_path,
                &ApiCooldown {
                    retry_at: retry_time(&response.headers, clock()),
                },
            )?;
        }
        if response.status == 304 {
            return prior
                .filter(|revision| revision.etag.is_some())
                .cloned()
                .ok_or_else(|| "GitHub returned a cache hit without a cached revision.".into());
        }
        if response.status == 403 || response.status == 429 {
            let retry_at = retry_time(&response.headers, clock());
            io::atomic_json(&cooldown_path, &ApiCooldown { retry_at })?;
            if response.status == 429
                || response
                    .headers
                    .get("x-ratelimit-remaining")
                    .is_some_and(|v| v == "0")
                || response.headers.contains_key("retry-after")
            {
                return Err(cooldown_message(retry_at.saturating_sub(clock())));
            }
            return Err("GitHub denied public repository access. Check your network or retry later. Installed MCPs keep working.".into());
        }
        if response.status != 200 {
            return Err(if response.status == 404 {
                "The repository or its main branch was not found on GitHub.".into()
            } else {
                format!(
                    "GitHub update checks are unavailable (HTTP {}). Installed MCPs keep working.",
                    response.status
                )
            });
        }
        let info: serde_json::Value = serde_json::from_slice(&response.bytes)
            .map_err(|_| "GitHub returned invalid commit metadata.")?;
        let commit = info
            .get("sha")
            .and_then(serde_json::Value::as_str)
            .filter(|sha| catalog::valid_commit(sha) && !sha.bytes().all(|byte| byte == b'0'))
            .ok_or("GitHub returned an invalid revision identifier.")?
            .to_ascii_lowercase();
        let etag = response
            .headers
            .get(ETAG)
            .and_then(|value| value.to_str().ok())
            .filter(|value| value.len() <= 1024)
            .map(str::to_owned);
        Ok(RemoteRevision { commit, etag })
    })();
    crate::install_jobs::check()?;
    match &outcome {
        Ok(revision) => {
            cache.revision = Some(revision.clone());
            cache.checked_at = clock();
            cache.retry_at = 0;
            cache.error = None;
        }
        Err(error) => {
            cache.retry_at = clock().saturating_add(FAILURE_SECONDS);
            cache.error = Some(error.clone());
        }
    }
    io::atomic_json(&path, &cache)?;
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    fn packet(text: &str) -> String {
        format!("{:04x}{text}", text.len() + 4)
    }
    fn advertisement(sha: &str) -> Vec<u8> {
        format!(
            "{}0000{}{}0000",
            packet("# service=git-upload-pack\n"),
            packet(&format!(
                "{} HEAD\0symref=HEAD:refs/heads/other\n",
                "b".repeat(40)
            )),
            packet(&format!("{sha} refs/heads/main\n"))
        )
        .into_bytes()
    }
    fn git(sha: &str) -> io::HttpBytes {
        let mut headers = HeaderMap::new();
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            HeaderValue::from_static(GIT_TYPE),
        );
        io::HttpBytes {
            status: 200,
            headers,
            bytes: advertisement(sha),
        }
    }
    fn response(status: u16) -> io::HttpBytes {
        io::HttpBytes {
            status,
            headers: HeaderMap::new(),
            bytes: Vec::new(),
        }
    }
    fn entry() -> catalog::CatalogEntry {
        catalog::entry("stackoverflow").unwrap()
    }

    #[test]
    fn exact_main_branch_is_required_and_framing_is_checked() {
        let valid = advertisement(&"a".repeat(40));
        assert_eq!(git_main(&valid).unwrap(), "a".repeat(40));
        for bytes in [
            valid[..valid.len() - 4].to_vec(),
            [valid.clone(), b"extra".to_vec()].concat(),
            b"<html>login</html>".to_vec(),
            advertisement(&"z".repeat(40)),
            advertisement(&"0".repeat(40)),
            valid[..valid.len() - 3].to_vec(),
            format!(
                "{}0000{}0000",
                packet("# service=git-upload-pack\n"),
                packet(&format!("{} HEAD\n", "a".repeat(40)))
            )
            .into_bytes(),
        ] {
            assert!(git_main(&bytes).is_err());
        }
        let duplicate = format!(
            "{}0000{}{}0000",
            packet("# service=git-upload-pack\n"),
            packet(&format!("{} refs/heads/main\n", "a".repeat(40))),
            packet(&format!("{} refs/heads/main\n", "b".repeat(40)))
        );
        assert!(git_main(duplicate.as_bytes()).is_err());
    }

    #[test]
    fn fresh_disk_cache_survives_reopen_and_expiry_checks_again() {
        let root = tempfile::tempdir().unwrap();
        let mut calls = 0;
        let revision = resolve_with(
            root.path(),
            &entry(),
            None,
            || 1000,
            |url, _| {
                assert!(url.starts_with("https://github.com/"));
                calls += 1;
                Ok(git(&"a".repeat(40)))
            },
        )
        .unwrap();
        assert_eq!(calls, 1);
        assert_eq!(
            resolve_with(
                root.path(),
                &entry(),
                None,
                || 1299,
                |_, _| panic!("fresh cache requested network")
            )
            .unwrap(),
            revision
        );
        assert_eq!(
            resolve_with(
                root.path(),
                &entry(),
                None,
                || 1300,
                |_, _| Ok(git(&"c".repeat(40)))
            )
            .unwrap()
            .commit,
            "c".repeat(40)
        );
    }

    #[test]
    fn shared_api_backoff_persists_but_never_blocks_git() {
        let root = tempfile::tempdir().unwrap();
        let mut calls = 0;
        let first = resolve_with(
            root.path(),
            &entry(),
            None,
            || 1000,
            |url, _| {
                calls += 1;
                if url.contains("api.github.com") {
                    let mut r = response(403);
                    r.headers
                        .insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
                    r.headers
                        .insert("x-ratelimit-reset", HeaderValue::from_static("4600"));
                    Ok(r)
                } else {
                    Ok(response(503))
                }
            },
        )
        .unwrap_err();
        assert!(first.contains("60 minute"));
        assert_eq!(calls, 2);
        assert!(resolve_with(
            root.path(),
            &entry(),
            None,
            || 1001,
            |_, _| panic!("reopen ignored backoff")
        )
        .is_err());
        assert!(resolve_with(
            root.path(),
            &entry(),
            None,
            || 1060,
            |url, _| {
                assert!(!url.contains("api.github.com"));
                Ok(git(&"a".repeat(40)))
            }
        )
        .is_ok());
        assert!(resolve_with(
            root.path(),
            &catalog::entry("reddit").unwrap(),
            None,
            || 1001,
            |url, _| {
                assert!(!url.contains("api.github.com"));
                Ok(response(503))
            }
        )
        .is_err());
        assert!(resolve_with(
            root.path(),
            &catalog::entry("underc0de").unwrap(),
            None,
            || 1001,
            |url, _| {
                assert!(!url.contains("api.github.com"));
                Ok(git(&"a".repeat(40)))
            }
        )
        .is_ok());
        assert!(resolve_with(
            root.path(),
            &entry(),
            None,
            || 4600,
            |url, _| {
                if url.contains("api.github.com") {
                    Ok(io::HttpBytes {
                        bytes: format!("{{\"sha\":\"{}\"}}", "c".repeat(40)).into_bytes(),
                        ..response(200)
                    })
                } else {
                    Ok(response(503))
                }
            }
        )
        .is_ok());
    }

    #[test]
    fn api_fallback_and_conditional_cache_are_validated() {
        let root = tempfile::tempdir().unwrap();
        let prior = RemoteRevision {
            commit: "a".repeat(40),
            etag: Some("\"fixture\"".into()),
        };
        assert_eq!(
            resolve_with(
                root.path(),
                &entry(),
                Some(&prior),
                || 1000,
                |url, headers| {
                    if url.contains("api.github.com") {
                        assert_eq!(headers[IF_NONE_MATCH], "\"fixture\"");
                        Ok(response(304))
                    } else {
                        Ok(response(503))
                    }
                }
            )
            .unwrap(),
            prior
        );
        let empty = tempfile::tempdir().unwrap();
        assert!(resolve_with(
            empty.path(),
            &entry(),
            None,
            || 1000,
            |url, _| Ok(response(if url.contains("api.github.com") {
                304
            } else {
                503
            }))
        )
        .unwrap_err()
        .contains("without a cached"));
    }

    #[test]
    fn failures_keep_old_revision_without_pretending_it_is_fresh() {
        let root = tempfile::tempdir().unwrap();
        resolve_with(
            root.path(),
            &entry(),
            None,
            || 1000,
            |_, _| Ok(git(&"a".repeat(40))),
        )
        .unwrap();
        assert!(resolve_with(
            root.path(),
            &entry(),
            None,
            || 1300,
            |_, _| Err("The download source could not be reached.".into())
        )
        .is_err());
        let cache: Cached = read_cache(&root.path().join("repository-cache/stackoverflow.json"));
        assert_eq!(cache.checked_at, 1000);
        assert_eq!(cache.revision.unwrap().commit, "a".repeat(40));
        assert!(resolve_with(
            root.path(),
            &entry(),
            None,
            || 1301,
            |_, _| panic!("negative cache ignored")
        )
        .is_err());
        assert_eq!(
            resolve_with(
                root.path(),
                &entry(),
                None,
                || 1360,
                |_, _| Ok(git(&"b".repeat(40)))
            )
            .unwrap()
            .commit,
            "b".repeat(40)
        );
    }

    #[test]
    fn retry_headers_are_bounded_and_denial_is_not_mislabeled() {
        let mut headers = HeaderMap::new();
        headers.insert("retry-after", HeaderValue::from_static("180"));
        headers.insert("x-ratelimit-reset", HeaderValue::from_static("1400"));
        assert_eq!(retry_time(&headers, 1000), 1400);
        headers.insert(
            "retry-after",
            HeaderValue::from_static("18446744073709551615"),
        );
        assert_eq!(retry_time(&headers, 1000), 1000 + MAX_BACKOFF);
        headers.insert("retry-after", HeaderValue::from_static("invalid"));
        headers.insert("x-ratelimit-reset", HeaderValue::from_static("1"));
        assert_eq!(retry_time(&headers, 1000), 1060);
        let root = tempfile::tempdir().unwrap();
        assert!(resolve_with(
            root.path(),
            &entry(),
            None,
            || 1000,
            |url, _| Ok(response(if url.contains("api.github.com") {
                403
            } else {
                503
            }))
        )
        .unwrap_err()
        .contains("denied public"));
    }

    #[test]
    fn malformed_cache_and_metadata_never_activate_arbitrary_revisions() {
        for body in ["{}", "{\"sha\":\"main\"}", "<html>blocked</html>"] {
            let root = tempfile::tempdir().unwrap();
            io::atomic_write(
                &root.path().join("repository-cache/stackoverflow.json"),
                &vec![b'x'; MAX_CACHE as usize + 1],
            )
            .unwrap();
            assert!(resolve_with(
                root.path(),
                &entry(),
                None,
                || 1000,
                |url, _| {
                    if url.contains("api.github.com") {
                        Ok(io::HttpBytes {
                            bytes: body.as_bytes().to_vec(),
                            ..response(200)
                        })
                    } else {
                        Ok(response(503))
                    }
                }
            )
            .is_err());
        }
        let root = tempfile::tempdir().unwrap();
        io::atomic_json(
            &root.path().join("repository-cache/stackoverflow.json"),
            &Cached {
                revision: Some(RemoteRevision {
                    commit: "main".into(),
                    etag: None,
                }),
                checked_at: 1000,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            resolve_with(
                root.path(),
                &entry(),
                None,
                || 1001,
                |_, _| Ok(git(&"a".repeat(40)))
            )
            .unwrap()
            .commit,
            "a".repeat(40)
        );
    }

    #[test]
    fn simultaneous_checks_share_one_persisted_lookup() {
        let root = tempfile::tempdir().unwrap();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..6 {
                scope.spawn(|| {
                    resolve_with(
                        root.path(),
                        &entry(),
                        None,
                        || 1000,
                        |_, _| {
                            calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            std::thread::sleep(Duration::from_millis(30));
                            Ok(git(&"a".repeat(40)))
                        },
                    )
                    .unwrap();
                });
            }
        });
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn secondary_limits_and_last_available_api_response_both_throttle_fallback() {
        for status in [200, 429] {
            let root = tempfile::tempdir().unwrap();
            let result = resolve_with(
                root.path(),
                &entry(),
                None,
                || 1000,
                |url, _| {
                    if !url.contains("api.github.com") {
                        return Ok(response(503));
                    }
                    let mut result = response(status);
                    result
                        .headers
                        .insert("retry-after", HeaderValue::from_static("180"));
                    result
                        .headers
                        .insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
                    if status == 200 {
                        result.bytes = format!("{{\"sha\":\"{}\"}}", "a".repeat(40)).into_bytes();
                    }
                    Ok(result)
                },
            );
            assert_eq!(result.is_ok(), status == 200);
            let cooldown: ApiCooldown =
                read_cache(&root.path().join("repository-cache/api-cooldown.json"));
            assert_eq!(cooldown.retry_at, 1180);
            assert!(resolve_with(
                root.path(),
                &catalog::entry("reddit").unwrap(),
                None,
                || 1001,
                |url, _| {
                    assert!(
                        !url.contains("api.github.com"),
                        "exhausted API was queried for a peer repository"
                    );
                    Ok(response(503))
                }
            )
            .is_err());
        }
    }

    #[test]
    fn future_cache_clock_does_not_hide_changes() {
        let root = tempfile::tempdir().unwrap();
        resolve_with(
            root.path(),
            &entry(),
            None,
            || 2000,
            |_, _| Ok(git(&"a".repeat(40))),
        )
        .unwrap();
        assert_eq!(
            resolve_with(
                root.path(),
                &entry(),
                None,
                || 1000,
                |_, _| Ok(git(&"b".repeat(40)))
            )
            .unwrap()
            .commit,
            "b".repeat(40)
        );
    }

    #[test]
    #[ignore = "requires public GitHub; isolated metadata cache only"]
    fn live_catalog_uses_git_without_any_api_requests() {
        let root = tempfile::tempdir().unwrap();
        let client = io::http_client().unwrap();
        for entry in catalog::catalog() {
            let revision = resolve_with(root.path(), &entry, None, now, |url, headers| {
                assert!(
                    !url.contains("api.github.com"),
                    "Git discovery unexpectedly needed the API"
                );
                io::request_bytes(&client, url, headers, MAX_METADATA, Duration::from_secs(20))
            })
            .unwrap();
            println!("LIVE_GIT {} {}", entry.id, revision.commit);
            assert_eq!(
                resolve_with(root.path(), &entry, None, now, |_, _| panic!(
                    "reopen requested network"
                ))
                .unwrap(),
                revision
            );
        }
    }
}
