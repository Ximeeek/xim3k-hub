# Applying MCP configuration changes in AI clients

Saving a client configuration does not prove that a running AI client loaded the
new server definition. The hub records process generations around each actual
connection change, then applies the explicit refresh policy for that client.

## Status and client guidance

The UI distinguishes **Automatic refresh**, **Refresh needed**, and **New
session needed**. Verified file-watcher clients do not receive a misleading
app-restart warning. Other policies keep a pending state while a process that
predates the config change remains open. The hub clears that state after a
successful scan confirms those process generations have ended; process creation
time and a hash of the executable image path protect against PID reuse.

When Connect reports a pending refresh for a running client, the hub opens
**Refresh MCP servers** if its policy calls for a client action or new session.
The pending state can come from an earlier configuration change; a no-op write
does not create a new ownership receipt. The dialog describes the least
disruptive client-specific step first. **Done** defers the action; **Restart app
(last resort)** appears only when one verified standalone host can be closed
safely. Verified automatic-watcher clients do not get the restart dialog.

Visible client cards rescan every five seconds and when the hub regains focus.
**Scan again** requests a manual check. A configured entry is evidence of saved
configuration only: it is not proof of startup, trust approval, a live transport,
or an active tool call. The [native policy](../src-tauri/src/client_refresh.rs) selects each mode. For dated observations see the [refresh
policy research](research/REFRESH-POLICY-DESIGN.md) and its
[client-specific evidence](research/AI-CLIENT-MCP-HOT-REFRESH-2026-12-08.md).

| Client or integration | Preferred next step |
| --- | --- |
| Cline extension, Roo Code extension, Cursor IDE, VS Code editor-managed MCP, Zed | Keep the app open; the verified watcher reconciles its settings. Check the client's MCP controls if the server does not start. A running agent turn may still need a new session. |
| Codex | **New session needed**. Use the owning client's refresh control if available, otherwise start a new session. An external hub cannot send reload to an unrelated stdio session. |
| Claude Code and Claude Desktop | Use the owning session's MCP reconnect/reload control when available; a new conversation or full app reopen may be needed for unsupported surfaces. |
| Antigravity | Use `/mcp` in CLI or refresh/restart the affected MCP server in the app/IDE. |
| Windsurf and GitHub Copilot | Use the client's refresh/reconnect control, then start a new agent conversation if its tool list is stale. |
| Gemini CLI and Devin | Start a new session when newly saved server definitions are absent. Gemini's `/mcp reload` only reconnects definitions already known to that session. |
| Cline CLI | Use its own refresh/reconnect controls or start a new session; the editor extension's watcher does not apply to the CLI. |
| Continue | Apply the exported YAML through Continue's supported configuration flow; the hub does not edit its global YAML. |

## Safe application restart

Windows process discovery uses native process/window APIs. A bounded local query
classifies supported Node/Bun CLI entrypoints without returning command lines to
the renderer, saving them in receipts, or logging them. Client names come from a
fixed product allowlist rather than arbitrary window titles.

Automatic restart is limited to one verified standalone native Codex or Claude
desktop host in a recognized product directory. The confirmation asks the user
to finish prompts and save work. The backend checks tracked MCP activity under
the activity gates, revalidates process identities, and requests normal window
closure. It does not force-kill clients. If the host refuses to exit, keeps a
tray process alive, or cannot be verified, the change remains pending with
manual instructions. Reopening uses the previously verified executable; the
renderer cannot supply a command, path, PID, or argument list.

CLI sessions, editor integrations, T3 Code hosts, multiple application hosts,
and unsupported installations need their owning client/session controls.
Terminating an editor-owned Codex sidecar could interrupt its provider session,
so the hub does not do that. Other clients remain untouched.

Restart receipts store process IDs, creation timestamps, image-path hashes, and
schema flags. They omit prompts, tool payloads, window titles, command lines,
paths, account names, and environment values. A failed inspection cannot clear a
pending generation. If an earlier scan was unknown, the next successful scan
establishes a conservative baseline before clearing the state.

## Validation boundary

Process classification and generation transitions have Rust regression tests.
The source/debug WebView smoke runner uses real Tauri IPC, isolated client
configuration files, and synthetic process snapshots. It covers client prompts,
deferral, generation changes, manual T3 behavior, stopped-client setup,
nested-dialog focus/Escape, and the custom motion menu. Its restart command refuses
to close real processes.

No test closes or restarts the user's AI apps. Live closure/relaunch, vendor
unsaved-work and tray behavior, external MCPs, untracked non-MCP work, and every
client distribution are not claimed as verified. Non-Windows process restart
support remains manual. Another client action can start new work after the idle
preflight; no vendor-independent protocol freezes all AI activity.
