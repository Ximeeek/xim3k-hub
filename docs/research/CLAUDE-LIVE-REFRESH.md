# Claude MCP Live Refresh: Findings and Tests

> **Historical evidence.** See the [current guide](../CLIENT-RESTARTS.md) for supported behavior.

Date: 2026-12-08  
Scope: Claude Code CLI/IDE and Claude Desktop (Windows Store edition)  
Purpose: identify supported ways to apply MCP configuration or capability changes without restarting the visible AI client.

## Verdict

Claude Code has supported live-control mechanisms, but they belong to the running Claude Code session or its SDK host. A separate application such as Xim3k Hub cannot call those mechanisms against an arbitrary user session through a documented local API. Editing the config file alone did not refresh a running test session. In an isolated Claude Code process, the owning session host could add a server, reconnect a config-backed server, replace an SDK-managed list, and pick up changed tools without changing the Claude process PID.

Claude Desktop's regular chat local-server setup still documents a full Desktop quit and reopen. Its Windows Code tab contains an internal per-session MCP reload path that restarts that session's Claude Code process; this is not a Desktop process restart, but the IPC is private to the installed Electron app. The static build also shows a 3-second watcher that marks configuration drift. It does not itself reconcile the session's active MCP list.

So there is no safe, generally supported, invisible file-watcher trick that makes all existing Claude surfaces reload MCP. Best path for future Xim3k Hub support is to enroll one persistent hub-owned MCP gateway once, then change the gateway's available backends through a private local control channel and use MCP list_changed for tools on clients that implement it. Keep at least one stable, harmless tool registered. Claude Desktop Code-tab's bundled bridge has no verified upstream list-changed forwarding, so use a stable tool surface there or retain a per-session reload/manual restart fallback until separately validated.

## Surfaces and confidence

| Surface | Evidence-backed refresh | Process impact | Confidence |
| --- | --- | --- | --- |
| Claude Code CLI, interactive session | /mcp → Reconnect for the server; current docs describe reconnecting after configuration changes. /mcp reconnect all only retries failed/auth-required servers. | Session stays open for reconnect; it can reconnect that MCP server. | High; official docs/changelog and current isolated binary test. |
| Claude Code through VS Code extension | Uses Claude Code's MCP session and management surface; docs describe the VS Code MCP panel and reconnect actions. | MCP reconnect is session-level. No editor reload was exercised. | Medium-high; official documentation, not an installed extension test. |
| Claude Code Agent SDK / stream-JSON host | Query.setMcpServers() changes only SDK-managed servers; reconnectMcpServer() addresses a named configured or SDK server. MCP list_changed updates a connected server's tools/prompts/resources. | No Claude process restart; control requires the host that owns that Query/stdio stream. | High; current SDK docs, installed SDK code, and isolated live process test. |
| Claude Desktop regular chat | Local server guide says fully quit Claude Desktop and reopen after editing configuration. | Full Desktop restart. | High; official first-party guide. |
| Claude Desktop Code tab, local session | Bundled IPC method reloadMcpServers(sessionId, endWork) restarts that session's Claude Code query when allowed. The file watcher marks drift; it does not apply the config. | Session query/process restart; Desktop window can stay open. Busy/unsaved-work guards can defer/refuse. Private API only. | High for observed installed build internals; not a supported Hub integration. |
| Claude Desktop remote/SSH Code session | The inspected reload helper accepts local sessions only. | No verified remote refresh via this helper. | High for this build's implementation; not functionally exercised. |

“Process” above distinguishes the whole Desktop UI app from the child Claude Code session. Reconnecting one MCP server is different from re-reading and replacing the entire active MCP list.

## Reproducible isolated tests

### Setup

