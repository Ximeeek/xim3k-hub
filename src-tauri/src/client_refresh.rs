//! Least-disruptive configuration refresh guidance for supported local clients.
//!
//! A file watcher or a saved configuration is not an acknowledgement from a
//! running agent. These policies describe the expected mechanism, not proof that
//! tools have loaded. Owning-session RPCs are deliberately not sent to arbitrary
//! personal processes. See docs/research for the versioned supporting evidence.
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RefreshMode {
    Automatic,
    ClientAction,
    NewSession,
    AppRestart,
    Manual,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshPolicy {
    pub mode: RefreshMode,
    pub label: String,
    pub instructions: String,
}

impl Default for RefreshPolicy {
    fn default() -> Self {
        policy("")
    }
}

fn guidance(mode: RefreshMode, label: &str, instructions: &str) -> RefreshPolicy {
    RefreshPolicy {
        mode,
        label: label.into(),
        instructions: instructions.into(),
    }
}

/// Use explicit identities: a new product or variant must not inherit a hot
/// reload promise merely because its ID resembles a supported extension.
pub fn policy(client: &str) -> RefreshPolicy {
    use RefreshMode::{Automatic, ClientAction, Manual, NewSession};
    match client {
        "cline-vscode" | "cline-vscode-insiders" | "cline-cursor" | "cline-windsurf" => guidance(
            Automatic,
            "Automatic refresh",
            "Cline watches its existing MCP settings file and updates the changed servers automatically. Allow it to finish and approve startup in Cline if prompted. If tools remain unavailable, use Cline's MCP server controls before reloading the editor. The hub cannot confirm that a running task has loaded them.",
        ),
        "roo-vscode" | "roo-vscode-insiders" | "roo-cursor" | "roo-windsurf" => guidance(
            Automatic,
            "Automatic refresh",
            "Roo Code watches its MCP settings file and updates added, removed, or changed servers automatically. Approve startup in Roo if prompted. If tools remain unavailable, refresh the affected MCP server in Roo before reloading the editor. The hub cannot confirm that a running task has loaded them.",
        ),
        "zed" => guidance(
            Automatic,
            "Automatic refresh",
            "Zed watches its settings directory and reconciles changed context servers automatically. Only affected MCP servers need to reconnect. Review Zed's MCP controls if tools remain unavailable; the hub cannot confirm that an existing agent thread has loaded them.",
        ),
        "codex" => guidance(
            NewSession,
            "New session needed",
            "Use the owning Codex client's MCP refresh control when available, or start a new Codex session to load the saved definitions. Codex supports MCP-only reload through its owning app-server, but the hub cannot send it through another application's private stdio connection. Keep the application open; a full application restart is a last resort.",
        ),
        "claude-code" => guidance(
            ClientAction,
            "Refresh needed",
            "Open /mcp in the existing Claude Code session and use the affected server's reconnect control when available. A reconnect can reload a newly saved user server definition in supported versions. If the server is not offered, start a new conversation. The hub cannot control another session's input channel; a full application restart is a last resort.",
        ),
        "claude-desktop" | "claude-desktop-store" => guidance(
            ClientAction,
            "Refresh needed",
            "Use Claude's MCP reload controls when available. In a Code session, finish active work before reloading that session's MCP servers; this can restart the session without closing Claude. Availability differs between chat and Code. If the new definitions still do not load, fully quit and reopen Claude only as a last resort.",
        ),
        "antigravity" | "antigravity-legacy" => guidance(
            ClientAction,
            "Refresh needed",
            "In Antigravity CLI, open /mcp to reload the server configuration. In the app or IDE, refresh the MCP list or use the affected server's Restart action; that reconnects the MCP server rather than closing Antigravity. Older versions can require a new session. The hub has no supported external refresh channel for an already-running session.",
        ),
        "cursor" => guidance(
            Automatic,
            "Automatic refresh",
            "Cursor IDE watches its MCP configuration and reconciles added, changed, and removed entries without restarting the editor. It can load the server definition automatically while deferring server startup to its normal demand/trust rules. Start a new agent conversation if the active turn retains an old tool list; the hub cannot confirm tool adoption.",
        ),
        "windsurf" | "windsurf-next" | "windsurf-insiders" => guidance(
            ClientAction,
            "Refresh needed",
            "Use Refresh in this Windsurf channel's MCP server settings, then review the affected server's status. If an existing Cascade conversation keeps its old tool list, start a new conversation. A full editor restart is a last resort; no automatic external refresh was verified for every supported channel.",
        ),
        "copilot" => guidance(
            ClientAction,
            "Refresh needed",
            "Review MCP servers in the owning Copilot client and use its refresh or reconnect control when available. Native Copilot sessions can keep a session-scoped server list, so start a new agent session if the saved definitions are missing. VS Code discovery settings and trust approvals still apply. Keep the editor open; a full restart is a last resort.",
        ),
        "vscode-legacy" | "vscode-insiders-legacy" => guidance(
            Automatic,
            "Automatic refresh",
            "VS Code watches this editor-managed MCP file for added and removed definitions without restarting the editor. Its normal MCP demand, trust, and launch rules still apply. Start a new agent session if an active turn retains the old tool list. The hub cannot confirm that the MCP started or was adopted.",
        ),
        "gemini-cli" => guidance(
            NewSession,
            "New session needed",
            "Start a new Gemini CLI session for added or removed server definitions. In tested versions, /mcp reload (also called refresh) reconnects servers already known to the current session; it does not reread newly written settings definitions. Dynamic tools from an already-connected server can update live. No full editor or terminal application restart is needed.",
        ),
        "cline-cli" => guidance(
            ClientAction,
            "Refresh needed",
            "Review MCP servers in Cline CLI and use its available reconnect or refresh controls. If the new definition is not discovered, start a new Cline session. The CLI and editor extension have different runtimes; the extension's settings watcher does not prove that the CLI reloads this file automatically. A full host application restart is a last resort.",
        ),
        "devin" => guidance(
            NewSession,
            "New session needed",
            "Review the saved server in Devin's /mcp list. If it is missing, start a new Devin Local or CLI session. A live external reload of newly written definitions has not been verified for all supported versions; /mcp listing alone does not confirm a refresh. A full IDE or terminal application restart is a last resort.",
        ),
        "continue" => guidance(
            Manual,
            "Manual setup",
            "The hub offers export only because Continue's user configuration is YAML. After you add the definition through Continue's supported configuration UI, its extension watches config.yaml and reconciles server connections without restarting the editor. A live agent turn may still need a new session.",
        ),
        _ => guidance(
            Manual,
            "Refresh needed",
            "Configuration changes are saved. Use the owning client's MCP refresh or reconnect control first, then a new session if needed. No automatic reload mechanism is verified for this client. Fully restarting the application is a last resort.",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_proven_local_extension_and_settings_watchers_are_automatic() {
        for client in [
            "cline-vscode",
            "cline-vscode-insiders",
            "cline-cursor",
            "cline-windsurf",
            "roo-vscode",
            "roo-vscode-insiders",
            "roo-cursor",
            "roo-windsurf",
            "cursor",
            "vscode-legacy",
            "vscode-insiders-legacy",
            "zed",
        ] {
            let result = policy(client);
            assert_eq!(result.mode, RefreshMode::Automatic, "{client}");
            assert_eq!(result.label, "Automatic refresh");
            assert!(result.instructions.contains("cannot confirm"), "{client}");
        }
        for client in ["cline-cli", "copilot"] {
            assert_ne!(policy(client).mode, RefreshMode::Automatic, "{client}");
        }
    }

    #[test]
    fn unknown_variants_do_not_inherit_hot_reload_claims() {
        for client in [
            "",
            "future-client",
            "cline-vscode-future",
            "roo-remote",
            "Zed",
        ] {
            let result = policy(client);
            assert_eq!(result.mode, RefreshMode::Manual, "{client}");
            assert_eq!(result.label, "Refresh needed");
            assert!(result.instructions.contains("last resort"));
        }
        assert_eq!(RefreshPolicy::default().mode, RefreshMode::Manual);
    }

    #[test]
    fn session_reload_is_distinct_from_application_restart() {
        for client in ["codex", "gemini-cli", "devin"] {
            assert_eq!(policy(client).mode, RefreshMode::NewSession, "{client}");
        }
        for client in [
            "codex",
            "claude-code",
            "claude-desktop",
            "claude-desktop-store",
            "antigravity",
            "antigravity-legacy",
            "windsurf",
            "windsurf-next",
            "windsurf-insiders",
            "copilot",
            "gemini-cli",
            "cline-cli",
            "cline-vscode",
            "roo-vscode",
            "zed",
            "continue",
            "devin",
        ] {
            assert_ne!(policy(client).mode, RefreshMode::AppRestart, "{client}");
            assert!(!policy(client).instructions.is_empty(), "{client}");
        }
    }

    #[test]
    fn gemini_known_server_reload_does_not_promise_new_definition_discovery() {
        let result = policy("gemini-cli");
        assert_eq!(result.mode, RefreshMode::NewSession);
        assert!(result.instructions.contains("does not reread"));
        assert!(result.instructions.contains("already-connected"));
    }

    #[test]
    fn export_only_and_client_actions_keep_distinct_labels() {
        assert_eq!(policy("continue").label, "Manual setup");
        for client in [
            "claude-code",
            "claude-desktop",
            "claude-desktop-store",
            "antigravity",
            "antigravity-legacy",
            "windsurf",
            "windsurf-next",
            "windsurf-insiders",
            "copilot",
            "cline-cli",
        ] {
            assert_eq!(policy(client).mode, RefreshMode::ClientAction, "{client}");
            assert_eq!(policy(client).label, "Refresh needed", "{client}");
        }
    }

    #[test]
    fn ipc_contract_uses_stable_kebab_case_modes() {
        let value = serde_json::to_value(policy("claude-code")).unwrap();
        assert_eq!(value["mode"], "client-action");
        assert_eq!(value["label"], "Refresh needed");
        assert_eq!(value.as_object().unwrap().len(), 3);
        for (mode, expected) in [
            (RefreshMode::Automatic, "automatic"),
            (RefreshMode::ClientAction, "client-action"),
            (RefreshMode::NewSession, "new-session"),
            (RefreshMode::AppRestart, "app-restart"),
            (RefreshMode::Manual, "manual"),
        ] {
            assert_eq!(serde_json::to_value(mode).unwrap(), expected);
        }
    }
}
