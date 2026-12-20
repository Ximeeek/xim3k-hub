# Live MCP Configuration Refresh: Editor and CLI Clients

> **Historical evidence.** See the [current guide](../CLIENT-RESTARTS.md) for supported behavior.

## Scope and evidence limits

This report covers the clients assigned for source and runtime review: VS Code and VS Code Insiders MCP configuration, GitHub Copilot CLI, Cline CLI and extension, Roo Code extension, Continue, and Zed. It separates three events that products often describe loosely as “refresh”: (1) the host rereads a configuration file, (2) the host starts, stops, or replaces an MCP transport, and (3) the active agent turn makes the resulting tool schema available to the model.

Source snapshots were inspected on 2026-12-08. Current repository `main` commit IDs and manifest versions are recorded below; these current-source versions need not match every user's installed extension. The default VS Code extension directories contained no matching Cline, Roo Code, Continue, or Copilot extension packages during this audit. VS Code Stable was identified locally as 1.148.0, commit `661626d0e72f97806550790a98fb87116c9db825`. Tests launched that installed VS Code executable with a separate profile and test extension on D:. The user's existing VS Code process and personal client profiles were not used for configuration writes or MCP tests.

One isolated VS Code 1.148.0 extension-host test used a separate profile, extensions directory, workspace, temporary directory, configuration, and test MCP server under `D:\xim3k-hub-research\hot-reload-20261208\extensions\vscode-probe`. It ran three atomic file operations with the editor left open: add a server, change its stdio launch configuration, and remove it. The watcher reported all five ordinary file events in a separate watcher control test. For the native MCP test, add caused the editor to launch the configured server when explicitly requested through its internal command; a changed launch definition caused the old server process to stop, and the new definition started and returned tools when requested; removing the entry stopped the configured process. All test MCP processes exited cleanly. The test did not use Copilot authentication, make a real AI request, establish model-context behavior for an active chat, or test VS Code Insiders.

The exact runtime evidence is in `D:\xim3k-hub-research\hot-reload-20261208\extensions\vscode-probe\native-mcp-result.json` and `D:\xim3k-hub-research\hot-reload-20261208\extensions\vscode-probe\result.json`. These paths are on D: and are not repository files.

## Client results

