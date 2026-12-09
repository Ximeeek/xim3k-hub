//! Provider child processes: line-based stdio, killed with their whole tree on drop.
use crate::io::{self, ProcessJob};
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, ChildStdin, Stdio},
    sync::{Arc, Mutex, PoisonError},
    thread,
};

const STDERR_TAIL: usize = 4000;

/// Cheap to clone; safe to use from the stdout callback.
#[derive(Clone)]
pub struct Writer(Arc<Mutex<Option<ChildStdin>>>);

impl Writer {
    pub fn line(&self, line: &str) -> Result<(), String> {
        let mut guard = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let stdin = guard
            .as_mut()
            .ok_or("The provider process input is closed.")?;
        writeln!(stdin, "{line}")
            .and_then(|()| stdin.flush())
            .map_err(|e| format!("Could not write to the provider process: {e}"))
    }
    pub fn json(&self, value: &Value) -> Result<(), String> {
        self.line(&value.to_string())
    }
    /// Sends EOF.
    pub fn close(&self) {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).take();
    }
}

pub struct Process {
    child: Child,
    writer: Writer,
    _job: ProcessJob,
}

impl Process {
    /// `on_line` gets each stdout line; `on_exit` gets the stderr tail once stdout closes.
    pub fn spawn(
        cli: &Path,
        args: &[&str],
        cwd: Option<&Path>,
        env: &[(String, String)],
        mut on_line: impl FnMut(&str, &Writer) + Send + 'static,
        on_exit: impl FnOnce(String) + Send + 'static,
    ) -> Result<Self, String> {
        let mut command = io::command(cli);
        command
            .args(args)
            .envs(env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(cwd) = cwd {
            command.current_dir(cwd);
        }
        let mut child = command
            .spawn()
            .map_err(|e| format!("Could not start {}: {e}", cli.display()))?;
        let job = match ProcessJob::attach(&child) {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
        let stdout = child.stdout.take().ok_or("Provider stdout unavailable.")?;
        let stderr = child.stderr.take().ok_or("Provider stderr unavailable.")?;
        let writer = Writer(Arc::new(Mutex::new(child.stdin.take())));
        let errors = thread::spawn(move || {
            let mut tail = String::new();
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                tail.push_str(&line);
                tail.push('\n');
                if tail.len() > STDERR_TAIL {
                    let mut cut = tail.len() - STDERR_TAIL;
                    while !tail.is_char_boundary(cut) {
                        cut += 1;
                    }
                    tail.drain(..cut);
                }
            }
            tail
        });
        let reply = writer.clone();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                on_line(&line, &reply);
            }
            on_exit(errors.join().unwrap_or_default());
        });
        Ok(Self {
            child,
            writer,
            _job: job,
        })
    }
    pub fn writer(&self) -> &Writer {
        &self.writer
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        self.writer.close();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Writer {
    /// A writer whose input is already closed.
    pub fn closed() -> Self {
        Writer(Arc::new(Mutex::new(None)))
    }
}