- Current official npm @anthropic-ai/claude-code native Windows release at test time: **2.1.337**. Retrieved from the npm registry and checked against the registry's published SHA-512 integrity value. Native executable SHA-256: 22c67de30d21ccd540329b9c81d045f023338be79ebfbce700be8656bae44a9a.
- Current official @anthropic-ai/claude-agent-sdk package: **0.3.337**, declaring bundled Claude Code **2.1.337**. SDK file SHA-256: ec94d296208f96d2dc5d2e415202de873629973037a8992ae8883ef1c6839457.
- Isolated harness and temporary config: D:\xim3k-hub-research\hot-reload-20261208\claude. CLAUDE_CONFIG_DIR pointed only to this fixture. The launcher stripped Claude/auth/cloud credential environment variables and disabled telemetry, updater, nonessential traffic, and session persistence. No interactive login was present and no model prompt/API request was made.
- A deterministic stdio MCP probe returned one tool, then two, and tagged process generations through a fixture-only environment value. Tests inspected mcp_status and the OS PID before and after operations.
- No personal Claude process was launched, restarted, signaled, or altered. No real client configuration or credentials were read or written. The production app was not touched.

### Results

1. **Writing a new user-scoped entry is not enough.** After adding disk-added to the isolated CLAUDE_CONFIG_DIR/.claude.json, a status check four seconds later still showed only the startup server. This matches config discovery being distinct from active-session state.
2. **Owning-session reconnect can discover and connect a new user-scoped server.** Sending the current Claude control request mcp_reconnect for disk-added caused it to appear as connected, with its tool list, while PID stayed constant (13124 in the first run; 39724 in a repeat run). The later stable lifecycle repeat confirmed behavior after the config write had settled.
3. **Reconnect reads a changed definition.** Changing the fixture server's PROBE_GENERATION environment value from 1.0 to 2.0, waiting two seconds, and reconnecting static-original changed the live server's returned generation to 2.0 with the same PID. An immediate reconnect before settling had once returned the old generation; Hub must wait for a successful config write and verify status/identity rather than treating the request's success response alone as proof.
4. **File removal does not remove an already-loaded server.** Removing disk-added from .claude.json left it active. A subsequent mcp_reconnect returned Server not found: disk-added, yet status still showed the already-loaded connection. reload_plugins also left it present. Thus reconnect is not a general remove/reconcile operation for user-level entries. Disabling the session server by its owner control did change it to disabled, but that does not remove its persistent definition.
5. **SDK list replacement adds and removes without restarting the Claude process.** mcp_set_servers({dynamic: ...}) returned added: [dynamic]; mcp_set_servers({}) returned removed: [dynamic]. mcp_status confirmed connected and then absent/removed, with unchanged process PID. This replaces only the calling SDK host's managed list; a Hub cannot call it for an unrelated interactive client.
6. **MCP capability notifications work in Claude Code.** The fixture sent notifications/tools/list_changed after changing its advertised tools from alpha to alpha,beta, then to beta. Claude Code requested tools/list; mcp_status reflected both updates without reconnect or process restart. The fixture server remained connected.
7. **reload_plugins is narrow.** It succeeded in the test process but did not remove a user-scoped server missing from the current config. Official docs say plugin reload reconciles plugin-provided servers and that headless plugin changes apply to the next session. Do not label it a generic MCP config reload.

Artifacts, fixture programs, event logs, and stdout/stderr captures remain on D: in the directory above. Their MCP probe payloads contain only synthetic tool names and values.

## Claude Desktop Windows Store build inspection

Installed build inspected read-only: **Claude 6.28899.6.0**, package build revision 388130fc36d53c58b148fd7f7efa481eaeef201c; app.asar SHA-256 1165371d698a7e247475cd7bfbf2ea52b06846a1a514bdf5727c135cdfdd3b66. No Desktop process was launched and no configuration edit/reload was attempted.

The bundled Code-session manager has a reloadMcpServers(sessionId, endWork) IPC method. Its implementation resolves a local session, checks whether a start/turn is in progress, may report busy or that the current turn would end, refreshes the Desktop config snapshot, then calls its session restart routine. The Desktop window itself is not restarted by that operation. This is a per-Code-session restart and an internal Electron IPC path. The Hub has no documented way to call it, and synthesizing the private IPC or automating clicks is not a supportable general client integration.

