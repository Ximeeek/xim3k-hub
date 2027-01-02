//! Contract between the orchestrator and provider drivers, following the shape of
//! T3 Code's provider adapters (MIT, https://github.com/pingdotgg/t3code).
use crate::{
    agent::{Effort, Mode, ModelInfo, Status},
    usage::Limits,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{path::PathBuf, sync::Arc};

pub type Emit = Arc<dyn Fn(Event) + Send + Sync>;

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum ToolState {
    Started,
    Done,
    Error,
}

/// Token buckets for a turn. Input excludes cache buckets.
#[derive(Serialize, Deserialize, Clone, Copy, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Included in output, never add again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u64>,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub cost_usd: Option<f64>,
}

impl TokenUsage {
    pub fn accumulate(&mut self, usage: Self) {
        self.input_tokens += usage.input_tokens;
        self.output_tokens += usage.output_tokens;
        if let Some(n) = usage.reasoning_tokens {
            self.reasoning_tokens =
                Some(self.reasoning_tokens.unwrap_or_default().saturating_add(n))
        }
        self.cache_read_tokens += usage.cache_read_tokens;
        self.cache_write_tokens += usage.cache_write_tokens;
        if let Some(cost) = usage.cost_usd {
            self.cost_usd = Some(self.cost_usd.unwrap_or_default() + cost);
        }
    }

    pub fn has_tokens(self) -> bool {
        self.input_tokens | self.output_tokens | self.cache_read_tokens | self.cache_write_tokens
            != 0
    }
}

/// Serializes to the `agent-event` payload the frontend already understands.
#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    #[serde(skip)]
    Request(super::requests::Request),
    #[serde(skip)]
    Resolved(Value),
    Status {
        status: Status,
    },
    /// The provider's own id for this conversation (passed back as `Launch::resume`).
    Session {
        provider_session_id: String,
        model: Option<String>,
    },
    /// Appended to the assistant message `message_id`.
    Text {
        message_id: String,
        delta: String,
    },
    /// Live reasoning delta, excluded from the transcript.
    Thinking {
        message_id: String,
        delta: String,
    },
    /// `started` then `done`/`error` with the same `tool_use_id`.
    Tool {
        tool_use_id: String,
        name: String,
        input: Value,
        state: ToolState,
        output: Option<String>,
    },
    /// Latest cumulative token buckets for the active turn.
    Tokens {
        usage: TokenUsage,
    },
    Context {
        used: u64,
        capacity: Option<u64>,
    },
    /// Fresh plan limits.
    Usage(Limits),
    /// Provider confirmed this exact turn was interrupted.
    Interrupted {
        duration_ms: u64,
        usage: Option<TokenUsage>,
    },
    /// Turn finished. Follow with `Status { status: Idle }`.
    Done {
        duration_ms: u64,
        cost_usd: Option<f64>,
        usage: Option<TokenUsage>,
    },
    /// Turn failed. Follow with `Status { status: Error }`.
    Error {
        message: String,
    },
    Retrying {
        attempt: u8,
        total: u8,
    },
    RetryExhausted {
        message: String,
    },
    /// The provider process died; the orchestrator drops the adapter so the next send reopens it.
    Exited,
}

/// HTTP MCP server a provider session must be given (sub-agent tools).
#[derive(Clone)]
pub struct McpEndpoint {
    pub name: &'static str,
    pub url: String,
    pub token: String,
}

pub struct Launch {
    pub cwd: PathBuf,
    pub ephemeral: bool,
    pub policy: super::requests::Policy,
    /// Extra environment (provider profile directory).
    pub env: Vec<(String, String)>,
    /// Resolved provider executable.
    pub cli: PathBuf,
    pub resume: Option<String>,
    pub mcp: Option<McpEndpoint>,
    /// Extra system instructions (how to use sub-agents).
    pub instructions: Option<String>,
    pub emit: Emit,
}

pub struct Image {
    pub mime: String,
    pub path: PathBuf,
}

/// Settings are the session's current ones; the adapter applies what changed.
pub struct Turn<'a> {
    pub prompt: &'a str,
    pub images: &'a [Image],
    /// `None` = provider default.
    pub model: Option<&'a str>,
    pub effort: Option<Effort>,
    pub mode: Mode,
}

/// One live provider conversation. Dropping it must kill its processes.
pub type CompactReply = std::sync::mpsc::Sender<Result<(), String>>;
pub trait Adapter: Send {
    fn compact(&mut self, _reply: CompactReply) -> Result<(), String> {
        Err("This adapter does not support native context compaction.".into())
    }
    /// Starts a turn and returns without waiting for it; progress arrives through `Launch::emit`.
    fn send(&mut self, turn: &Turn) -> Result<(), String>;
    /// Only adapters with correlated in-turn input may implement this.
    fn steer(&mut self, _prompt: &str) -> Result<(), String> {
        Err("This provider cannot steer an active turn.".into())
    }
    fn interrupt(&mut self) -> Result<(), String>;
}

/// Context for lookups that do not belong to a conversation.
pub struct Probe {
    pub cli: PathBuf,
    pub env: Vec<(String, String)>,
}

pub struct Driver {
    /// Stored in provider instances (`claude`, `codex`, `gemini`, ...).
    pub kind: &'static str,
    pub label: &'static str,
    /// Executable names, first found wins.
    pub binaries: &'static [&'static str],
    /// Env var that relocates the CLI's profile, for multiple accounts.
    pub home_env: Option<&'static str>,
    /// Arguments that sign the CLI in (run in a console window).
    pub login_args: &'static [&'static str],
    pub open: fn(Launch) -> Result<Box<dyn Adapter>, String>,
    /// Blocking; may take seconds.
    pub models: fn(&Probe) -> Result<Vec<ModelInfo>, String>,
    /// Blocking; never spends model tokens.
    pub usage: fn(&Probe) -> Result<Limits, String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::Agent;
    use serde_json::json;
    use std::sync::mpsc;

    #[test]
    fn thinking_reaches_agent_event_without_changing_persisted_transcript() {
        let dir = tempfile::tempdir().unwrap();
        let agent = Agent::new(dir.path());
        let provider = agent.view().providers[0].id.clone();
        let project = agent
            .create_project(dir.path().to_str().unwrap(), None)
            .unwrap();
        let session = agent.create_session(&project.id, &provider, None).unwrap();
        let (tx, rx) = mpsc::channel();
        assert!(agent
            .0
            .emitter
            .set(Box::new(move |name, payload| {
                tx.send((name.to_owned(), payload)).unwrap();
            }))
            .is_ok());
        agent.with(|state| state.adapter_ids.insert(session.id.clone(), 42));

        agent.on_adapter_event(
            &session.id,
            42,
            Event::Thinking {
                message_id: "m1".into(),
                delta: "private reasoning".into(),
            },
        );
        assert_eq!(
            rx.try_recv().unwrap(),
            (
                "agent-event".into(),
                json!({
                    "sessionId": session.id,
                    "event": { "kind": "thinking", "messageId": "m1", "delta": "private reasoning" }
                })
            )
        );
        assert!(!agent.with(|state| state.dirty_data));
        assert!(agent.get_session(&session.id).unwrap().messages.is_empty());

        agent.on_adapter_event(
            &session.id,
            42,
            Event::Text {
                message_id: "m1".into(),
                delta: "answer".into(),
            },
        );
        agent.flush().unwrap();
        let messages = Agent::new(dir.path())
            .get_session(&session.id)
            .unwrap()
            .messages;
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].text, "answer");
    }
}
