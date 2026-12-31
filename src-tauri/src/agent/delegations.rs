//! Sub-agent orchestration and MCP `Delegator` implementation.
use super::{
    adapter::McpEndpoint,
    cap, lock,
    mcp::{self, Delegator},
    providers, Agent, SendOpts, ToolCall, MAX_PROMPT_CHARS, MAX_TOOL_OUTPUT,
};
use serde_json::json;
use std::{
    collections::{HashMap, VecDeque},
    sync::{mpsc, Arc, Weak},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub(super) const MAX_CHILDREN_PER_INSTANCE: usize = 3;
pub(super) const MAX_CHILDREN_PER_PARENT: usize = 8;
pub(super) const CHILD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const CHILD_TIMEOUT_MESSAGE: &str = "The sub-agent timed out after 30 minutes.";
const MAX_DELEGATE_INPUT: usize = 500;

#[derive(Clone)]
pub(super) struct Job {
    pub task_id: String,
    pub parent: String,
    pub instance: String,
    pub name: String,
    pub prompt: String,
    pub model: Option<String>,
    pub title: String,
}

impl Job {
    fn tool(&self, child: &str, state: &str, output: Option<String>) -> ToolCall {
        ToolCall {
            tool_use_id: format!("delegate-{child}"),
            name: self.name.clone(),
            input: json!(cap(&self.prompt, MAX_DELEGATE_INPUT)),
            state: state.into(),
            output,
        }
    }
}

pub(super) struct RunningChild {
    pub job: Job,
    pub _done: mpsc::Sender<()>,
}

pub(super) struct TaskRecord {
    pub info: mcp::TaskInfo,
    pub parent: String,
    pub child_session_id: Option<String>,
}

#[derive(Default)]
pub(super) struct Delegations {
    pub queue: VecDeque<Job>,
    pub running: HashMap<String, RunningChild>,
    pub tasks: HashMap<String, TaskRecord>,
}

impl Delegations {
    fn has_slot(&self, job: &Job) -> bool {
        let running = || self.running.values().map(|r| &r.job);
        running().filter(|j| j.instance == job.instance).count() < MAX_CHILDREN_PER_INSTANCE
            && running().filter(|j| j.parent == job.parent).count() < MAX_CHILDREN_PER_PARENT
    }
}

fn is_terminal(state: mcp::TaskState) -> bool {
    matches!(
        state,
        mcp::TaskState::Done | mcp::TaskState::Error | mcp::TaskState::Cancelled
    )
}

/// Breaks the `Agent -> McpServer -> Delegator -> Agent` reference cycle so `McpServer` shuts down on drop.
struct WeakDelegator(Weak<super::Inner>);

impl mcp::Delegator for WeakDelegator {
    fn agents(&self, caller: &str) -> Vec<mcp::AgentInfo> {
        self.0
            .upgrade()
            .map(Agent)
            .map_or_else(Vec::new, |a| a.agents(caller))
    }
    fn delegate(
        &self,
        caller: &str,
        request: mcp::DelegateRequest,
    ) -> Result<mcp::TaskInfo, String> {
        let agent = self.0.upgrade().map(Agent).ok_or("Agent is stopped.")?;
        agent.delegate(caller, request)
    }
    fn status(
        &self,
        caller: &str,
        task_id: &str,
        wait: Option<Duration>,
    ) -> Result<mcp::TaskInfo, String> {
        let agent = self.0.upgrade().map(Agent).ok_or("Agent is stopped.")?;
        agent.status(caller, task_id, wait)
    }
    fn cancel(&self, caller: &str, task_id: &str) -> Result<mcp::TaskInfo, String> {
        let agent = self.0.upgrade().map(Agent).ok_or("Agent is stopped.")?;
        agent.cancel(caller, task_id)
    }
}

impl mcp::Delegator for Agent {
    fn agents(&self, caller: &str) -> Vec<mcp::AgentInfo> {
        self.with(|s| {
            let Ok(session) = s.session(caller) else {
                return Vec::new();
            };
            if session.parent_session_id.is_some() {
                return Vec::new();
            }
            s.data
                .providers
                .iter()
                .filter(|p| p.allow_sub_agent)
                .map(|p| mcp::AgentInfo {
                    id: p.id.clone(),
                    label: p.label.clone(),
                    kind: p.kind.clone(),
                })
                .collect()
        })
    }

    fn delegate(
        &self,
        caller: &str,
        request: mcp::DelegateRequest,
    ) -> Result<mcp::TaskInfo, String> {
        let model = request
            .model
            .map(|m| {
                let trimmed = m.trim();
                if trimmed.chars().count() > 200 || trimmed.chars().any(char::is_control) {
                    return Err("Invalid model.".to_string());
                }
                Ok((!trimmed.is_empty()).then(|| trimmed.to_owned()))
            })
            .transpose()?
            .flatten();

        let job = self.with(|s| {
            let parent_session = s.session(caller)?;
            if parent_session.parent_session_id.is_some() {
                return Err("Sub-agents cannot delegate further.".to_string());
            }
            if request.task.trim().is_empty() {
                return Err("The prompt is empty.".to_string());
            }
            if request.task.chars().count() > MAX_PROMPT_CHARS {
                return Err("The message is too long.".to_string());
            }
            let target = if request.agent.trim().is_empty() {
                s.provider(&parent_session.provider_instance_id)
                    .ok()
                    .filter(|p| p.allow_sub_agent)
                    .or_else(|| s.data.providers.iter().find(|p| p.allow_sub_agent))
            } else {
                providers::resolve_delegate(&s.data.providers, &request.agent)
            };
            let Some(target) = target else {
                let labels: Vec<&str> = s
                    .data
                    .providers
                    .iter()
                    .filter(|p| p.allow_sub_agent)
                    .map(|p| p.label.as_str())
                    .collect();
                return Err(format!(
                    "Unknown agent '{}'. Available: {}",
                    cap(&request.agent, 100),
                    labels.join(", ")
                ));
            };
            let title = request
                .title
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| request.task.trim());
            let title = cap(title, 60);
            if target.kind != "api" {
                if let Some(reason) =
                    lock(&self.0.usage).exhausted(&target.id, model.as_deref(), super::now_ms())
                {
                    return Err(reason);
                }
            }
            Ok(Job {
                task_id: Uuid::new_v4().to_string(),
                parent: caller.into(),
                instance: target.id.clone(),
                name: format!("Sub-agent \u{b7} {}", target.label),
                prompt: request.task,
                model,
                title,
            })
        })?;

        let task_id = job.task_id.clone();
        let initial = mcp::TaskInfo {
            task_id: task_id.clone(),
            state: mcp::TaskState::Queued,
            result: None,
        };
        {
            let mut d = lock(&self.0.deleg);
            d.tasks.insert(
                task_id.clone(),
                TaskRecord {
                    info: initial.clone(),
                    parent: caller.into(),
                    child_session_id: None,
                },
            );
            d.queue.push_back(job);
        }
        self.pump();
        let info = lock(&self.0.deleg)
            .tasks
            .get(&task_id)
            .map_or(initial, |r| r.info.clone());
        Ok(info)
    }

    fn status(
        &self,
        caller: &str,
        task_id: &str,
        wait: Option<Duration>,
    ) -> Result<mcp::TaskInfo, String> {
        let mut d = lock(&self.0.deleg);
        let rec = d
            .tasks
            .get(task_id)
            .filter(|r| r.parent == caller)
            .ok_or_else(|| "Unknown task.".to_string())?;
        if is_terminal(rec.info.state) || wait.is_none() {
            return Ok(rec.info.clone());
        }
        let deadline = Instant::now() + wait.unwrap_or_default();
        loop {
            let rec = d
                .tasks
                .get(task_id)
                .filter(|r| r.parent == caller)
                .ok_or_else(|| "Unknown task.".to_string())?;
            if is_terminal(rec.info.state) {
                return Ok(rec.info.clone());
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Ok(rec.info.clone());
            };
            let (guard, _) = self
                .0
                .task_changed
                .wait_timeout(d, remaining)
                .unwrap_or_else(|e| e.into_inner());
            d = guard;
        }
    }

    fn cancel(&self, caller: &str, task_id: &str) -> Result<mcp::TaskInfo, String> {
        enum Action {
            Done(mcp::TaskInfo),
            RunningChild(String),
        }
        let action = {
            let mut d = lock(&self.0.deleg);
            let rec = d
                .tasks
                .get(task_id)
                .filter(|r| r.parent == caller)
                .ok_or_else(|| "Unknown task.".to_string())?;
            if is_terminal(rec.info.state) {
                Action::Done(rec.info.clone())
            } else if let Some(child) = rec.child_session_id.clone() {
                Action::RunningChild(child)
            } else {
                if let Some(pos) = d.queue.iter().position(|j| j.task_id == task_id) {
                    d.queue.remove(pos);
                }
                let rec = d.tasks.get_mut(task_id).expect("checked above");
                rec.info.state = mcp::TaskState::Cancelled;
                rec.info.result = Some("Cancelled".into());
                let info = rec.info.clone();
                self.0.task_changed.notify_all();
                Action::Done(info)
            }
        };
        match action {
            Action::Done(info) => Ok(info),
            Action::RunningChild(child) => {
                self.finish_with(&child, mcp::TaskState::Cancelled, Some("Cancelled".into()));
                lock(&self.0.deleg)
                    .tasks
                    .get(task_id)
                    .map(|r| r.info.clone())
                    .ok_or_else(|| "Unknown task.".to_string())
            }
        }
    }
}

