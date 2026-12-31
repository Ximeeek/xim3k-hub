// Checkpoint design follows T3 Code (MIT, Copyright 2026 T3 Tools Inc.).
use super::{lock, now_ms, run, Agent, Role, Status};
use serde::Serialize;
use std::{
    io::{Seek, Write},
    path::{Path, PathBuf},
    process::Stdio,
};
use uuid::Uuid;

const MAX_METADATA: usize = 32 * 1024 * 1024;
const MAX_PATCH: usize = 400 * 1024;
const PREFIX: &str = "refs/xim3k/checkpoints";

pub(super) struct Active {
    cwd: PathBuf,
    reference: String,
}

struct Git<'a> {
    cwd: &'a Path,
    index: PathBuf,
}

impl<'a> Git<'a> {
    fn new(cwd: &'a Path, temp: &Path) -> Self {
        Self {
            cwd,
            index: temp.join(Uuid::new_v4().to_string()),
        }
    }

    fn command(
        &self,
        args: &[&str],
        input: Option<&[u8]>,
        allowed: &[i32],
    ) -> Result<Vec<u8>, String> {
        let stdout = self.output(args, input, allowed, MAX_METADATA)?;
        if stdout.truncated {
            return Err("Git checkpoint metadata exceeds the size limit.".into());
        }
        Ok(stdout.stdout)
    }

    fn output(
        &self,
        args: &[&str],
        input: Option<&[u8]>,
        allowed: &[i32],
        limit: usize,
    ) -> Result<crate::git::Output, String> {
        let stdin = match input {
            Some(bytes) => {
                let mut file = tempfile::tempfile().map_err(|error| error.to_string())?;
                file.write_all(bytes)
                    .and_then(|()| file.rewind())
                    .map_err(|error| error.to_string())?;
                Stdio::from(file)
            }
            None => Stdio::null(),
        };
        let mut command = crate::io::command("git");
        command
            .args([
                "--no-pager",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.splitIndex=false",
                "-c",
                "core.sparseCheckout=false",
                "-c",
                "commit.gpgSign=false",
                // Restore files byte for byte: no line-ending conversion.
                "-c",
                "core.autocrlf=false",
                "-c",
                "core.safecrlf=false",
            ])
            .arg("-c")
            .arg(format!(
                "core.hooksPath={}",
                self.index.parent().unwrap().display()
            ))
            .arg("-C")
            .arg(self.cwd)
            .args(args)
            .env("GIT_INDEX_FILE", &self.index)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_COMMON_DIR")
            .stdin(stdin);
        crate::git::run_command(command, limit, allowed)
    }

    fn run(&self, args: &[&str]) -> Result<Vec<u8>, String> {
        self.command(args, None, &[0])
    }

    fn oid(&self, args: &[&str]) -> Result<String, String> {
        Ok(String::from_utf8_lossy(&self.run(args)?).trim().to_owned())
    }

    fn repo(&self) -> Result<(), String> {
        if self.oid(&["rev-parse", "--is-inside-work-tree"]).as_deref() == Ok("true") {
            Ok(())
        } else {
            Err("Checkpoints require a Git working tree and an installed Git executable.".into())
        }
    }

    fn snapshot(&self, reference: &str, parent: Option<&str>) -> Result<String, String> {
        // An empty index means even currently tracked paths matching ignore rules are excluded.
        self.run(&["add", "--all", "--", "."])?;
        self.exclude_gitlinks()?;
        let tree = self.oid(&["write-tree"])?;
        let mut args = vec!["commit-tree", &tree, "-m", "Workspace checkpoint"];
        if let Some(parent) = parent {
            args.extend(["-p", parent]);
        }
        let commit = self.oid(&args)?;
        self.run(&["update-ref", "--no-deref", reference, &commit])?;
        Ok(commit)
    }

    fn exclude_gitlinks(&self) -> Result<(), String> {
        let entries = self.run(&["ls-files", "--stage", "-z"])?;
        let mut gitlinks = Vec::new();
        for entry in entries
            .split(|&byte| byte == 0)
            .filter(|entry| entry.starts_with(b"160000 "))
        {
            if let Some(tab) = entry.iter().position(|&byte| byte == b'\t') {
                gitlinks.extend_from_slice(&entry[tab + 1..]);
                gitlinks.push(0);
            }
        }
        self.exclude(&gitlinks)
    }

    fn exclude(&self, paths: &[u8]) -> Result<(), String> {
        if !paths.is_empty() {
            self.command(
                &["update-index", "--force-remove", "-z", "--stdin"],
                Some(paths),
                &[0],
            )?;
        }
        Ok(())
    }

