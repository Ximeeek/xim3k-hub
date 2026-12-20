# AI-client MCP refresh research and verdict

> **Historical evidence.** See the [current guide](../CLIENT-RESTARTS.md) for supported behavior.

Date: 2026-12-08  
Research baseline: Xim3k Hub 0.6.2; the resulting refresh-policy UI and runtime were integrated in 0.6.3
Purpose: determine which supported clients can discover changed MCP definitions without restarting the full AI application, test those claims against shipped/source behavior, and make the hub show a conservative client-specific next step.

## Executive verdict

There is no universal external “reload every AI client” command. Three events must stay distinct:

1. A client notices that its configuration file changed.
2. The client starts, stops, or replaces the MCP process.
3. An active agent turn receives the updated tool schema and can call it.

Several local IDE extensions and editors reconcile configuration while they stay open. Codex, Claude Code, Gemini CLI, Copilot CLI, Antigravity, and other clients expose useful in-process refresh methods, but they belong to the running client's own session or private control transport. A separate hub cannot safely invoke those methods against a normal stdio-only process. A new conversation can be needed even when the process and MCP server already refreshed.

The hub now labels pending configuration using a per-client refresh policy. It treats verified watcher-based editor integrations as automatic and avoids marking their entire app as needing restart. Other clients get a specific client action or new-session instruction. A full application restart is offered only as an explicit last resort when a trusted GUI process can be restarted safely. A saved file or a successful reload request is never described as proof that an active agent loaded the new tools.

A stable hub-owned MCP gateway is the strongest architecture for future installs: connect the gateway once, then update its server pool internally. A D:-isolated prototype passed seven protocol checks, including live additions/removals and `notifications/tools/list_changed`. It is research only; production rollout would change the visible tool/approval surface and needs an explicit migration plan plus tests proving each client handles the notification.

## Client matrix

“App restart” refers to closing the whole visible client. “New session” means starting a conversation/agent turn inside the still-open app or CLI. Automatic means an installed client component watches the exact configuration surface used by the hub; it does not assert that an active model turn adopted the new tool list.

