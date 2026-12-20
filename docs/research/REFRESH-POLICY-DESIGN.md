# Client refresh policy

> **Historical evidence.** See the [current guide](../CLIENT-RESTARTS.md) for supported behavior.

`src-tauri/src/client_refresh.rs` describes the least disruptive known way to
apply a saved MCP configuration. It is presentation and runtime policy, not an
external process controller and not a receipt proving a live tool connection.

## IPC contract

`policy(client_id)` returns `RefreshPolicy { mode, label, instructions }`.
The serializable modes are `automatic`, `client-action`, `new-session`,
`app-restart`, and `manual`. `Default` and unrecognized client IDs resolve to
`manual` / **Refresh needed**. Only exact known IDs inherit a capability; future,
remote, or similarly named variants must be researched separately.

| Current configuration target | Preferred mode | Meaning |
| --- | --- | --- |
| Cline extension in VS Code, Insiders, Cursor, Windsurf | Automatic | The existing extension settings file is watched; changed server definitions are reconciled. |
| Roo extension in those editors | Automatic | Created/changed settings events reconcile server additions and removals. |
| Zed | Automatic | Directory settings events update the settings store and reconcile context servers. |
| Codex shared CLI / IDE / app | New session | MCP-only app-server reload exists, but an arbitrary external hub cannot write to an owning stdio channel. Prefer an available owning-client refresh control, otherwise a new session. |
| Claude Code | Client action | Reconnect from the owning MCP controls; isolated control-protocol testing can discover a newly saved user definition. New conversation is fallback. |
| Claude Desktop and Store | Client action | MCP reload is surface/version dependent. Code-session reload can end work; no silent application-wide reload is promised. |
| Antigravity current and legacy | Client action | Current CLI manager reloads config; app controls can restart an MCP server. Legacy versions remain conditional. |
| Cursor IDE | Automatic | Its shipped editor bundle watches the global config. It may defer MCP launch to trust/on-demand rules; a model turn can still need a new conversation. Cursor CLI remains unverified. |
| Windsurf channels | Client action | Use the documented settings Refresh, then start a new agent conversation if required. |
| Copilot shared CLI / VS Code | Client action | Editor discovery can react to files, while native agent sessions can retain their original definitions. |
| VS Code editor-managed legacy targets | Automatic | The config watcher reconciles definitions and the host manages MCP processes. Normal autostart/trust policy and an active agent's cached tool list still apply. |
| Gemini CLI | New session | Tested `/mcp reload` reconnects the cached definitions; it does not reread newly written server definitions. |
| Cline CLI | Client action | CLI runtime differs from the watched editor extension. A new session remains fallback where reload is unavailable. |
| Devin | New session | `/mcp` can inspect servers; external live definition reload remains unverified. |
| Continue | Manual | The hub target remains export-only YAML. Continue's extension watches its own YAML and reconciles MCP connections, but the hub does not edit that file. |

No currently mapped client uses `app-restart` as its preferred method. That mode
remains available for a future client whose only verified method requires it.
A trusted GUI restart can be offered separately as an explicit last resort.
The policy does not authorize forced termination, input injection, approval
bypass, changing discovery settings, or restarting an active agent session.

## Pending state and evidence

The hub's configuration-write receipt describes which process generations were
running during the write. A live generation does not prove a stale tool list;
conversely, a file watcher or an elapsed debounce does not prove successful
startup, trust approval, or refresh of an active turn. Therefore `automatic`
must not be presented as a verified live MCP connection. Retaining raw pending
tracking allows later observation without falsely requiring a full app restart.

The runtime integrates this policy independently of safe config ownership,
encrypted backups, exact-write verification, and graph inclusion preferences.
Neither the preferred refresh mechanism nor an apparent client action grants
permission to overwrite unrelated configuration.

## Validation

The module contains unit tests for exact-ID watcher selection, conservative
unknown fallback, session versus application restart, Gemini's cached-definition
limitation, export-only labels, and the stable serialized IPC modes. Source and
isolated protocol evidence lives in the sibling per-client research reports.
Compilation and the complete runtime regression run are coordinated with the
main integration to avoid concurrent Rust build mutation.