impl Agent {
    pub(super) fn start_mcp(&self) {
        self.0.mcp.get_or_init(|| {
            let delegator = Arc::new(WeakDelegator(Arc::downgrade(&self.0)));
            mcp::McpServer::start(delegator).ok()
        });
    }

    pub(super) fn launch_mcp(
        &self,
        sid: &str,
        is_child: bool,
        orchestrator: bool,
    ) -> (Option<McpEndpoint>, Option<String>) {
        if is_child {
            return (None, None);
        }
        let Some(server) = self.0.mcp.get().and_then(Option::as_ref) else {
            return (None, None);
        };
        let Some(endpoint) = self.with(|s| s.session(sid).ok().map(|_| server.endpoint(sid)))
        else {
            return (None, None);
        };
        let agents = self.agents(sid);
        if agents.is_empty() {
            return (
                Some(endpoint),
                Some(
                    "Use `orchestrator_capabilities` to check which sub-agents are available."
                        .into(),
                ),
            );
        }
        let mut lines = vec![
            "You can delegate self-contained subtasks to other coding agents using `delegate_task` (`orchestrator_capabilities` lists them, `task_status` polls/waits, `task_cancel` stops one). Available agents:".to_owned(),
        ];
        for agent in &agents {
            lines.push(format!(
                "- {} ({}, id {})",
                agent.label, agent.kind, agent.id
            ));
        }
        lines.push("Delegated agents work in the same project folder and share your files, but cannot see this conversation, so give each a complete, self-contained task.".into());
        lines.push("They may run in parallel: call `delegate_task` several times in one turn to fan out (use `mode: \"async\"` to launch in parallel, then `task_status` to wait).".into());
        lines.push("Verify each reply and summarize it yourself; do not paste it blindly.".into());
        if !orchestrator {
            lines.push(
                "Prefer delegating independent, well-scoped subtasks and do the rest yourself."
                    .into(),
            );
        }
        (Some(endpoint), Some(lines.join("\n")))
    }