A separate watcher polls active local sessions every three seconds and compares the startup config with current user, project .mcp.json, and local .claude.json settings. In the inspected bundle, its effect is to set/clear mcpServersChanged on the session and emit a session update. The watcher does not itself restart/reconcile the active MCP connections.

The bundled LocalMcpServerManager creates a local MCP client, obtains tools/list during connect, snapshots the returned tools into a Claude Code SDK server, and tracks transport messages. The inspected construction does not configure the client's optional list-changed handler and the manager chunk contains no path forwarding upstream notifications/tools/list_changed into the SDK server. This is an observed limitation of this installed bundle's inspected manager, not a claim about every Desktop release or a public contract. The manager also shuts down a local server that advertises zero tools. A hub gateway for this bridge needs at least one stable tool and should use a stable tool interface if dynamic tool-list forwarding is absent.

## Recommended Hub behavior

1. **Do not modify Claude's process memory or signal/relaunch it to force discovery.** A documented public external control socket/endpoint was not found in official docs or the installed package. A session stdio-control API exists, but it is private to the host that owns the running session.
2. **Prefer a stable gateway registered in the client once.** Keep the gateway's MCP tool set stable and let its private local control channel select/route installed Xim3k MCPs. Where the client demonstrably honors list_changed, a backend may also notify tool-list updates. Keep hub_status (or another harmless tool) so Desktop's bridge does not reject an empty tool server.
3. **For Claude Code CLI/IDE sessions where a real control handle is available, use targeted reconnect and verify the postcondition.** Allow the config file write to settle, reconnect the exact name, then query status and compare server identity/config generation. Never report “active” merely because a file contains the server or the control response succeeded.
4. **For ordinary Claude Desktop chat, keep full quit/reopen as the documented fallback.** For Code tab, prefer its native per-session reload UI when available and only when idle; otherwise show that the Code session must reload/restart or that the change applies next session. Do not claim the whole application was seamlessly refreshed.
5. **Preserve trust and auth prompts.** Do not auto-approve new project-scoped servers, OAuth, or user confirmations. Do not copy credentials from Claude config into Hub or into the gateway. Keep tool calls and connections in the owning AI client's trust/auth context.
6. **Scope UI state to evidence.** Distinguish configured, client session acknowledged, and tool call observed. No request is in flight when no tools are called; a live process or connected MCP does not mean an agent is actively using it.

## Primary sources

- Claude Code MCP documentation, especially *Dynamic tool updates*, *Automatic reconnection*, and *Stdio servers that exit or fail to start*: https://code.claude.com/docs/en/mcp#dynamic-tool-updates.
- Claude Code Agent SDK TypeScript docs, especially reconnectMcpServer, setMcpServers, and McpSetServersResult: https://code.claude.com/docs/en/agent-sdk/typescript#methods and https://code.claude.com/docs/en/agent-sdk/typescript#mcpsetserversresult.
- Plugin reload contract: https://code.claude.com/docs/en/plugins/cli-reference#reload-plugins.
- Claude Desktop local stdio server setup (explicit full quit/reopen): https://modelcontextprotocol.io/docs/develop/connect-local-servers.
- Claude Desktop MCP guide: https://code.claude.com/docs/en/desktop#mcp-servers.
- MCP protocol capability notification specification: https://modelcontextprotocol.io/specification/2025-11-25/basic/index#notifications.
- Claude Code changelog v2.1.139 states interactive /mcp reconnect picks up .mcp.json edits: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#L9431.
- Public open issues illustrate the distinction between desired automatic file watching and what sessions actually load; they are user reports, not product guarantees: https://github.com/anthropics/claude-code/issues/24057 and https://github.com/anthropics/claude-code/issues/100367.

## Disk / cleanup

C: had 14.56 GB free at the first check and 14.21 GB free at the last check; D: ended with 99.39 GB free. Temporary downloads, extracted build files, and test fixtures were directed to D:. The small C: delta is not attributed to these tests; Windows background activity was not isolated. No build/test artifacts were created on C: by this research.
