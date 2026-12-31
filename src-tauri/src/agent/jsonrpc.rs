//! Newline-delimited JSON-RPC 2.0 over a child process (Codex app-server, ACP agents).
use crate::agent::process::{Process, Writer};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex, PoisonError,
    },
    time::Duration,
};

/// Messages the peer starts. The handler runs on the reader thread: it must not call `Rpc::call`.
pub enum Incoming {
    Notification {
        method: String,
        params: Value,
    },
    /// Answer with `Peer::respond` / `Peer::fail` (also later, from another thread).
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    Closed {
        stderr: String,
    },
}

#[derive(Clone)]
pub struct Peer(Writer);

impl Peer {
    pub fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        self.0
            .json(&json!({"jsonrpc": "2.0", "method": method, "params": params}))
    }
    pub fn respond(&self, id: Value, result: Value) -> Result<(), String> {
        self.0
            .json(&json!({"jsonrpc": "2.0", "id": id, "result": result}))
    }
    pub fn fail(&self, id: Value, code: i64, message: &str) -> Result<(), String> {
        self.0
            .json(&json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}))
    }
}

type Pending = Arc<Mutex<Option<HashMap<u64, mpsc::Sender<Result<Value, String>>>>>>;

pub struct Rpc {
    process: Process,
    pending: Pending,
    next: AtomicU64,
}

impl Rpc {
    pub fn spawn(
        cli: &Path,
        args: &[&str],
        cwd: Option<&Path>,
        env: &[(String, String)],
        mut handler: impl FnMut(Incoming, &Peer) + Send + 'static,
    ) -> Result<Self, String> {
        let pending: Pending = Arc::new(Mutex::new(Some(HashMap::new())));
        let replies = pending.clone();
        let closed = pending.clone();
        // The handler is shared by the line and exit callbacks.
        let (tx, rx) = mpsc::channel::<(Incoming, Option<Peer>)>();
        let exit_tx = tx.clone();
        std::thread::spawn(move || {
            let mut peer = None;
            for (message, from) in rx {
                if from.is_some() {
                    peer = from;
                }
                match &peer {
                    Some(peer) => handler(message, peer),
                    // Exited before saying anything: no writer to answer with is needed.
                    None => {
                        if let Incoming::Closed { stderr } = message {
                            handler(Incoming::Closed { stderr }, &Peer(Writer::closed()));
                        }
                    }
                }
            }
        });
        let process = Process::spawn(
            cli,
            args,
            cwd,
            env,
            move |line, writer| {
                let Ok(mut msg) = serde_json::from_str::<Value>(line) else {
                    return;
                };
                let peer = Some(Peer(writer.clone()));
                if let Some(method) = msg["method"].as_str().map(str::to_owned) {
                    let params = msg["params"].take();
                    let incoming = match msg.get_mut("id") {
                        Some(id) => Incoming::Request {
                            id: id.take(),
                            method,
                            params,
                        },
                        None => Incoming::Notification { method, params },
                    };
                    let _ = tx.send((incoming, peer));
                } else if let Some(id) = msg["id"].as_u64() {
                    let sender = replies
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .as_mut()
                        .and_then(|map| map.remove(&id));
                    if let Some(sender) = sender {
                        let result = match msg.get_mut("error") {
                            Some(error) if error["code"] == -32000 => {
                                Err("Authentication required".into())
                            }
                            Some(error) => Err(error["message"]
                                .as_str()
                                .map_or_else(|| error.to_string(), str::to_owned)),
                            None => Ok(msg["result"].take()),
                        };
                        let _ = sender.send(result);
                    }
                }
            },
            move |stderr| {
                // Dropping the senders fails every waiting call.
                closed.lock().unwrap_or_else(PoisonError::into_inner).take();
                let _ = exit_tx.send((Incoming::Closed { stderr }, None));
            },
        )?;
        Ok(Self {
            process,
            pending,
            next: AtomicU64::new(1),
        })
    }

    pub fn peer(&self) -> Peer {
        Peer(self.process.writer().clone())
    }

    /// Sends a request; the receiver yields the response whenever it arrives.
    pub fn request(
        &self,
        method: &str,
        params: Value,
    ) -> Result<mpsc::Receiver<Result<Value, String>>, String> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_mut()
            .ok_or("The provider process has exited.")?
            .insert(id, tx);
        self.process
            .writer()
            .json(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))?;
        Ok(rx)
    }

    pub fn call(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let timeout = super::providers::remaining(timeout);
        if timeout.is_zero() {
            return Err(format!("{method} timed out."));
        }
        match self.request(method, params)?.recv_timeout(timeout) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => Err(format!("{method} timed out.")),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("The provider process has exited.".into())
            }
        }
    }
}