    pub(super) fn revoke_mcp(&self, sid: &str) {
        if let Some(server) = self.0.mcp.get().and_then(Option::as_ref) {
            server.revoke(sid);
        }
    }

    /// Starts every queued delegation that has a free slot (FIFO among eligible ones).
    pub(super) fn pump(&self) {
        loop {
            let mut d = lock(&self.0.deleg);
            let Some(i) = d.queue.iter().position(|j| d.has_slot(j)) else {
                return;
            };
            let Some(job) = d.queue.remove(i) else {
                return;
            };
            // Created while `deleg` lock is held so slot counts stay exact.
            let created = self.with(|s| s.create_child(&job.parent, &job.instance, &job.title));
            let child = match created {
                Ok(child) => child,
                Err(error) => {
                    if let Some(rec) = d.tasks.get_mut(&job.task_id) {
                        rec.info.state = mcp::TaskState::Error;
                        rec.info.result = Some(error);
                        self.0.task_changed.notify_all();
                    }
                    continue;
                }
            };
            if let Some(rec) = d.tasks.get_mut(&job.task_id) {
                rec.info.state = mcp::TaskState::Working;
                rec.child_session_id = Some(child.id.clone());
                self.0.task_changed.notify_all();
            }
            let (tx, rx) = mpsc::channel();
            d.running.insert(
                child.id.clone(),
                RunningChild {
                    job: job.clone(),
                    _done: tx,
                },
            );
            drop(d);
            let agent = self.clone();
            thread::spawn(move || agent.run_child(&child.id, &job, &rx));
        }
    }