    fn refs(&self, prefix: &str) -> Result<String, String> {
        self.oid(&["for-each-ref", "--format=%(refname)", prefix])
    }
}

fn reference(sid: &str, turn: &str) -> String {
    format!("{PREFIX}/{sid}/{turn}")
}

fn restore(
    cwd: &Path,
    sid: &str,
    turn: &str,
    before_apply: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
    let target = Git::new(cwd, temp.path());
    target.repo()?;
    target.run(&["read-tree", &reference(sid, turn)])?;
    // A formerly visible path can be ignored now. Protect it even if absent.
    let paths = target.run(&["ls-files", "--full-name", "-z"])?;
    if !paths.is_empty() {
        let root = target.oid(&["rev-parse", "--show-toplevel"])?;
        let root_index = Git {
            cwd: Path::new(&root),
            index: target.index.clone(),
        };
        let ignored = root_index.command(
            &["check-ignore", "--no-index", "--stdin", "-z"],
            Some(&paths),
            &[0, 1],
        )?;
        root_index.exclude(&ignored)?;
    }
    let tree = target.oid(&["write-tree"])?;
    let safety = Git::new(cwd, temp.path());
    let safety_ref = reference(sid, &format!("safety-{}", Uuid::new_v4()));
    let saved = safety.snapshot(&safety_ref, None)?;
    before_apply()?;
    safety
        .run(&[
            "read-tree",
            "--no-recurse-submodules",
            "-m",
            "-u",
            &saved,
            &tree,
        ])
        .map_err(|error| format!("{error} (Safety checkpoint: {safety_ref})"))?;
    Ok(())
}

