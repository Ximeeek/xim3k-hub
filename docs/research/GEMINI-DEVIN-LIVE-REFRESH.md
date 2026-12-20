# Gemini CLI and Devin CLI: MCP live-refresh research

> **Historical evidence.** See the [current guide](../CLIENT-RESTARTS.md) for supported behavior.

Research date: 2026-12-08  
Scope: non-destructive, isolated local fixtures on `D:`; no personal AI client was restarted, attached, or edited.

## Executive verdict

Gemini CLI has a real, low-disruption MCP refresh path **after a server is already connected**. Its MCP client subscribes to `notifications/tools/list_changed`, `notifications/resources/list_changed`, and `notifications/prompts/list_changed`. A compliant server can therefore add or remove tools while the same Gemini process and MCP transport remain alive. This is the strongest automatic path available for Gemini.

Gemini's user configuration is a different boundary. The shipped `/mcp reload` command restarts the MCP processes already present in the manager's in-memory configuration. It does not reread `settings.json`; a server newly added to disk was not discovered by `/mcp reload` in the isolated test. The hub must therefore either use an explicit in-process integration (unavailable to an external hub) or fall back to a new Gemini session/restart for newly added or removed server definitions.

Devin CLI exposes a similar MCP server lifecycle through its ACP host metadata, including `_cognition.ai/mcp/listServers` and a `_cognition.ai/mcp/serversChanged` notification. The observed current Windows ACP did not expose a public request that makes an existing session reread the local MCP configuration. Editing its config file while the session was alive did not produce a new `serversChanged` notification, did not start the new server, and did not change the existing session's `/mcp` result until the test itself re-queried the session command after the file edit. Treat the ACP server-list metadata as status/host integration, not as permission to invent a reload call.

For both clients, the safe hub policy is:

1. Prefer an already-connected MCP server's protocol-level list-change notifications.
2. If only a config-file addition/removal occurred, show `New session required` and offer the client's documented session/new or normal restart path.
3. Never silently inject a new server into a live agent, bypass trust, OAuth, allowlists, tool approvals, or workspace policy.
4. A persistent hub gateway can avoid repeated client config edits: connect the gateway once, expose a stable catalog, and route its server set internally. This changes the approval/name surface and requires explicit opt-in; it is not equivalent to making an arbitrary client reload its private config.

## Gemini CLI evidence

Source version: `@google/gemini-cli` 0.71.1, tag commit `7059de513d5987eba0f3a89932ff5cb8d66aa8f0` (release tag `v0.71.1`, 2026-11-24). Current repository source was also inspected at commit `47337ee168e88a99efc7a3f88fefcb539156d9e6`.

Primary source files:

- `packages/cli/src/ui/commands/mcpCommand.ts:347-391` defines `/mcp reload` (alias `/mcp refresh`) and calls `mcpClientManager.restart()` followed by `geminiClient.setTools()`.
- `packages/core/src/tools/mcp-client-manager.ts:575-620` implements `startConfiguredMcpServers()` from the current `cliConfig.getMcpServers()` result.
- `packages/core/src/tools/mcp-client-manager.ts:622-645` implements `restart()` by disconnecting and rediscovering `allServerConfigs`; it does not call the settings loader.
- `packages/core/src/tools/mcp-client.ts:403-469` installs handlers for the MCP tool/resource/prompt list-change notifications.
- `packages/core/src/tools/mcp-client.ts:706-804` re-lists tools, replaces the server's registered tools, coalesces bursts, and refreshes the model context.
- `packages/core/src/config/storage.ts:19-24, 128-132` documents `GEMINI_CLI_HOME` and the global settings path. This was used only for a D:-resident fixture.
- Gemini's own MCP documentation is `docs/tools/mcp-server.md`, which describes the `mcpServers` settings model and `/mcp` status surface.

The official MCP tools specification documents the capability and notification names:

- <https://modelcontextprotocol.io/specification/2025-11-25/server/tools>
- A server declares `capabilities.tools.listChanged` and sends `notifications/tools/list_changed`; the client then calls `tools/list`.

### Isolated protocol test

The test copied the installed 0.71.1 bundle to `D:` and appended exports only; no implementation body was changed. A small stdio MCP fixture implemented `initialize`, `tools/list`, and the list-change notification. A minimal Gemini `McpClientManager` fixture used isolated registries and no model or authentication calls.

Observed results:

| Step | Result | Process/transport effect |
|---|---|---|
| Initial server exposes `alpha` | Gemini discovers `one:alpha` | One stdio server process |
| Fixture changes to `alpha,beta` and sends `tools/list_changed` | Registry becomes `one:alpha`, `one:beta` | Same server PID |
| Fixture changes to `beta` and sends notification | Registry becomes `one:beta` | Same server PID |
| Config fixture adds a new `two` server, then manager `restart()` runs | `two` remains absent; manager config read count does not increase | No new server |
| Explicit `startConfiguredMcpServers()` reads the updated fixture | `two:gamma` is discovered | Explicit in-process call only |

The test output recorded three context refreshes for the initial discovery and two list-change updates. It also recorded one server start across the tool add/remove sequence. The test proves protocol-level dynamic discovery, not that every MCP server actually emits notifications; servers without `listChanged` support need an explicit reconnect or session boundary.

### Gemini integration conclusion

The hub can safely classify these states:

