# Codex live MCP refresh research

> **Historical evidence.** See the [current guide](../CLIENT-RESTARTS.md) for supported behavior.

Date: 2026-12-08  
Scope: Codex CLI, the Codex IDE extension, and the Codex desktop app.  
Installed executable inspected: `codex-cli 0.172.0`, SHA-256 `3F42B12274B353ECB3EC555E6C8D0A43F6C6CB29C3A546179BC12DEE4855DEB6`.  
Matching OpenAI/Codex source tag: [`rust-v0.172.0`](https://github.com/openai/codex/tree/rust-v0.172.0), peeled commit `3d86e43b075adeba2193ec5c22ac92f55afd82e6`.

## Verdict

Codex's app-server implements an official MCP-only hot-reload request, `config/mcpServer/reload`. It updates configuration for already-loaded threads without restarting the app-server or dropping either control connection. An isolated Windows test against the installed 0.172.0 executable verified additions, removals, and a same-process tool-list update.

This does **not** make hot reload universally available to an external hub. Codex's default app-server transport is stdio and accepts just its owning client. It has no external control socket for a sibling hub process to address. A separately configured multi-client app-server uses a local WebSocket-over-Unix-domain-socket control endpoint and can receive the reload RPC from another process. The socket's protected directory is user-specific; insecure pre-existing directories are rejected.

The currently running Codex process inspected during this research was launched in stdio mode. A read-only connection attempt through Codex's official proxy to the conventional default socket failed with Windows error 10061 (connection refused). A zero-byte socket-path file existed but was stale; it was not a usable endpoint. Consequently, the hub cannot send the reload request to this running Codex instance through the supported socket transport.

For Codex clients, the preferred hub behavior is therefore conditional:

1. If a verified, user-private multi-client Codex app-server socket is already available, connect through `codex app-server proxy --sock <socket>` and send `config/mcpServer/reload` using the negotiated app-server protocol. This refreshes loaded threads while preserving the server process and clients.
2. Otherwise, report that existing conversations need a new session or Codex's supported refresh action. A new thread in an already-running app-server reads the changed MCP configuration without restarting that server; an existing thread does not adopt added/removed servers until its runtime is refreshed.
3. Retain the client-specific restart path as a last resort. OpenAI's current MCP guide still tells desktop users to select **Restart** and IDE users to select **Restart extension** after a settings change. It does not document an external command for silently invoking either UI action.

Do not infer live use from `mcpServerStatus/list` alone. Before a refresh, that endpoint can read the new global config and display a new server with `runtimeStatus: null`, while a call made on an existing thread still returns `unknown MCP server`. Verify the owning runtime after reload, for example by listing status with the thread ID and making an MCP call on that same thread.

## What each Codex surface supports

| Surface | Configuration scope | Least disruptive supported behavior | Automatic external refresh verdict |
| --- | --- | --- | --- |
| Codex CLI / TUI | `~/.codex/config.toml`; CLI and IDE/Desktop share the user MCP configuration. | A new conversation in a running app-server reads the changed config. `/mcp` displays server status and supports MCP login; the inspected TUI command has no reload action. If an external app-server socket is configured, send `config/mcpServer/reload` to refresh its already-loaded conversations. | **Conditional.** Works through the documented app-server RPC only when the owning server exposes the configured multi-client socket. The default stdio server has no sibling-client control channel. |
| Codex IDE extension | Shared `~/.codex/config.toml`. | OpenAI's MCP instructions say **Restart extension**. This targets the extension rather than the whole editor, but it remains a restart of the extension host component. An already-running shared app-server can instead receive `config/mcpServer/reload` when an authorized control socket is available. | **Conditional.** There is an app-server hot-reload primitive, but it is not exposed as a documented external hub command for the normal extension launch. No IDE UI or extension process was modified for this research. |
| Codex desktop app | The same shared `~/.codex/config.toml`. | OpenAI's MCP instructions say **Restart** in MCP server settings. New conversations in a running app-server use current configuration. The same app-server RPC can refresh loaded conversations only if the app's actual owner exposes its control socket. | **Conditional, generally unavailable to a sibling process.** The observed running app-server used stdio; the default control socket refused connections. No hidden UI refresh method was found in official docs or the inspected open-source path. |

OpenAI documentation says Codex Desktop, Codex CLI, and the IDE extension share MCP configuration: [Codex MCP guide](https://developers.openai.com/codex/mcp/). It documents desktop **Restart**, IDE **Restart extension**, and TUI `/mcp` for viewing servers. The app-server method catalog documents `config/mcpServer/reload` as reloading MCP configuration from disk and queuing refresh for loaded threads: [App-server protocol guide](https://developers.openai.com/codex/app-server/#protocol-reference).

## Source evidence

- [`mcp_refresh.rs`](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/src/mcp_refresh.rs#L10) implements strict reload. It loads global and per-session layers, visits loaded thread IDs, and calls `refresh_mcp_config` on each thread, with bounded retries for concurrent changes. The refresh request contains enterprise policy validation and fails closed when a policy refresh is rejected.
- [`mcp_processor.rs`](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/src/request_processors/mcp_processor.rs#L97) handles `config/mcpServer/reload` in the existing server process.
- [`common.rs`](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/src/protocol/common.rs#L1376) registers the method in app-server's global `mcp-registry` request lane. The app-server guide lists the method in the protocol catalog.
- [`lib.rs`](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/src/lib.rs#L837) identifies stdio as single-client mode. The control-socket acceptor is started only in the separate `UnixSocket` transport branch at lines 850–866. Therefore an ordinary stdio owner has no external socket endpoint.
- [`transport/mod.rs`](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-transport/src/transport/mod.rs#L16) defines the user `CODEX_HOME/app-server-control/app-server-control.sock` path and parses the multi-client `unix://` transport.
- [`app_server_proxy.rs`](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/cli/src/app_server_proxy.rs#L1) relays standard input/output bytes to a specified app-server control socket. The installed CLI exposes `codex app-server proxy --sock <SOCKET_PATH>`.
- [`connection_manager.rs`](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/codex-mcp/src/connection_manager.rs#L290) supports MCP `notifications/tools/list_changed` notifications and refreshes the tool catalog without reconnecting when the server advertises `listChanged` and Codex configuration enables tracking.
- [`slash_dispatch.rs`](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/tui/src/chatwidget/slash_dispatch.rs#L876) handles `/mcp` as inventory, verbose inventory, or login. There is no reload verb in that handler.
- [`windows_socket_validation.rs`](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/uds/src/windows_socket_validation.rs#L47) validates that a Windows socket directory belongs to the current user and has a protected ACL. In the isolated test, an inherited, broadly accessible test directory was rejected; Codex successfully created and used a new private directory on D:.

Some app-server protocol fields are gated behind the `experimentalApi` initialization capability. The isolated RPC test initialized with `experimentalApi: true`. Before integrating, confirm whether the target's app-server accepts the method for the discovered protocol version; treat method-not-found or a rejected refresh as a failed hot refresh and use the normal client fallback.

## Isolated Windows tests

All fixtures, configs, logs, npm cache, and server state were written under `D:\xim3k-hub-research\hot-reload-20261208\codex`. The tests used the installed Codex 0.172.0 binary but set `CODEX_HOME`, `TEMP`, and `TMP` to isolated D: paths. They used fake local MCP stdio servers, no account credentials, and a dummy model provider at an unused loopback port. No personal Codex process was restarted, no release app was launched, and no personal configuration was changed.

### Isolated stdio app-server

`live-refresh-results.json` records the first test. The test started an app-server with default stdio transport, loaded one ephemeral thread, and then rewrote only the isolated config:

- Before reload, `mcpServerStatus/list` showed newly configured `beta` with no runtime status, while `mcpServer/tool/call` on the old thread returned `unknown MCP server 'beta'`.
- After `config/mcpServer/reload`, the same loaded thread successfully called `beta` without closing either the app-server or its stdio client connection.
- Removing `alpha` and reloading caused calls on the same loaded thread to return `unknown MCP server 'alpha'`.
- A new thread picked up `gamma` without a process restart or an explicit reload. The old loaded thread still returned `unknown MCP server 'gamma'` until refreshed.
- The server process remained alive through both reloads. Invalid TOML returned a JSON-RPC error identifying the parse failure.

### Isolated multi-client Windows socket

`socket-refresh-results.json` records the second test. The test launched an isolated app-server on a D: `unix://` socket, then connected two independent clients through two separate official `codex app-server proxy --sock` processes.

- One client owned an active loaded thread; the second client edited only the isolated MCP config and called `config/mcpServer/reload`.
- The owner's same thread immediately called the added server successfully. After removal and another reload, the same thread's call failed with `unknown MCP server 'alpha'`.
- Both WebSocket clients remained open and the owner app-server PID remained unchanged.
- The same test's fixture advertised `tools.listChanged`; changing the fake server's tool list produced a successful call to the newly named tool without replacing the server connection.

### Current process reachability

`existing-endpoint-read-only.json` contains an initialize-only probe of the actual default Codex control-socket path. The official proxy failed with Windows error 10061, “actively refused it.” The live app-server command line used `app-server -c thread_unload_delay_secs=0`, which selects the default stdio transport. The probe sent no reload RPC, started no daemon, and changed no config.

These results prove the Codex engine can do hot refresh when its existing app-server is addressable. They do not prove the normal desktop or IDE host launches a multi-client socket, and they do not test a currently executing model turn, only a loaded idle thread followed by MCP calls on that thread.

## Safe hub integration boundary

1. Discover Codex's effective `CODEX_HOME` without reading command-line contents or credentials. Do not assume the default home if an override is configured.
2. Probe only the expected app-server control path with a short bounded connection. A path that merely exists is not proof of a live socket. Require a successful WebSocket upgrade and protocol `initialize` response with a compatible server version.
3. Require the socket to be a user-private Codex socket. Never create, repair, loosen, or replace a directory/ACL beside the user's live profile. A private directory created and owned by Codex is the expected case.
4. Send only `config/mcpServer/reload` via the official proxy. Do not send daemon shutdown, restart, arbitrary shell, thread-input, or settings-write requests. Use the endpoint only after proving it belongs to the Codex MCP owner, not merely because some socket responds.
5. Verify the same loaded thread through `mcpServerStatus/list` and a known server entry. Account for the status API's global-config snapshot: a newly listed server with null runtime status is not a successful reload.
6. Surface successful hot reload separately from “new session needed” and “restart extension/app required.” If no endpoint is available, the hub cannot silently retrofit one into an already-running stdio process. A future opt-in Codex launch profile could start the app-server with the supported `unix://` listener, but that changes how the client is launched and is not a safe transparent retrofit.

## Disk and isolation

Research payloads and the small WebSocket protocol-test dependency stayed on D:. C: free space was 14,578,810,880 bytes before the first research probes and 14,215,684,096 bytes at the final check. The intervening decrease was about 347 MiB, consistent with unrelated system activity; this work did not write its test or download artifacts to C:. D: retained more than 99 GB free. Isolated test Codex processes and proxy children were closed after each test.