| Client surface | Configuration event | What the host can refresh without closing the app | Remaining session boundary |
| --- | --- | --- | --- |
| VS Code Stable / Insiders, editor-managed user `mcp.json` | File service watch; 50 ms reconciliation debounce | Adds and removes definitions. The MCP service owns the per-server child transport; changed definitions retire the old launch and use the new launch on the next server start. | New/outdated autostart policy and interactive server trust apply. The test verified process discovery and tool listing after an explicit server start; it did not prove that every active Copilot chat immediately changes its model tool snapshot. Insiders source is shared VS Code code; no Insiders binary was available for runtime testing. |
| VS Code Stable / Insiders, native external discovery | File watcher; 500 ms debounce | Updates discovery collections for Claude Desktop, Copilot CLI, Cursor, and Windsurf sources; an empty or invalid file removes the discovered collection. | The source is version- and setting-dependent. Default `chat.mcp.discovery.enabled` turns on the Copilot CLI source, while Claude Desktop, Cursor, and Windsurf sources default off. File discovery alone does not prove transport startup or that a current chat received new tool schemas. |
| GitHub Copilot CLI | No host-side file watch was found in the inspected CLI help/source. The running interactive session provides `/mcp reload`. | The command rereads configuration and restarts MCP server connections without restarting the Copilot CLI executable. | This is an in-session command; there is no documented external control endpoint for the hub to invoke on an arbitrary CLI process. It cannot silently add tools to an inaccessible running terminal session. A new session also reads configuration. |
| Cline extension, VS Code / Cursor / Windsurf | Extension watches its global settings file using `chokidar`; atomic writes are enabled and file writes settle for 100 ms. | The extension reconciles added, removed, and changed servers, connecting additions and replacing only a server whose transport configuration changed. Configuration changes do not require an editor restart. | OAuth/authentication, any client confirmation, and a current Cline task's tool snapshot can still need client-side handling. The source proves the manager's live state update, not a guarantee that every in-flight model request is re-planned. |
| Cline CLI | CLI MCP operations update the shared settings file; the interactive manager calls its session-restart callback after configuration changes. No independent CLI file watcher was found. | A future CLI session reads the updated configuration. The CLI has a direct add/remove management flow. | The inspected CLI explicitly invokes a session restart after changes; this is narrower than restarting the entire executable, but it is not an invisible live reload. Do not claim automatic detection in an already-open CLI session. |
| Roo Code extension, VS Code / Cursor / Windsurf | VS Code filesystem watcher listens for both changed and created events on the exact global settings path; processing is debounced. | Additions connect; removed definitions are disconnected; changed definitions reconnect the affected MCP server. No editor restart is needed for the watched file. | Custom storage paths, project configuration, extension version, trust, and any active Roo task's tool snapshot are separate. The default global path is the one the hub detects; this review did not exercise custom paths or a live Roo task. |
| Continue extension | Continue polls `config.yaml` at 1-second intervals and calls `ConfigHandler.reloadConfig`. Its YAML loader reconciles MCP transports through `MCPManagerSingleton`. | Configuration is reloaded in the running extension. New or removed entries update the connection set; transport changes replace affected connections. | The hub's Continue target is export-only because the supported main configuration is YAML. The user must place/import the MCP definition through Continue's supported configuration path; reload then follows the extension watcher. Reloading the config is not proof an active turn adopts newly exposed tools. |
| Zed | Settings file changes update `SettingsStore`; the context-server store observes it and reconciles desired servers. | Additions start, removals stop, and changed launch configurations stop and recreate the affected context server. No Zed restart is required for settings changes. | This is a Zed-owned process, not an arbitrary client process. The source/tested settings-store reconciliation does not establish a guarantee that every already-generated model request acquires newly available tools. |

## Source and runtime details

### VS Code and VS Code Insiders

The checked-in VS Code source snapshot was `microsoft/vscode` commit `9ca29b1d1720d691168d1c55e5206f4b8241a9eb`; the locally installed Stable executable identified as version 1.148.0 used commit `661626d0e72f97806550790a98fb87116c9db825`. The installed-version source was separately fetched and inspected at that exact commit.

The user-profile MCP management service starts a file watcher and schedules a rescan after file changes. Its rescan computes additions, changes, and removals, then publishes events to the workbench. The installed-server discovery converts those entries to definitions; the MCP service replaces its observable definition set. This is why the isolated runtime test could replace a launch command and start the replacement server without closing VS Code.

References:

- [`mcpManagementService.ts`, VS Code 1.148.0](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/platform/mcp/common/mcpManagementService.ts#L328-L450)
- [`installedMcpServersDiscovery.ts`, VS Code 1.148.0](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/mcp/common/discovery/installedMcpServersDiscovery.ts#L54-L155)
- [`mcpService.ts`, connection lifecycle](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/mcp/common/mcpService.ts#L55-L165)
- [`mcpTypesUtils.ts`, start and wait for live tools](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/mcp/common/mcpTypesUtils.ts#L21-L89)
- [VS Code MCP configuration guide](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)

The same VS Code release includes external discovery adapters for `~/.copilot/mcp-config.json`, Claude Desktop, Cursor, and Windsurf. Each adapter has its own discovery source switch. A Copilot external source is enabled by default; Claude Desktop, Cursor, and Windsurf are opt-in. The discovery watcher debounces file events for 500 ms and updates or unregisters the collection. `chat.mcp.access` can still disable all discovery, and source-level policy, trust, and autostart settings remain in force.

The file watcher and internal MCP command are implementation details of the VS Code workbench. `workbench.mcp.startServer` exists in the app's internal command registry and was used only by the isolated test extension. Microsoft does not document it as a stable external automation API for a separate Tauri process. Calling it through simulated UI input would be brittle, could target the wrong workspace/window, and could skip a clearly presented trust decision. The test also showed that server-definition change and server-process restart are distinct: with autostart set to `never`, the editor read the changed definition but required an explicit start before the replacement transport produced a live tool list.

### GitHub Copilot CLI

The CLI artifact was obtained from the official npm registry as `@github/copilot-win32-x64@1.0.122` and its published SHA-512 integrity value was checked before extraction. The binary was run only with a new `COPILOT_HOME` and `TEMP`/`TMP` rooted under `D:\xim3k-hub-research\hot-reload-20261208\extensions\copilot-isolation`; it returned an empty custom-server listing without requiring user credentials. The official interactive help for this exact binary states:

> `/mcp reload` rereads the configuration and restarts servers.

That is sufficient for a no-application-restart flow when the user can issue a command in their current session. It does not provide the hub with a public IPC API to control a separately running Copilot CLI process. GitHub Copilot CLI has separate user and trusted workspace configuration files; the VS Code-specific `.vscode/mcp.json` schema is not read by CLI. The user-level path honors `COPILOT_HOME`.

References:

- [GitHub Copilot CLI documentation: MCP servers](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli#configure-mcp-servers)
- [Copilot CLI repository](https://github.com/github/copilot-cli/tree/8f47fe1216a6f02e723640e04d9ac2c4bdd8acd1)
- [Official npm package metadata](https://registry.npmjs.org/@github/copilot-win32-x64/1.0.122)

The CLI's interactive MCP manager requests a session-restart callback after a configuration change. That restart reloads the CLI agent session while preserving the outer process, but it is an explicit session operation and may interrupt its current prompt. The hub cannot promise a nearly invisible refresh for that running process without a supported CLI control channel.

### Cline

The inspected `cline/cline` source was commit `1abc0b82a45a9fe76e72573aaa323e6167a8fbfa`; the VS Code package manifest reported 4.1.28. Cline documents separate paths for the extension and CLI. The extension watches the user MCP settings file with `chokidar`, `atomic: true`, a 100 ms write-stability threshold, and a connection fingerprint that suppresses redundant writes. The handler reads the new config and reconciles connections: deleted names close, new names connect, transport changes reconnect only that server, and Cline-only metadata such as approval preferences updates in memory.

The separate Cline CLI includes a JSON MCP settings loader and explicit management commands but was not found to have a file watcher. Its interactive MCP manager invokes `onSessionRestart()` after a configuration change. The exact behavior is session refresh, not an OS-level full app restart; it is still not silent.

References:

- [`McpHub.ts` watcher and config reconciliation](https://github.com/cline/cline/blob/1abc0b82a45a9fe76e72573aaa323e6167a8fbfa/apps/vscode/src/services/mcp/McpHub.ts#L285-L385)
- [`McpHub.ts` per-server add/change/remove handling](https://github.com/cline/cline/blob/1abc0b82a45a9fe76e72573aaa323e6167a8fbfa/apps/vscode/src/services/mcp/McpHub.ts#L1298-L1365)
- [Cline MCP guide](https://docs.cline.bot/mcp/mcp-overview)
- [Cline CLI MCP manager callback](https://github.com/cline/cline/blob/1abc0b82a45a9fe76e72573aaa323e6167a8fbfa/apps/cli/src/tui/hooks/use-mcp-manager.tsx#L24-L47)

The extension watcher handles atomic replacement when the settings file already exists. Its global watcher listens for `change`, not a first `add`; the hub currently exposes the Cline extension target only when it can detect the existing editor settings file, avoiding reliance on that unproven first-create path. No installed Cline extension was found in the default Stable, Insiders, Cursor, or Windsurf extension folders during this audit.

### Roo Code

The inspected `RooCodeInc/Roo-Code` source was commit `b867ec9145750d0ae1ff7f02d35406e9bf2a0b16`; the extension manifest reported 3.53.0. Roo's MCP manager creates a VS Code filesystem watcher for the global settings file and subscribes to both change and create events. It rereads and validates the JSON file, removes no-longer-listed connections, connects new servers, and reconnects only a server whose configuration changed. In this code path, an editor restart is not required for global MCP settings.

References:

- [`McpHub.ts` config watcher](https://github.com/RooCodeInc/Roo-Code/blob/b867ec9145750d0ae1ff7f02d35406e9bf2a0b16/src/services/mcp/McpHub.ts#L510-L579)
- [`McpHub.ts` connection reconciliation](https://github.com/RooCodeInc/Roo-Code/blob/b867ec9145750d0ae1ff7f02d35406e9bf2a0b16/src/services/mcp/McpHub.ts#L1109-L1175)
- [Roo Code MCP documentation](https://roocode.com/docs/features/mcp/using-mcp-in-roo)

Roo supports custom MCP storage locations, and its VS Code, Cursor, and Windsurf global-storage copies are distinct targets. The hub's currently detected default file does not cover every custom path or project configuration. No installed Roo extension was found in the default editor extension folders.

### Continue

The inspected `continuedev/continue` source was commit `5522c6f44ca0ac3528b37244818fbfa39b5af470`; its VS Code extension manifest reported 1.3.40. Continue's extension watches `config.yaml` with `fs.watchFile` at a one-second interval and calls `ConfigHandler.reloadConfig`. Config loading reads MCP definitions and passes them to `MCPManagerSingleton.setConnections`; that manager adds missing servers, removes deleted servers, and reconnects a server when transport options change. This refresh is extension-owned and does not require restarting VS Code.

References:

- [`VsCodeExtension.ts` config watcher](https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/extensions/vscode/src/extension/VsCodeExtension.ts#L415-L460)
- [`load.ts` MCP definition reconciliation](https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/core/config/load.ts#L521-L545)
- [`MCPManagerSingleton.ts` add/remove/update](https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/core/context/mcp/MCPManagerSingleton.ts#L68-L112)
- [Continue MCP guide](https://docs.continue.dev/customize/deep-dives/mcp)

Continue's primary configuration is YAML. The hub deliberately offers export-only for this target. A supported user or workspace MCP definition under `.continue/mcpServers/` can be picked up by Continue's configuration loader, but a file copied there by the hub would be a different product path from the current user-selected export flow. This review therefore does not claim that the hub's existing Continue connection button performs a hot write.

### Zed

The inspected `zed-industries/zed` source was commit `b918b8eb8585e6bde4576d3ccbc18537355f1e73`. Zed's settings layer watches configuration files and reloads `SettingsStore`; `ContextServerStore` observes global settings, compares the resulting `context_servers`, then reconciles them. Its integration test explicitly verifies that an added MCP starts, a changed stdio argument stops/restarts that MCP, a removed one stops and leaves the store, and an unchanged update produces no server events.

References:

- [`settings_file.rs` file watchers](https://github.com/zed-industries/zed/blob/b918b8eb8585e6bde4576d3ccbc18537355f1e73/crates/settings/src/settings_file.rs#L171-L259)
- [`context_server_store.rs` settings subscription and reconciliation](https://github.com/zed-industries/zed/blob/b918b8eb8585e6bde4576d3ccbc18537355f1e73/crates/project/src/context_server_store.rs#L453-L517)
- [`context_server_store.rs` add/update/remove decisions](https://github.com/zed-industries/zed/blob/b918b8eb8585e6bde4576d3ccbc18537355f1e73/crates/project/src/context_server_store.rs#L1760-L1878)
- [`context_server_store.rs` integration test](https://github.com/zed-industries/zed/blob/b918b8eb8585e6bde4576d3ccbc18537355f1e73/crates/project/tests/integration/context_server_store.rs#L208-L442)
- [Zed MCP documentation](https://zed.dev/docs/ai/mcp)

Zed's public documentation statement that it reloads tool lists without restarting a server refers specifically to the MCP protocol notification `notifications/tools/list_changed`. It is separate from its file watcher for changing the configured launch itself. Do not conflate those two reload mechanisms.

## Implications for the hub

1. **Record a client-specific activation result.** “Config detected” means only that the hub wrote or found a definition. “Host reread config” means a watcher or explicit reload was observed. “MCP process live” requires a successful initialize/list-tools handshake in that host. “Available in this agent session” requires confirmation from the session's tool list. A connected configuration entry must not be labeled actively used by a model.
2. **Prefer host-owned file watchers when confirmed.** Cline extension, Roo extension, Continue config reload, Zed settings reload, and VS Code native configuration management already update while the application stays open. For these clients, avoid forcing the app-level restart dialog solely because a file write occurred. Show a transient “Configuration saved; the client will refresh MCP” state, then report host or server errors when they arrive.
3. **Do not restart every client process to refresh an MCP transport.** Several hosts replace one server process internally. The VS Code runtime experiment confirms that a single server can be stopped and started while the editor remains open. Keep process-level restart as a fallback only when the client reports no watcher/refresh support or a configuration source is not enabled.
4. **Do not imply an out-of-process control API where none is documented.** Copilot CLI's `/mcp reload` is an interactive session command. Cline CLI invokes its own session-restart callback. The hub has no safe supported way to send those commands to an arbitrary running terminal agent. Keep a visible “Reload MCP in session” instruction/action or mark the affected CLI as requiring a new session.
5. **Separate server refresh from model-turn refresh.** An MCP server can be connected and return tools while a current turn still holds an older tool snapshot. For each client, label app/process status, MCP transport status, and current-turn/tool-schema status separately. If a running host does not expose a supported method to refresh the turn, apply to the next turn/session and say so clearly.
6. **Honor discovery, autostart, trust, and authentication policy.** VS Code external discovery has opt-in source switches and a global MCP access setting; its autostart choice controls whether a new definition is immediately launched. Do not silently toggle these settings to make the hub appear successful. Never bypass trust, OAuth, enterprise policy, or server allowlists during refresh.
7. **Possible product architecture for stronger integration.** Where config watching is absent and the app has no public IPC, a separately installed editor companion extension could expose a narrow authenticated local refresh endpoint or a VS Code extension API. This should be an explicit optional integration with a per-client status check. Do not automate UI clicks, inject into a running process, or send unverified commands to terminals as a substitute.

## Audit outcome

The aim of avoiding a whole-client restart is achievable for many supported editor surfaces. It is already native behavior for the observed Cline/Roo extension flows, Continue's config watcher, Zed's settings observer, and VS Code's MCP resource management. GitHub Copilot CLI has an in-session reload command, but it does not expose a supported hub-to-terminal refresh API. The remaining gap is a reliable, user-approved refresh signal for isolated CLI processes and a per-client confirmation that an existing AI turn has adopted a new MCP tool list. No test here establishes universal success across all versions, custom paths, remote workspaces, policies, credentials, or in-flight agent turns.

## Reproduction notes

- VS Code watcher transport probe: `vscode-probe/result.json`, Stable 1.148.0, isolated profile on D:; checks create, modify, atomic replace, delete, and atomic create event delivery.
- VS Code native MCP lifecycle probe: `vscode-probe/native-mcp-result.json`; checks atomic add, changed launch config, and removal with the editor process left open. The changed server was explicitly started after the watcher replaced its definition; the test does not claim the `never` autostart policy launches it by itself.
- Copilot CLI: the official 1.0.122 Windows package's published SHA-512 integrity value was validated. Its `help mcp` and `mcp list` were run with an isolated `COPILOT_HOME` on D:. A dummy local server entry appeared in the isolated list; no server executable was launched, and no sign-in or AI prompt was used. The saved output is `D:\xim3k-hub-research\hot-reload-20261208\extensions\copilot-isolation\mcp-isolated-read-result.json`.
- Current VS Code extension-package inventory: no matching Cline, Roo, Continue, or Copilot extension directories were present under the default Stable/Insiders/Cursor/Windsurf extension roots observed during this audit. Source evidence therefore applies to the cited commits and not a locally confirmed installed version of those extensions.