- **Live tools changed:** apply automatically when the existing server remains connected and emits a valid notification.
- **New/removed config entry:** cannot be made invisible from an external hub using the documented CLI surface. Offer a new session first; reserve full app restart as the final fallback.
- **Changed command, URL, environment, or auth:** reconnecting the old process is insufficient. Require a new session or the client's normal restart path, preserving user confirmation and policy checks.

## Devin CLI evidence

Current official Windows bundle downloaded from Devin's public manifest:

- Version `3000.16.16`
- Build `37875ab7ce1e`
- Manifest: <https://static.devin.ai/cli/current/manifest.json>
- Bundle URL and SHA-256 were verified before extraction.

Official Devin documentation used:

- <https://docs.devin.ai/cli/extensibility/mcp/configuration.md>
- <https://docs.devin.ai/cli/extensibility/mcp/overview.md>
- <https://docs.devin.ai/cli/extensibility/configuration/read-config-from.md>
- <https://docs.devin.ai/cli/reference/configuration/config-file.md>

The configuration document says that current releases use dedicated `mcp_config.json` files and that Windows user scope is under `%APPDATA%\\devin\\mcp_config.json`. It documents `devin mcp add/list/get/remove/login/logout/enable/disable`; it does not document a live config-file watcher or a reload command. The `/mcp` session command is documented as a status/list surface.

ACP `initialize` with host metadata `_meta.cognition.ai/mcp=true` returned:

- `mcpCapabilities.http` and `mcpCapabilities.sse`
- `_meta.cognition.ai/mcpWorkspaceDirs`
- `_meta.cognition.ai/mcpMentions`
- `_meta.mcpConfigPath`

The private ACP extension `_cognition.ai/mcp/listServers` returned per-server status, transport, scope, and source-path metadata. It is useful for hub status display. `_cognition.ai/mcp/serversChanged` notifications were observed during ACP startup, but the following test did not cause a new notification when the config file changed after session creation.

### Devin isolated file-change test

The test used the official portable bundle, `--process-model in-process`, a D:-resident config, a D:-resident fixture stdio server, and explicit `read_config_from=false` for every supported provider and cloud. No account login or model request was made.

1. The session started with `research_one`; it connected and `/mcp` reported it connected.
2. The test added `research_two` to the same `mcp_config.json` while the process remained alive.
3. After 1.2 seconds, the `_cognition.ai/mcp/serversChanged` count was unchanged, `research_two` had zero process starts, and the existing server remained the only connected server.
4. A subsequent `/mcp` status query reflected the new file entry as `Not connected`, demonstrating that the command can read current status/config on demand, but it did not connect or hot-load the new server.

This is a bounded ACP/CLI observation at the stated version. It is not evidence that an undocumented future Devin build will behave identically.

### Devin integration conclusion

For a hub integration, use `_cognition.ai/mcp/listServers` only when the current host advertises it, and treat it as read-only status. Do not send guessed private methods. For newly added servers, use `session/new`/new agent session when the host supports it; otherwise show a restart-required state. Existing connected MCP servers may still refresh their own tools through MCP protocol notifications, but this must be verified per server and transport.

## Gateway option

A long-lived hub MCP gateway is the only broadly portable way to make future hub additions nearly invisible to clients that lack config reload. The client receives one stable server entry once; the gateway maintains internal connections and emits MCP list-change notifications as its catalog changes. This option has material compatibility requirements:

- The fixed gateway tool names become the approval and policy boundary.
- A gateway failure can hide multiple upstream servers.
- OAuth, trust, workspace roots, environment expansion, and tool approvals must remain explicit.
- The hub must not silently migrate existing per-server configuration to the gateway.
- A gateway cannot retroactively alter a client's already-issued model context unless that client honors list-change notifications or starts a new session.

## Resource and safety accounting

All source copies, downloaded bundles, fixtures, logs, and extracted files were placed under `D:\xim3k-hub-research\hot-reload-20261208\`. No application was installed. C: free space was checked before and after; the observed post-test free space was approximately 14.2 GB.

One initial Devin ACP probe was insufficiently isolated: `DEVIN_CONFIG_HOME` alone changed the main Devin config location but left provider imports enabled. That probe read user-profile skill metadata and Codex-imported MCP definitions, including `Roblox_Studio`, into its temporary ACP startup. Its attempted stdio launch failed with `cannot find binary path` before a fixture or external tool was invoked. The ACP process was stopped. No user file, client configuration, credentials, or running AI application was changed. The subsequent Devin probes disabled `agents_standard`, every provider importer, and cloud; they used only D:-resident MCP definitions and a synthetic stdio server. This failure confirms that setting one application home variable is not a complete isolation boundary.

Devin ACP returned a default plan path under its local user profile. A path existence check showed no such file was created. Later probes stopped before creating further sessions after this C:-path behavior was identified. The final C: free-space reading was approximately 14.2 GB; no C: data was cleaned or deleted.

## Final verdict

The hub should implement notification-aware state first and session-boundary fallback second. Gemini provides a proven same-connection refresh for tool/resource/prompt changes, but not external discovery of new config entries. Devin exposes useful ACP status metadata, but the current Windows build did not hot-load a newly added config entry and exposed no documented external reload method. Full client restart should remain the final fallback, after a new-session attempt and a clear user-visible explanation.
