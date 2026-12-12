//! Read-only local git queries (status and diff) for the agent's diff panel.
use crate::io;
use serde::Serialize;
use std::{
    io::Read,
    path::{Component, Path},
    process::Stdio,
    sync::mpsc,
    thread,
    time::Duration,
};

const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_DIFF: usize = 400 * 1024;
const MAX_STATUS: usize = 4 * 1024 * 1024;
const MAX_FILES: usize = 2000;
const MAX_UNTRACKED_DIFFS: usize = 100;
const NULL_DEVICE: &str = if cfg!(windows) { "NUL" } else { "/dev/null" };
const DIFF: [&str; 4] = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];

#[derive(Serialize)]
pub struct FileChange {
    path: String,
    status: &'static str,
    staged: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    is_repo: bool,
    branch: Option<String>,
    files: Vec<FileChange>,
    error: Option<String>,
}
#[derive(Serialize)]
pub struct GitDiff {
    diff: String,
    truncated: bool,
    error: Option<String>,
}

pub(crate) struct Output {
    pub(crate) stdout: Vec<u8>,
    pub(crate) truncated: bool,
}

/// Runs git with fixed arguments (never a shell). Output beyond `cap` bytes is
/// dropped and git is stopped. `ok` lists the accepted exit codes.
fn run(dir: &Path, args: &[&str], cap: usize, ok: &[i32]) -> Result<Output, String> {
    let mut command = io::command("git");
    command
        .args(["--no-pager", "--literal-pathspecs"])
        .args(["-c", "core.fsmonitor=false", "-c", "core.quotepath=false"])
        .args(["-c", "color.ui=false"])
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::null());
    run_command(command, cap, ok)
}

pub(crate) fn run_command(
    mut command: std::process::Command,
    cap: usize,
    ok: &[i32],
) -> Result<Output, String> {
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "Git is not installed.".to_string(),
        _ => format!("Could not start git: {e}"),
    })?;
    let (Some(out), Some(err)) = (child.stdout.take(), child.stderr.take()) else {
        let _ = child.kill();
        return Err("Could not read git output.".into());
    };
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out.take(cap as u64 + 1).read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    let errors = thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = err.take(2000).read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).trim().to_string()
    });
    let Ok(mut stdout) = rx.recv_timeout(TIMEOUT) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("Git took too long to answer.".into());
    };
    let truncated = stdout.len() > cap;
    if truncated {
        stdout.truncate(cap);
        let _ = child.kill();
    }
    let code = child.wait().map_err(|e| e.to_string())?.code();
    if !truncated && !code.is_some_and(|c| ok.contains(&c)) {
        let message = errors.join().unwrap_or_default();
        return Err(if message.is_empty() {
            "Git failed.".into()
        } else {
            message
        });
    }
    Ok(Output { stdout, truncated })
}

/// A path relative to the project: only plain components, no `..`, drive or root.
fn safe_rel(path: &str) -> Result<&str, String> {
    let plain = !path.is_empty()
        && !path.contains('\0')
        && !(cfg!(windows) && path.contains(':'))
        && Path::new(path)
            .components()
            .all(|c| matches!(c, Component::Normal(_)));
    if plain {
        Ok(path)
    } else {
        Err("The path must be relative and inside the project.".into())
    }
}

fn parse_branch(raw: &str) -> String {
    let raw = raw
        .strip_prefix("No commits yet on ")
        .or_else(|| raw.strip_prefix("Initial commit on "))
        .unwrap_or(raw);
    raw.split("...")
        .next()
        .unwrap_or(raw)
        .split(" [")
        .next()
        .unwrap_or(raw)
        .into()
}

/// Parses `status --porcelain=v1 -z -b`: branch line first, then `XY path`
/// entries (a rename or copy is followed by its original path).
fn parse_status(raw: &[u8]) -> (Option<String>, Vec<FileChange>) {
    let text = String::from_utf8_lossy(raw);
    let mut entries = text.split('\0').filter(|e| !e.is_empty());
    let (mut branch, mut files) = (None, Vec::new());
    while let Some(entry) = entries.next() {
        if let Some(head) = entry.strip_prefix("## ") {
            branch = Some(parse_branch(head));
            continue;
        }
        let b = entry.as_bytes();
        if b.len() < 4 || b[2] != b' ' {
            continue;
        }
        let (x, y, path) = (b[0], b[1], &entry[3..]);
        if matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C') {
            entries.next();
        }
        let status = |c| match c {
            b'A' | b'C' => "A",
            b'D' => "D",
            b'R' => "R",
            _ => "M",
        };
        let mut add = |status, staged| {
            files.push(FileChange {
                path: path.into(),
                status,
                staged,
            })
        };
        match (x, y) {
            (b'?', b'?') => add("?", false),
            (b'!', _) => {}
            _ => {
                if x != b' ' {
                    add(status(x), true);
                }
                if y != b' ' {
                    add(status(y), false);
                }
            }
        }
    }
    files.truncate(MAX_FILES);
    (branch, files)
}

