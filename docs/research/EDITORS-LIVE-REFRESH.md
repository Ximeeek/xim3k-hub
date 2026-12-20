# Editor MCP live-refresh research

> **Historical evidence.** See the [current guide](../CLIENT-RESTARTS.md) for supported behavior.

Date: 2026-12-08

This note covers Cursor 3.27.22, Antigravity App/CLI 2.35.2, and the
Windsurf documentation that is currently published. Tests used isolated
configuration, server fixtures, and language-server processes under
`D:\xim3k-hub-research\hot-reload-20261208\editors`; no personal client was
restarted and no personal configuration was edited.

## Executive verdict

| Client surface | Least disruptive path | New definition discovered automatically? | Existing server reconnect | Hub-safe integration |
|---|---|---:|---:|---|
| Cursor IDE 3.27.22 | Native MCP config watcher | **Yes (source verified)** | Yes, affected clients are reconciled | Save config atomically; allow the client watcher to act; verify only through supported UI/API |
| Cursor CLI / Terminal UI | Not established by this test | Unknown | Unknown | Do not claim IDE watcher behavior for CLI |
| Antigravity CLI | `/mcp` opens a manager that reloads config | Docs say yes for the manager | Per-server `Restart` | Ask the user to invoke `/mcp`; no external process control |
| Antigravity App/IDE | MCP list or per-server `Restart` | No automatic config-file discovery proven | Yes, per-server | Use a guided client action; do not send private loopback RPC |
| Windsurf stable/Next/Insiders | MCP settings `Refresh` | Documentation requires refresh | Yes, affected server | Show refresh instruction; do not claim a universal watcher |

Application restart is a fallback only. A new conversation/session can still
be required when a model turn cached its tool list, even after the host
reconciles the server process.

## Cursor 3.27.22: automatic watcher confirmed from the shipped artifact

The official Windows/Linux release metadata identified Cursor 3.27.22. The
Linux artifact was downloaded only to the D: test workspace:

* Download redirect: `https://api2.cursor.sh/updates/download/golden/linux-x64-deb/cursor/3.27`
* Release artifact: `cursor_3.27.22_amd64.deb`
* Artifact SHA-256: `863A9DD15CA5FE84DD2F8E74FE2E926E8B438692F202277A89DD0EC3D928BF98`
* Renderer SHA-256: `fd9ac3ed70ddcfa975f357187152488abcc8a4d183d776442593d5967b9821b6`

The shipped `MCPService` code in
`usr/share/cursor/resources/app/out/vs/workbench/workbench.desktop.main.js`
contains these relevant operations (byte offsets are included for repeatable
review):

* offset `19,846,436`: `initializeUserConfiguredServers()` resolves
  `~/.cursor/mcp.json`, installs a `fileService.watch` watcher, parses the
  file, and reconciles the loaded server set.
* offset `19,847,515`: `onDidFilesChange(e)` handles project and user MCP
  file events and then calls `initializeServers(...)`.
* offset `19,848,460`: `eventTouchesConfigFile(...)` recognizes added,
  updated, and deleted entries, including parent-directory/atomic-replace
  events.
* offset `19,953,458`: `_handleMcpConfigFileChange(...)` computes the new
  definition set; removed definitions call `deleteClient`, changed
  definitions delete and recreate only the affected client, and newly seen
  definitions are added to the running set.

This is the strongest result in this research. The hub should treat Cursor's
IDE watcher as `Automatic refresh` for the exact configuration surface it
writes. It must not extend that claim to Cursor CLI, cloud agents, or a
different release without a new artifact check. Cursor's documented extension
API also exposes `vscode.cursor.mcp.registerServer()` and
`unregisterServer()` at
`https://docs.grok.com/build/agents-window/extension-api.md`; that requires a
separately installed extension and is not a reason for the hub to inject into
the client.

## Antigravity 2.35.2: controlled isolated language-server test

Installed evidence:

* App version: 2.35.2 (Windows uninstall registration).
* CLI: `agy.exe --version` returned 1.5.19.
* Language-server SHA-256:
  `FCDF7454007C6EDC8162E601628C28CC1E6F575BE849F329BB864C41BA6E6B02`.
* Official guide: `https://antigravity.google/docs/mcp.md`.

The official guide says:

* CLI `/mcp` “reloads your configuration”; its `Restart` action reconnects
  and reloads a selected server.
* The App/IDE MCP manager offers a per-server `Restart`, `Disable`, and
  `Delete` action.
* Config files are the global `~/.gemini/config/mcp_config.json` and the
  workspace `.agents/mcp_config.json`.
* Runtime `notifications/tools/list_changed` updates tools for an already
  connected server; that is different from discovering a new config entry.

The installed language server exposes a protected internal
`RefreshMcpServers` endpoint. In an isolated process with a D: config and a
fixture stdio server, requests were authenticated with the test token and
returned HTTP 200:

1. Initial config contained `keep`; `GetMcpServerStates` showed `keep` ready.
2. Config was atomically changed to add `added`. Before refresh, only `keep`
   remained and no `added` process existed.
3. `RefreshMcpServers({"shallow":true})` returned 200 but did **not** start
   `added`. A successful shallow response is therefore not proof of a full
   config reload.
4. `RefreshMcpServers({})` started `added` and restarted `keep`; both became
   ready.
5. Removing `added` and calling shallow refresh left `added` running.
6. A full refresh removed `added` and restarted `keep`.

The endpoint requires a loopback address and a CSRF token held by the owning
Antigravity process. The App wrapper stores the active port/token in memory;
the hub must not scrape logs, inspect private IPC, or send an unrequested
request to a user's running process. Use the supported `/mcp` or UI action.

## Windsurf

The published Windsurf pages redirect to Devin documentation today. The
retrieved Windsurf MCP guide still states that Cascade uses
`~/.codeium/windsurf/mcp_config.json` (and older/current channel variants use
`~/.codeium/<channel>/mcp_config.json`) and explicitly instructs the user to
press **Refresh** after adding a new MCP. It does not establish a universal
file watcher for every Windsurf channel. Current pages also repeatedly call
for restart in unrelated plugin and IDE flows. Because no Windsurf binary is
installed on this machine, no local binary behavior was inferred.

Therefore the hub should label Windsurf as `Refresh needed`, with a client
action instruction. It should not label stable, Next, or Insiders as
`Automatic refresh` until a matching installed binary or a current vendor
contract proves it.

## Implementation implications

1. Keep configuration writes atomic and additive. Cursor's watcher handles
   atomic replacement; a partial write can produce a transient parse failure.
2. Expose refresh mode and instructions per exact client surface. Never infer
   a mode from a similar executable name.
3. Do not call private loopback endpoints of another application. A hub-owned
   client integration can be added later only with an explicit supported
   extension/ACP/API contract and user consent.
4. Separate three states in UI: configuration saved, client process
   reconciled, and current agent turn/session has loaded the tool list.
5. Keep full host restart as the last fallback and never kill a terminal,
   editor, or mixed CLI/GUI process set automatically.

## Limits and reproducibility

The Cursor result is source-level verification from a versioned release
artifact, not a live Windows desktop run. The Antigravity result is a live
isolated language-server run, not the user's process. No Windsurf binary was
available. C: free space was monitored before and after; the final measured
free space was approximately 14.2 GB. The D: workspace retained the test
fixtures, logs, artifact hashes, and JSON result needed to reproduce the
Antigravity and Cursor checks.