    fn run_child(&self, child: &str, job: &Job, done: &mpsc::Receiver<()>) {
        let sent = {
            let d = lock(&self.0.deleg);
            if !d.running.contains_key(child) {
                return;
            }
            self.mirror(&job.parent, child, job.tool(child, "started", None));
            let opts = SendOpts {
                model: job.model.clone(),
                ..Default::default()
            };
            self.send(child, &job.prompt, opts)
        };
        self.emit_state();
        match sent {
            Err(error) => {
                self.finish_with(child, mcp::TaskState::Error, Some(error));
            }
            Ok(()) => {
                if matches!(
                    done.recv_timeout(CHILD_TIMEOUT),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    self.finish_with(
                        child,
                        mcp::TaskState::Error,
                        Some(CHILD_TIMEOUT_MESSAGE.into()),
                    );
                }
            }
        }
    }

    fn mirror(&self, parent: &str, child: &str, tool: ToolCall) {
        if let Some(event) = self.with(|s| s.mirror(parent, child, tool)) {
            self.emit(parent, event);
            self.flush_soon();
        }
    }

    /// Ends a running child's delegation; a no-op for non-child sessions.
    pub(super) fn finish_with(
        &self,
        child: &str,
        terminal: mcp::TaskState,
        error: Option<String>,
    ) -> bool {
        let (job, result_text) = {
            let mut d = lock(&self.0.deleg);
            let Some(running) = d.running.remove(child) else {
                return false;
            };
            if terminal == mcp::TaskState::Cancelled
                || error.as_deref() == Some(CHILD_TIMEOUT_MESSAGE)
            {
                self.interrupt_only(child);
            }
            let result_text = match error {
                Some(err) => Err(err),
                None => Ok(self.with(|s| s.last_turn_text(child))),
            };
            if let Some(rec) = d.tasks.get_mut(&running.job.task_id) {
                match &result_text {
                    Ok(text) => {
                        rec.info.state = mcp::TaskState::Done;
                        rec.info.result = Some(text.clone());
                    }
                    Err(err) => {
                        rec.info.state = if terminal == mcp::TaskState::Cancelled {
                            mcp::TaskState::Cancelled
                        } else {
                            mcp::TaskState::Error
                        };
                        rec.info.result = Some(err.clone());
                    }
                }
                self.0.task_changed.notify_all();
            }
            (running.job, result_text)
        };
        let (state, output) = match &result_text {
            Ok(text) => ("done", cap(text, MAX_TOOL_OUTPUT)),
            Err(err) => ("error", cap(err, MAX_TOOL_OUTPUT)),
        };
        self.mirror(&job.parent, child, job.tool(child, state, Some(output)));
        self.emit_state();
        self.pump();
        true
    }

    /// Cancels a parent's queued delegations and interrupts its running children.
    pub(super) fn cancel_delegations(&self, parent: &str, reason: &str) {
        let running: Vec<String> = {
            let mut d = lock(&self.0.deleg);
            let (queued, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut d.queue)
                .into_iter()
                .partition(|j| j.parent == parent);
            d.queue = kept.into();
            for job in queued {
                if let Some(rec) = d.tasks.get_mut(&job.task_id) {
                    rec.info.state = mcp::TaskState::Cancelled;
                    rec.info.result = Some(reason.into());
                }
            }
            let running: Vec<String> = d
                .running
                .iter()
                .filter(|(_, r)| r.job.parent == parent)
                .map(|(child, _)| child.clone())
                .collect();
            self.0.task_changed.notify_all();
            running
        };
        for child in running {
            self.finish_with(&child, mcp::TaskState::Cancelled, Some(reason.into()));
        }
    }
}