pub fn status(dir: &Path) -> GitStatus {
    let args = [
        "status",
        "--porcelain=v1",
        "-z",
        "-b",
        "--untracked-files=all",
    ];
    match run(dir, &args, MAX_STATUS, &[0]) {
        Ok(out) => {
            let (branch, files) = parse_status(&out.stdout);
            GitStatus {
                is_repo: true,
                branch,
                files,
                error: None,
            }
        }
        Err(error) => GitStatus {
            is_repo: false,
            branch: None,
            files: Vec::new(),
            // A plain folder is not a problem to report.
            error: (!error.contains("not a git repository")).then_some(error),
        },
    }
}

fn diff_inner(dir: &Path, path: Option<&str>) -> Result<(String, bool), String> {
    let rel = path.map(safe_rel).transpose()?;
    let head = run(dir, &["rev-parse", "--verify", "-q", "HEAD"], 100, &[0, 1])
        .is_ok_and(|o| !o.stdout.is_empty());
    let mut args = DIFF.to_vec();
    args.push(if head { "HEAD" } else { "--cached" });
    if let Some(rel) = rel {
        args.extend(["--", rel]);
    }
    let tracked = run(dir, &args, MAX_DIFF, &[0])?;
    let (mut buf, mut truncated) = (tracked.stdout, tracked.truncated);

    let mut args = vec!["ls-files", "--others", "--exclude-standard", "-z"];
    if let Some(rel) = rel {
        args.extend(["--", rel]);
    }
    let listed = run(dir, &args, MAX_STATUS, &[0])?;
    let listed = String::from_utf8_lossy(&listed.stdout);
    let mut untracked = listed.split('\0').filter(|f| !f.is_empty());
    for file in untracked.by_ref().take(MAX_UNTRACKED_DIFFS) {
        if truncated {
            break;
        }
        // `--no-index` exits 1 when the files differ.
        let mut args = DIFF.to_vec();
        args.extend(["--no-index", "--", NULL_DEVICE, file]);
        let out = run(dir, &args, MAX_DIFF - buf.len(), &[0, 1])?;
        buf.extend(out.stdout);
        truncated = out.truncated;
    }
    truncated |= untracked.next().is_some();
    Ok((String::from_utf8_lossy(&buf).into_owned(), truncated))
}

pub fn diff(dir: &Path, path: Option<&str>) -> GitDiff {
    match diff_inner(dir, path) {
        Ok((diff, truncated)) => GitDiff {
            diff,
            truncated,
            error: None,
        },
        Err(error) => GitDiff {
            diff: String::new(),
            truncated: false,
            error: Some(error),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, process::Command};

    #[test]
    fn parses_status_entries() {
        let raw = b"## main...origin/main [ahead 1]\0MM a.txt\0R  new.txt\0old.txt\0 D gone.txt\0?? u.txt\0";
        let (branch, files) = parse_status(raw);
        assert_eq!(branch.as_deref(), Some("main"));
        let got: Vec<_> = files
            .iter()
            .map(|f| (f.path.as_str(), f.status, f.staged))
            .collect();
        assert_eq!(
            got,
            [
                ("a.txt", "M", true),
                ("a.txt", "M", false),
                ("new.txt", "R", true),
                ("gone.txt", "D", false),
                ("u.txt", "?", false),
            ]
        );
        assert_eq!(
            parse_status(b"## No commits yet on dev\0").0.as_deref(),
            Some("dev")
        );
    }

    #[test]
    fn rejects_paths_outside_the_project() {
        for bad in [
            "",
            "../x",
            "a/../../x",
            "/etc/passwd",
            "C:/x",
            "C:x",
            "a\0b",
        ] {
            assert!(safe_rel(bad).is_err(), "{bad:?}");
        }
        if cfg!(windows) {
            assert!(safe_rel(r"..\x").is_err() && safe_rel(r"\\host\share").is_err());
        }
        assert_eq!(safe_rel("src/a b.rs"), Ok("src/a b.rs"));
    }

    fn git(dir: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .status()
            .unwrap()
            .success();
        assert!(ok, "git {args:?}");
    }

    #[test]
    fn real_repo_status_and_diff() {
        if Command::new("git").arg("--version").output().is_err() {
            return; // git is not installed here
        }
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        let plain = status(p);
        assert!(!plain.is_repo && plain.error.is_none());

        git(p, &["init", "-q"]);
        fs::write(p.join("a.txt"), "one\n").unwrap();
        git(p, &["add", "a.txt"]);
        git(p, &["commit", "-q", "-m", "init"]);
        fs::write(p.join("a.txt"), "two\n").unwrap();
        fs::create_dir(p.join("sub")).unwrap();
        fs::write(p.join("sub/new file.txt"), "fresh\n").unwrap();

        let s = status(p);
        assert!(s.is_repo && s.branch.is_some());
        let got: Vec<_> = s
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.status))
            .collect();
        assert_eq!(got, [("a.txt", "M"), ("sub/new file.txt", "?")]);

        let all = diff(p, None);
        assert!(all.error.is_none() && !all.truncated, "{:?}", all.error);
        assert!(all.diff.contains("+two") && all.diff.contains("+fresh"));
        let one = diff(p, Some("sub/new file.txt"));
        assert!(one.diff.contains("+fresh") && !one.diff.contains("+two"));
        assert!(diff(p, Some("../x")).error.is_some());

        fs::write(p.join("big.txt"), "x\n".repeat(MAX_DIFF)).unwrap();
        assert!(diff(p, Some("big.txt")).truncated);
    }
}
