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
    Form {
        questions: Vec<Question>,
    },
}
#[derive(Serialize, Clone, Default)]
pub struct Question {
    pub id: String,
    pub header: String,
    pub descriptions: Vec<String>,
    pub multiple: bool,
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
    Answer { answers: Vec<Vec<String>> },
}

pub struct Request {
    pub rpc_id: Value,
    pub turn: String,
    pub detail: Detail,
    pub timeout_ms: Option<u64>,
    pub reply: Box<dyn FnOnce(Decision) -> Result<(), String> + Send>,
}
pub(super) struct Pending {
    generation: u64,
    pub(super) ticket: String,
    expires: Instant,
    request: Request,
}

// Display question text as inert text only. Approvals keep stricter command validation.
fn label(value: &str) -> Option<String> {
    static CREDENTIAL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)(?:bearer\s+\S+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*\S+|(?:sk-|gh[pousr]_|github_pat_)[a-z0-9_-]{10,}|://[^/ ]+@|[a-z0-9+/=_-]{48,})").unwrap()
    });
    if value.len() > 8192
        || value.chars().any(|c| {
            (c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
                || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
    {
        return None;
    }
    Some(CREDENTIAL.replace_all(value, "[redacted]").into_owned())
}

pub(super) fn questions(items: &Value, claude: bool) -> Option<Vec<Question>> {
    let items = items.as_array()?;
    if !(1..=8).contains(&items.len()) {
        return None;
    }
    let mut result = Vec::new();
    for item in items {
        if item["isSecret"] == true {
            return None;
        }
        let raw = item["question"].as_str()?;
        let id = if claude { raw } else { item["id"].as_str()? };
        if raw.trim().is_empty()
            || id.trim().is_empty()
            || id.len() > if claude { 8192 } else { 128 }
            || label(id)? != id
            || result.iter().any(|q: &Question| q.id == id)
        {
            return None;
        }
        let mut question = Question {
            id: id.into(),
            header: label(item["header"].as_str().unwrap_or(""))?,
            prompt: label(raw)?,
            multiple: claude && item["multiSelect"] == true,
            free: claude || item["isOther"] == true,
            ..Default::default()
        };
        if !item["options"].is_null() {
            let options = item["options"].as_array()?;
            if options.len() > 16 {
                return None;
            }
            for option in options {
                let text = option["label"].as_str()?;
                if text.trim().is_empty()
                    || text.len() > 4096
                    || label(text)? != text
                    || question.options.iter().any(|v| v == text)
                {
                    return None;
                }
                question.options.push(text.into());
                question
                    .descriptions
                    .push(label(option["description"].as_str().unwrap_or(""))?);
            }
        }
        question.free |= question.options.is_empty();
        result.push(question);
    }
    Some(result)
}

/// A deliberately narrow form subset. A schema we cannot validate is declined in full.
pub(super) fn form(params: &Value) -> Option<Vec<Question>> {
    if params["mode"] != "form" {
        return None;
    }
    let schema = &params["requestedSchema"];
    if schema["type"] != "object"
        || schema.as_object()?.keys().any(|key| {
            !matches!(
                key.as_str(),
                "type" | "properties" | "required" | "$schema" | "title" | "description"
            )
        })
    {
        return None;
    }
    let fields = schema["properties"].as_object()?;
    let required = schema["required"].as_array()?;
    if fields.len() != required.len() || !(1..=8).contains(&fields.len()) {
        return None;
    }
    let mut result = Vec::new();
    for (name, field) in fields {
        if !required.iter().any(|id| id == name)
            || field
                .as_object()?
                .keys()
                .any(|k| !matches!(k.as_str(), "type" | "title" | "description" | "enum"))
        {
            return None;
        }
        let title = field["title"].as_str().unwrap_or(name);
        let description = field["description"].as_str().unwrap_or_default();
        let prompt = format!("{title}\n{description}");
        if super::adapters::codex::review_text(name).is_none()
            || super::adapters::codex::review_text(title).is_none()
        {
            return None;
        }
        let options = match field["type"].as_str()? {
            "boolean" if field["enum"].is_null() => vec!["Yes".into(), "No".into()],
            "string" => {
                let list = field["enum"].as_array()?;
                if !(1..=16).contains(&list.len()) {
                    return None;
                }
                list.iter()
                    .map(|v| {
                        let v = v.as_str()?;
                        (label(v)? == v && !v.trim().is_empty()).then(|| v.to_string())
                    })
                    .collect::<Option<Vec<_>>>()?
            }
            _ => return None,
        };
        result.push(Question {
            id: name.clone(),
            header: label(params["message"].as_str()?)?,
            prompt: label(&prompt)?,
            options,
            ..Default::default()
        });
    }
    Some(result)
}

pub(super) fn form_result(params: &Value, decision: Decision) -> Value {
    let Decision::Answer { answers } = decision else {
        return json!({"action":"cancel"});
    };
    let Some(fields) = params["requestedSchema"]["properties"].as_object() else {
        return json!({"action":"cancel"});
    };
    if answers.len() != fields.len() {
        return json!({"action":"cancel"});
    }
    let mut values = serde_json::Map::new();
    for ((name, field), answer) in fields.iter().zip(answers) {
        let [v] = answer.as_slice() else {
            return json!({"action":"cancel"});
        };
        let value = match field["type"].as_str() {
            Some("boolean") if matches!(v.as_str(), "Yes" | "No") => json!(v == "Yes"),
            Some("string")
                if field["enum"]
                    .as_array()
                    .is_some_and(|options| options.iter().any(|option| option == v)) =>
            {
                json!(v)
            }
            _ => return json!({"action":"cancel"}),
        };
        values.insert(name.clone(), value);
    }
    json!({"action":"accept","content":values})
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
            (
                Detail::Input { questions } | Detail::Form { questions },
                Decision::Answer { answers },
            ) => {
                questions.len() == answers.len()
                    && questions.iter().zip(answers).all(|(q, a)| {
                        !a.is_empty()
                            && a.len() <= if q.multiple { q.options.len() + 1 } else { 1 }
                            && a.iter().enumerate().all(|(i, v)| {
                                !v.trim().is_empty()
                                    && v.len() <= 4096
                                    && !a[..i].contains(v)
                                    && (q.free || q.options.contains(v))
                            })
                            && a.iter().filter(|v| !q.options.contains(v)).count() <= 1
                    })
            }
            _ => false,
        }
    }
}

