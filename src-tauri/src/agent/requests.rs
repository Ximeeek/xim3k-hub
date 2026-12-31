use super::{Agent, Status};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(300);
#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Detail {
    Tool {
        name: String,
        input: String,
    },
    Command {
        command: String,
        cwd: String,
        reason: String,
    },
    Input {
        questions: Vec<Question>,
    },
}
#[derive(Serialize, Clone)]
pub struct Question {
    pub prompt: String,
    pub options: Vec<String>,
    pub free: bool,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Decision {
    Approve,
    Deny,
    Cancel,
    Answer { answers: Vec<String> },
}

pub struct Request {
    pub rpc_id: Value,
    pub turn: String,
    pub detail: Detail,
    pub reply: Box<dyn FnOnce(Decision) + Send>,
}
pub(super) struct Pending {
    generation: u64,
    pub(super) ticket: String,
    expires: Instant,
    request: Request,
}

impl Pending {
    fn valid(&self, decision: &Decision) -> bool {
        if Instant::now() >= self.expires {
            return false;
        }
        match (&self.request.detail, decision) {
            (_, Decision::Cancel)
            | (Detail::Command { .. } | Detail::Tool { .. }, Decision::Approve | Decision::Deny) => {
                true
            }
            (Detail::Input { questions }, Decision::Answer { answers }) => {
                questions.len() == answers.len()
                    && questions.iter().zip(answers).all(|(q, a)| {
                        !a.trim().is_empty() && a.len() <= 4096 && (q.free || q.options.contains(a))
                    })
            }
            _ => false,
        }
    }
}

impl Agent {
    fn notice(&self, sid: &str, kind: &str, id: &str) {
        if let Some(emit) = self.0.emitter.get() {
            emit("agent-notice", json!({"sessionId":sid,"kind":kind,"id":id}));
        }
    }
    pub(super) fn terminal_notice(&self, sid: &str, failed: bool) {
        if let Some(id) = self.with(|s| {
            let id = s.notice_turns.remove(sid)?;
            let session = s.session(sid).ok()?;
            (session.parent_session_id.is_none() && session.pending.is_empty()).then_some(id)
        }) {
            self.notice(sid, if failed { "error" } else { "done" }, &id);
        }
    }
    fn changed(&self, sid: &str) {
        if let Some(emit) = self.0.emitter.get() {
            emit("agent-requests", json!(sid));
        }
    }
    pub(super) fn request(&self, sid: &str, generation: u64, req: Request) {
        let ticket = uuid::Uuid::new_v4().to_string();
        let kind = if matches!(&req.detail, Detail::Input { .. }) {
            "input"
        } else {
            "approval"
        };
        let mut incoming = Some(req);
        let inserted = self.with(|s| {
            if s.adapter_ids.get(sid) != Some(&generation)
                || s.stopping.contains(sid)
                || !s.session(sid).is_ok_and(|x| x.status == Status::Running)
            {
                return false;
            }
            let list = s.requests.entry(sid.to_string()).or_default();
            if list.iter().any(|p| {
                p.generation == generation
                    && incoming
                        .as_ref()
                        .is_some_and(|r| r.turn == p.request.turn && p.request.rpc_id == r.rpc_id)
            }) {
                incoming.take();
                return false;
            }
            if list.len() >= 8 {
                return false;
            }
            list.push(Pending {
                generation,
                ticket: ticket.clone(),
                expires: Instant::now() + TTL,
                request: incoming.take().unwrap(),
            });
            true
        });
        if let Some(req) = incoming {
            (req.reply)(Decision::Cancel);
        }
        if !inserted {
            return;
        }
        self.changed(sid);
        self.notice(sid, kind, &ticket);
        let weak = std::sync::Arc::downgrade(&self.0);
        let sid = sid.to_string();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(TTL).await;
            if let Some(agent) = weak.upgrade().map(Agent) {
                agent.remove_requests(&sid, |p| p.ticket == ticket, true);
            }
        });
    }
    fn remove_requests(&self, sid: &str, filter: impl Fn(&Pending) -> bool, cancel: bool) {
        let removed = self.with(|s| {
            let Some(list) = s.requests.get_mut(sid) else {
                return Vec::new();
            };
            let mut out = Vec::new();
            for i in (0..list.len()).rev() {
                if filter(&list[i]) {
                    out.push(list.remove(i));
                }
            }
            if list.is_empty() {
                s.requests.remove(sid);
            }
            out
        });
        if removed.is_empty() {
            return;
        }
        self.changed(sid);
        if cancel {
            for p in removed {
                (p.request.reply)(Decision::Cancel);
            }
        }
    }
    pub(super) fn clear_requests(&self, sid: &str) {
        self.remove_requests(sid, |_| true, true);
    }
    pub(super) fn resolved(&self, sid: &str, generation: u64, id: &Value) {
        self.remove_requests(
            sid,
            |p| p.generation == generation && p.request.rpc_id == *id,
            false,
        );
    }
    pub(super) fn decide(&self, sid: &str, ticket: &str, decision: Decision) -> Result<(), String> {
        let p = self
            .with(|s| {
                if s.stopping.contains(sid)
                    || !s.session(sid).is_ok_and(|x| x.status == Status::Running)
                {
                    return None;
                }
                let generation = *s.adapter_ids.get(sid)?;
                let list = s.requests.get_mut(sid)?;
                let idx = list.iter().position(|p| {
                    p.generation == generation && p.ticket == ticket && p.valid(&decision)
                })?;
                Some(list.remove(idx))
            })
            .ok_or("Request expired or unavailable")?;
        self.changed(sid);
        (p.request.reply)(decision);
        Ok(())
    }
}