| Hub target | Tested or inspected surface | Preferred refresh path | Whole-app restart required? | Confidence and boundary |
| --- | --- | --- | --- | --- |
| Cline in VS Code, Insiders, Cursor, Windsurf | Cline 4.1.28 source, file watcher | Automatic file reconciliation; use Cline controls if startup needs approval | No | Source confirms watcher and MCP manager diff. Existing settings file is required; the active task's tool snapshot is not observed by the hub. |
| Roo Code in VS Code, Insiders, Cursor, Windsurf | Roo 3.53.0 source, editor watcher | Automatic add/change handling; refresh the affected server if needed | No | Source confirms `onDidChange` and `onDidCreate`. Existing/default storage only; custom paths and active task behavior were not tested. |
| Zed | Zed source commit `b918b8e` and settings-store tests | Automatic settings reconciliation; only affected MCP process reconnects | No | Source and tests cover create/change/remove and server reconciliation. Does not prove an active turn has re-planned. |
| Cursor IDE | Cursor 3.27.22 shipped renderer and source commit `b1aa50c` | Automatic global config watcher; normal trust/on-demand server startup applies | No | Inspected bundle reconciles add/update/delete. Cursor CLI/hosted agents were not included in that claim. |
| VS Code / Insiders editor-managed `mcp.json` | VS Code Stable 1.148.0 isolated extension-host test | Automatic config discovery; normal autostart/trust policy controls transport start | No | Isolated test observed file events and add/change/remove with editor open. Starting a changed server followed the normal demand policy. It did not prove every Copilot chat refreshes its model snapshot. |
| Continue | Continue 1.3.40 source | Its extension watches `config.yaml` and reconciles connections; hub target remains export only | No after user applies YAML | Hub does not write Continue YAML. Continue watcher does not make the hub's unsupported JSON target a connection. |
| Codex shared CLI / IDE / desktop | Codex 0.172.0 isolated app-server tests | `config/mcpServer/reload` on owning multi-client app-server; otherwise owning refresh action or a new session | Not when an authorized socket exists | Same-process/same-thread reload passed through an isolated Unix-socket control. The inspected running Codex instance used stdio and its conventional socket refused connection; no safe external reload path existed for that instance. |
| Claude Code CLI / IDE | Claude Code 2.1.337 and SDK 0.3.337 isolated control protocol | `/mcp` reconnect in the owning session; new conversation fallback | No for supported reconnect | Same-PID reconnect discovered a new definition and applied a changed definition after its file settled. A separate hub cannot write another process's stdin/control stream. Removal was not equivalent to reconnect and needs owning-session reconciliation. |
| Claude Desktop / Store | Claude Desktop 6.28899.6.0 installed bundle and first-party docs | Regular chat: fully quit/reopen. Code tab: per-session MCP reload when idle/allowed | Chat: yes. Code tab: no Desktop restart | Code reload uses private IPC and can end/restart that Code session. The file watcher only marked drift. No supported external Hub control was found. |
| Antigravity CLI | CLI 1.5.19 docs and isolated fixture | `/mcp` reload in the owning CLI | No app restart | CLI manager supports its own in-process reload; no external channel for a sibling hub was identified. |
| Antigravity app/current and legacy config | App 2.35.2 isolated language-server test and docs | Use MCP manager refresh; targeted per-server restart for an existing server | No visible app restart | Full internal refresh discovered a new server but restarted existing MCP processes. `shallow:true` returned success without loading a new definition. Its local RPC requires in-memory CSRF held by the app main process; the hub must not scrape or synthesize it. Legacy release behavior remains conditional. |
| Windsurf stable/Next/Insiders | Current docs and channel-specific configuration | Settings **Refresh**, then a new Cascade conversation if its tool list is stale | Usually no; restart is fallback | Official guide documents Refresh. No current Windows binary was available for a live build-matched test. |
| GitHub Copilot CLI and VS Code Copilot | Copilot CLI 1.0.122 isolated config test; VS Code source | `/mcp reload` inside CLI; use editor MCP controls or a new agent session in VS Code | No CLI restart; editor restart is fallback | CLI reload is session-owned; no documented external process-control endpoint. VS Code can discover files, but source listing alone did not validate active chat tool adoption. |
| Gemini CLI | Gemini CLI 0.71.1 isolated manager and stdio protocol fixture | New session to discover added/removed config entries; list-change notifications for an already-connected server | No application/terminal restart | `/mcp reload` reconnects in-memory entries and does not reread newly written settings. Same process observed dynamic tool additions/removals. |
| Cline CLI | Current CLI source review | Use CLI management controls; its own configuration changes restart its session; new CLI session fallback | No editor/app restart | CLI is distinct from its editor extension watcher. It does not inherit the extension hot-reload claim. |
| Devin Local / CLI | Devin 3000.16.16 verified bundle and isolated ACP | New session if the saved definition is absent | No IDE restart established | `/mcp` is a listing/status operation, not reload. Config edit produced no watched server change in tested ACP. No public reload request was found. |
| Continue export target | Hub registry currently exports; it does not mutate YAML | Apply through Continue configuration UI; its own watcher reloads afterward | No editor restart | `Manual setup` is for the hub's export boundary, not a claim that Continue lacks a watcher. |