impl Agent {
    pub(super) fn notice(&self, sid: &str, kind: &str, id: &str) {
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
        let kind = if matches!(&req.detail, Detail::Input { .. } | Detail::Form { .. }) {
            "input"
        } else {
            "approval"
        };
        let ttl = req
            .timeout_ms
            .map(Duration::from_millis)
            .unwrap_or(TTL)
            .min(TTL);
        let mut incoming = Some(req);
        let inserted = self.with(|s| {
            if s.data.budgets.stopping(sid)
                || s.adapter_ids.get(sid) != Some(&generation)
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
                expires: Instant::now() + ttl,
                request: incoming.take().unwrap(),
            });
            true
        });
        if let Some(req) = incoming {
            let _ = (req.reply)(Decision::Cancel);
        }
        if !inserted {
            return;
        }
        self.changed(sid);
        self.notice(sid, kind, &ticket);
        let weak = std::sync::Arc::downgrade(&self.0);
        let sid = sid.to_string();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(ttl).await;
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
                let _ = (p.request.reply)(Decision::Cancel);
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
                if s.data.budgets.stopping(sid)
                    || s.stopping.contains(sid)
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
        let result = (p.request.reply)(decision);
        self.changed(sid);
        result.map_err(|_| "Provider reply could not be confirmed.".into())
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
            .map(|p| json!({"ticket":p.ticket,"detail":p.request.detail,"remaining":p.expires.saturating_duration_since(Instant::now()).as_millis()}))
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

#[test]
fn question_shapes_and_privacy() {
    let items = json!([
        {"id":"a","header":"Quota","question":"Which token budget?\nApplies to this task.","options":[{"label":"Off"},{"label":"5k","description":"Small"},{"label":"10k"}]},
        {"id":"b","question":"Format","options":[{"label":"PNG"},{"label":"JSON"}],"multiSelect":true}
    ]);
    let parsed = questions(&items, false).unwrap();
    assert_eq!(parsed[0].descriptions[1], "Small");
    assert_eq!(parsed[1].options.len(), 2);
    assert!(!parsed[1].multiple);
    assert!(questions(&items, true).unwrap()[1].multiple);
    assert!(questions(
        &json!([{"id":"a","question":"Secret","isSecret":true}]),
        false
    )
    .is_none());
    assert!(questions(&json!([items[0], items[0]]), false).is_none());
    assert_eq!(label("token=private").unwrap(), "[redacted]");
}

#[test]
fn required_form_preserves_boolean_and_declines_unknown_constraints() {
    let mut params = json!({"mode":"form","message":"Choose the test mode","requestedSchema":{
        "type":"object","properties":{"lint":{"type":"boolean"},"report":{"type":"string","enum":["short","long"]}},
        "required":["lint","report"]}});
    assert_eq!(form(&params).unwrap().len(), 2);
    let submit = |v: &str| Decision::Answer {
        answers: vec![vec![v.into()], vec!["short".into()]],
    };
    assert_eq!(
        form_result(&params, submit("No")),
        json!({"action":"accept","content":{"lint":false,"report":"short"}})
    );
    assert_eq!(form_result(&params, submit("invalid"))["action"], "cancel");
    assert_eq!(form_result(&params, Decision::Cancel)["action"], "cancel");
    params["requestedSchema"]["properties"]["report"]["pattern"] = json!("long");
    assert!(form(&params).is_none());
    params["mode"] = json!("url");
    assert!(form(&params).is_none());
}