pub(super) fn delete_refs(cwd: &Path, sid: &str) {
    let Ok(temp) = tempfile::tempdir() else {
        return;
    };
    let git = Git::new(cwd, temp.path());
    if let Ok(refs) = git.refs(&format!("{PREFIX}/{sid}/")) {
        for reference in refs.lines() {
            let _ = git.run(&["update-ref", "--no-deref", "-d", reference]);
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub(super) message_id: String,
    prompt: String,
    pub(super) has_diff: bool,
}

#[derive(Serialize)]
pub struct CheckpointDiff {
    pub(super) files: String,
    pub(super) patch: String,
}

impl Agent {
    fn checkpoint_path(&self, sid: &str) -> Result<PathBuf, String> {
        let project_id = self.with(|s| s.session(sid).map(|session| session.project_id.clone()))?;
        self.project_path(&project_id)
    }

    pub(super) fn begin_checkpoint(&self, sid: &str, turn: &str) {
        if turn.is_empty() {
            return;
        }
        let _io = lock(&self.0.checkpoint_io);
        let reference = reference(sid, turn);
        let Ok(cwd) = self.checkpoint_path(sid) else {
            return;
        };
        let Ok(temp) = tempfile::tempdir() else {
            return;
        };
        let git = Git::new(&cwd, temp.path());
        if git
            .repo()
            .and_then(|()| git.snapshot(&reference, None))
            .is_ok()
        {
            self.with(|s| {
                s.active_checkpoints
                    .insert(sid.to_owned(), Active { cwd, reference })
            });
        }
    }

    pub(super) fn end_checkpoint(&self, sid: &str, adapter_id: Option<u64>) {
        let _io = lock(&self.0.checkpoint_io);
        let Some(active) = self.with(|s| {
            if adapter_id.is_some_and(|id| s.adapter_ids.get(sid) != Some(&id)) {
                return None;
            }
            let active = s.active_checkpoints.remove(sid);
            s.session(sid).ok().and(active)
        }) else {
            return;
        };
        if let Ok(temp) = tempfile::tempdir() {
            let git = Git::new(&active.cwd, temp.path());
            let _ = git.snapshot(
                &format!("{}-after", active.reference),
                Some(&active.reference),
            );
        }
    }

    pub(super) fn checkpoints(&self, sid: &str) -> Result<Vec<Checkpoint>, String> {
        let cwd = self.checkpoint_path(sid)?;
        let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
        let git = Git::new(&cwd, temp.path());
        git.repo()?;
        let refs = git.refs(&format!("{PREFIX}/{sid}/"))?;
        let refs: std::collections::HashSet<_> = refs.lines().collect();
        let checkpoints = self.with(|s| {
            s.transcript(sid)
                .iter()
                .filter_map(|m| {
                    if m.role != Role::User {
                        return None;
                    }
                    let reference = reference(sid, &m.id);
                    refs.contains(reference.as_str()).then(|| Checkpoint {
                        message_id: m.id.clone(),
                        prompt: super::cap(&m.text, 120),
                        has_diff: refs.contains(format!("{reference}-after").as_str()),
                    })
                })
                .collect::<Vec<_>>()
        });
        if checkpoints.is_empty() {
            return Err("No checkpoints are available for this chat. A snapshot may be missing if Git capture failed.".into());
        }
        Ok(checkpoints)
    }

    pub(super) fn checkpoint_diff(&self, sid: &str, id: &str) -> Result<CheckpointDiff, String> {
        let cwd = self.checkpoint_path(sid)?;
        let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
        let git = Git::new(&cwd, temp.path());
        let id = Uuid::parse_str(id).map_err(|_| "Invalid checkpoint ID.")?;
        let before = reference(sid, &id.to_string());
        let after = format!("{before}-after");
        let files = git.run(&[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--name-status",
            &before,
            &after,
            "--",
        ])?;
        let patch = git.output(
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                &before,
                &after,
                "--",
            ],
            None,
            &[0],
            MAX_PATCH,
        )?;
        let mut patch_text = String::from_utf8_lossy(&patch.stdout).into_owned();
        if patch.truncated {
            patch_text.push_str("\n[Patch truncated]");
        }
        Ok(CheckpointDiff {
            files: String::from_utf8_lossy(&files).into_owned(),
            patch: patch_text,
        })
    }

    pub(super) fn revert_checkpoint(&self, sid: &str, id: &str) -> Result<(), String> {
        let _io = lock(&self.0.checkpoint_io);
        let (project_id, cwd, index) = self.with(|s| {
            let project_id = s.session(sid)?.project_id.clone();
            if s.data.sessions.iter().any(|session| {
                session.project_id == project_id
                    && (session.status == Status::Running
                        || s.active_checkpoints.contains_key(&session.id))
            }) {
                return Err(
                    "Wait for all chats in this project to finish before restoring a checkpoint."
                        .to_owned(),
                );
            }
            let project = s
                .data
                .projects
                .iter()
                .find(|p| p.id == project_id)
                .ok_or("Unknown project.")?;
            let cwd = PathBuf::from(&project.path);
            let index = s
                .transcript(sid)
                .iter()
                .position(|m| m.role == Role::User && m.id == id)
                .ok_or("The checkpoint message is no longer in this chat.")?;
            s.rewinding.insert(project_id.clone());
            Ok((project_id, cwd, index))
        })?;
        let result = restore(&cwd, sid, id, || {
            // Persist the reset before changing files or truncating chat, so an interrupted
            // rewind cannot reopen a provider thread that has seen discarded messages.
            let old = self.with(|s| {
                let adapter_id = s.adapter_ids.remove(sid);
                let worker = s.workers.get(sid).cloned();
                let session = s.data.sessions.iter_mut().find(|x| x.id == sid).unwrap();
                session.provider_session_id = None;
                session.needs_handoff = true;
                session.effective_model = None;
                session.context = None;
                s.dirty_data = true;
                s.flush()?;
                Ok::<_, String>(worker.zip(adapter_id))
            })?;
            if let Some((worker, adapter_id)) = old {
                let _ = worker.send(super::Work::DropAdapter(adapter_id));
            }
            Ok(())
        })
        .and_then(|()| {
            self.with(|s| {
                s.transcript(sid).truncate(index);
                s.touch(sid);
                let session = s.data.sessions.iter_mut().find(|x| x.id == sid).unwrap();
                session.pending.clear();
                session.status = Status::Idle;
                session.updated_at = now_ms();
                s.dirty_data = true;
                s.flush()
            })
        });
        self.with(|s| s.rewinding.remove(&project_id));
        self.emit_state();
        result
    }
}

#[tauri::command]
async fn list(
    agent: tauri::State<'_, Agent>,
    session_id: String,
) -> Result<Vec<Checkpoint>, String> {
    let agent = agent.inner().clone();
    run(move || agent.checkpoints(&session_id)).await
}

#[tauri::command]
async fn diff(
    agent: tauri::State<'_, Agent>,
    session_id: String,
    message_id: String,
) -> Result<CheckpointDiff, String> {
    let agent = agent.inner().clone();
    run(move || agent.checkpoint_diff(&session_id, &message_id)).await
}

#[tauri::command]
async fn revert(
    agent: tauri::State<'_, Agent>,
    session_id: String,
    message_id: String,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    run(move || agent.revert_checkpoint(&session_id, &message_id)).await
}

pub(crate) fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("agent-checkpoints")
        .invoke_handler(tauri::generate_handler![list, diff, revert])
        .build()
}