The exact identity/version, source lines, official docs, reproduction steps, test outputs, and limitations are in the [client-specific reports](#client-specific-evidence).

## Hub behavior changed

The native client runtime now exposes separate `refreshRequired`, `restartRequired`, and `refresh` values. `restartRequired` only means an app-restart policy exists; no currently mapped client uses that as its preferred policy. The old process-generation receipt is retained for non-watching clients so the hub does not claim an existing session loaded the saved configuration. Verified automatic-watcher clients do not show a misleading **Restart required** state while their process remains open.

The **AI clients** and **Workspace** views show the preferred client action, distinguish **Refresh needed** from **New session needed**, and never report configuration presence as active MCP use. The refresh dialog gives the client-specific steps first and labels the whole-app restart button **Restart app (last resort)**. It continues to use the existing graceful-close path and never force-kills an application. Existing old IPC fixtures with only `restartRequired` retain a conservative compatibility fallback.

Research does not grant the hub a supported external session channel. The feature deliberately avoids keystroke injection, private Electron IPC, scraping CSRF tokens, changing client launch modes, editing client discovery/trust policy, or forcibly restarting an active agent. The ownership journal, selective JSON/JSONC/TOML merge, backups, and config locks remain the authority for all file writes.

## Stable gateway prototype

The research-only gateway on D: passed seven synthetic protocol assertions:

- Two independent per-client gateway processes remained initialized during changes.
- Adding/removing a child changed the tool list and sent `notifications/tools/list_changed`.
- Duplicate tool names were namespaced; numeric and string JSON-RPC IDs stayed isolated.
- Per-client opt-out rejected stale cached calls.
- Upstream errors were forwarded, accepted in-flight work drained, and an empty gateway stayed available.

This prototype used fake child MCPs and a synthetic client, not real Codex/Claude/Gemini sessions. Gateway feasibility, protocol references, migration requirements, and limitations are in [GATEWAY-LIVE-REFRESH.md](GATEWAY-LIVE-REFRESH.md). The gateway has not been added to the shipping application.

## Isolation, disk, and limitations

All downloaded packages, extracted source, client profiles, config fixtures, server binaries, protocol logs, and build/test target output were directed to `D:\xim3k-hub-research\hot-reload-20261208`. A 15-second sampler recorded C: free space. At the last sample C: had about **14.2 GB free** and D: had about **99.4 GB free**. The build should continue using the D: Cargo target directory.

No production release app was launched, clicked, updated, replaced, or restarted. No real AI-client process was restarted and no user config was edited. No auth credential, model prompt, or production MCP request was used. Private local app-server endpoints were not called on personal apps.

One first-pass Devin ACP isolation probe did not exclude imported profile sources. It read global MCP/skill metadata and attempted to resolve a `Roblox_Studio` executable, which failed before any server process launched. The process was stopped. It made no config changes, authenticated request, model request, or app restart. Later Devin runs excluded all import providers and used only the D: fixture. This initial bounded profile read is reported here so the test boundary is explicit.

This is a broad audit, not a 99%-correct guarantee for every client version. Some results are source inspections, not runtime tests; several tests intentionally avoided authentication and active model prompts. VS Code Insiders, remote/WSL clients, custom extension storage, every channel build, trust prompts, OAuth flows, and active-agent model replanning were not all exercised. A watcher, status list, server restart response, or `tools/list_changed` event cannot by itself prove an in-flight AI turn used the new tool.

## Hub validation

- `cargo test --manifest-path src-tauri/Cargo.toml --lib` with `CARGO_TARGET_DIR` on D: — 192 passed, 2 ignored.
- `npm test` — 78 passed across 13 files.
- `npm run build` — TypeScript and Vite production build passed.
- `npm run check:privacy` — 206 files scanned, no findings.
- `git diff --check` — passed.
- The `test:clients` smoke command was attempted but could not start because its harness expects `src-tauri/target/x86_64-pc-windows-msvc/debug/xim3k-hub.exe`; the Rust test output was deliberately kept on D: to protect C: space. No application binary was built into the default target folder for that smoke test.

The refresh policy also fixes two integration edges: a running client with no configured MCP no longer shows a stale refresh warning, and automatic-connection activity retains the client-specific hint when runtime tracking returns no message. The privacy scan caught and removed an absolute local-profile path from the Devin report before delivery.

## Client-specific evidence

- [Codex: CODEX-LIVE-REFRESH.md](CODEX-LIVE-REFRESH.md)
- [Claude: CLAUDE-LIVE-REFRESH.md](CLAUDE-LIVE-REFRESH.md)
- [Editors: EDITORS-LIVE-REFRESH.md](EDITORS-LIVE-REFRESH.md)
- [Extensions and terminals: EXTENSIONS-LIVE-REFRESH.md](EXTENSIONS-LIVE-REFRESH.md)
- [Gemini and Devin: GEMINI-DEVIN-LIVE-REFRESH.md](GEMINI-DEVIN-LIVE-REFRESH.md)
- [Gateway feasibility: GATEWAY-LIVE-REFRESH.md](GATEWAY-LIVE-REFRESH.md)
- [Refresh policy contract: REFRESH-POLICY-DESIGN.md](REFRESH-POLICY-DESIGN.md)