#[tauri::command]
pub fn agent_requests(session_id: String, agent: tauri::State<'_, Agent>) -> Vec<Value> {
    agent.with(|s| {
        s.requests
            .get(&session_id)
            .into_iter()
            .flatten()
            .filter(|p| {
                s.adapter_ids.get(&session_id) == Some(&p.generation) && Instant::now() < p.expires
            })
            .map(|p| json!({"ticket":p.ticket,"detail":p.request.detail}))
            .collect()
    })
}

#[tauri::command]
pub async fn agent_decide(
    session_id: String,
    ticket: String,
    decision: Decision,
    agent: tauri::State<'_, Agent>,
) -> Result<(), String> {
    let agent = agent.inner().clone();
    super::run(move || agent.decide(&session_id, &ticket, decision)).await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Policy {
    ReadOnly,
    #[default]
    Ask,
    Edits,
    AutoReview,
    WorkspaceNetwork,
    Full,
}
impl Policy {
    pub fn supported(self, kind: &str) -> bool {
        match self {
            Self::Ask => matches!(
                kind,
                "codex" | "claude" | "gemini" | "grok" | "cursor" | "kiro" | "fx"
            ),
            Self::ReadOnly | Self::WorkspaceNetwork => kind == "codex",
            Self::Edits => kind == "claude",
            Self::AutoReview => matches!(kind, "codex" | "claude"),
            Self::Full => super::adapters::driver(kind).is_some(),
        }
    }
    pub fn validate(self, kind: &str) -> Result<(), String> {
        if self.supported(kind) {
            Ok(())
        } else {
            Err("The provider cannot enforce this access policy.".into())
        }
    }
}
impl super::State {
    fn policy(&self, sid: &str, provider: &str) -> Policy {
        self.access
            .get(sid)
            .filter(|(id, _)| id == provider)
            .map(|(_, policy)| *policy)
            .unwrap_or_default()
    }
    pub(super) fn effective_policy(&self, sid: &str, provider: &str) -> Policy {
        if self
            .session(sid)
            .is_ok_and(|session| session.parent_session_id.is_some())
        {
            Policy::Ask
        } else {
            self.policy(sid, provider)
        }
    }
}
#[tauri::command]
pub fn agent_access(
    session_id: String,
    provider_id: String,
    policy: Option<Policy>,
    agent: tauri::State<'_, Agent>,
) -> Result<Policy, String> {
    let enabled = agent.with(|s| {
        let session = s.session(&session_id)?;
        if session.provider_instance_id != provider_id
            || session.parent_session_id.is_some()
            || s.provider(&provider_id)?.kind == "api"
        {
            return Err("Access setting unavailable for this chat.".to_string());
        }
        if let Some(policy) = policy {
            policy.validate(&s.provider(&provider_id)?.kind)?;
            if session.status == Status::Running
                || !session.pending.is_empty()
                || s.stopping.contains(&session_id)
                || super::lock(&agent.0.commands)
                    .keys()
                    .any(|(id, _)| id == &session_id)
            {
                return Err("Wait for this chat to stop before changing access.".into());
            }
            if policy == Policy::ReadOnly {
                s.data
                    .read_only_sessions
                    .insert(session_id.clone(), provider_id.clone());
            } else {
                s.data.read_only_sessions.remove(&session_id);
            }
            s.dirty_data = true;
            s.access
                .insert(session_id.clone(), (provider_id.clone(), policy));
            if let Some(id) = s.adapter_ids.remove(&session_id) {
                if let Some(worker) = s.workers.get(&session_id) {
                    let _ = worker.send(super::Work::DropAdapter(id));
                }
            }
        }
        Ok(s.effective_policy(&session_id, &provider_id))
    })?;
    if policy.is_some() {
        agent.clear_requests(&session_id);
        agent.revoke_mcp(&session_id);
        agent.flush()?;
    }
    Ok(enabled)
}

fn runtime_modes(kind: &str, cli: &std::path::Path) -> Vec<Policy> {
    let mut modes = vec![
        Policy::ReadOnly,
        Policy::Ask,
        Policy::WorkspaceNetwork,
        Policy::Full,
    ];
    if kind == "claude" {
        let mut cmd = crate::io::command(cli);
        cmd.arg("--help");
        if let Ok(help) = crate::io::run_process(cmd, Duration::from_secs(5)) {
            if help.contains("acceptEdits") {
                modes.push(Policy::Edits);
            }
            if help
                .split(|c: char| !c.is_alphanumeric())
                .any(|s| s == "auto")
                && help.contains("--permission-mode")
            {
                modes.push(Policy::AutoReview);
            }
        }
    }
    if kind == "codex"
        && super::providers::probe_version(cli, &[], Duration::from_secs(4))
            .ok()
            .and_then(|v| super::providers::parse_version(&v))
            .is_some_and(|v| v.as_slice() >= [0u64, 180, 0].as_slice())
    {
        modes.push(Policy::AutoReview);
    }
    modes.retain(|p| p.supported(kind));
    modes
}
pub(super) fn verify_runtime(
    kind: &str,
    cli: &std::path::Path,
    policy: Policy,
) -> Result<(), String> {
    if matches!(policy, Policy::Edits | Policy::AutoReview)
        && !runtime_modes(kind, cli).contains(&policy)
    {
        return Err("The installed CLI does not advertise this permission mode.".into());
    }
    Ok(())
}
#[tauri::command]
pub async fn agent_access_options(
    provider_id: String,
    project_id: String,
    save: Option<Policy>,
    agent: tauri::State<'_, Agent>,
) -> Result<Value, String> {
    let agent = agent.inner().clone();
    super::run(move || {
        let (kind, _) = agent.provider_profile(&provider_id)?;
        let modes = agent
            .cli_for(agent.resolve_driver(&kind)?)
            .map(|cli| runtime_modes(&kind, &cli))
            .unwrap_or_default();
        agent.with(|s| {
            let key = format!("{project_id}/{provider_id}");
            if let Some(policy) = save {
                if !modes.contains(&policy) || policy == Policy::Full {
                    return Err("This policy cannot be saved as a default.".into());
                }
                s.data.policy_defaults.insert(key.clone(), policy);
                s.dirty_data = true;
                s.flush()?;
            }
            let selected = s
                .data
                .policy_defaults
                .get(&key)
                .copied()
                .unwrap_or_default();
            Ok(json!({"modes":modes,"selected":selected}))
        })
    })
    .await
}

#[test]
fn permissions_fail_closed() {
    assert!(!Policy::Full.supported("api"));
    assert!(!Policy::Edits.supported("codex"));
    assert!(!Policy::ReadOnly.supported("claude"));
    assert!(!Policy::Ask.supported("pi"));
    assert!(Policy::Ask.supported("grok"));
}
