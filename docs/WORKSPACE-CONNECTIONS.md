# Workspace connection graph

The workspace graph edits the saved relationship between an installed MCP and an
AI client that the user has already connected to this hub. Detecting a client or
finding an identical launcher in its configuration is not enrollment. Clients
enter the graph only through the existing explicit Connect/enrollment flow.

## Native interface

- `get_workspace_graph()` returns `{ clients: WorkspaceClient[] }`.
- A client has `id`, `name`, `running`, `restartRequired`, `problem`, and `edges`.
- An edge has `mcpId`, `enabled`, `connected`, `removable`, `conflict`, and `problem`.
- `set_workspace_connection({ clientId, mcpId, enabled })` changes one edge and
  returns `{ clientId, mcpId, enabled, changed, message, runtime }`.

`enabled` is the user's persisted selection. `connected` describes the actual
saved launcher. Neither means a tool call is active. `removable` is true only
when the exact current entry can be proven to originate from an unretired hub
receipt. Existing identical entries that were manually created remain protected;
edited entries remain protected even when their name starts with `xim3k-`.

The graph only changes installed MCPs. A client removed with Disconnect no
longer appears in the graph and cannot be enrolled implicitly by an edge action.
Initial Connect adds all offered installed MCPs. Newly installed MCPs continue
to be added to enrolled clients by default. A graph opt-out persists through
repeated Connect, install/update synchronization, rescans, and hub restarts.

## Persistence and preservation

Per-client `routing.json` lives beside the existing encrypted connection backups
and ownership receipts in the hub data directory. Schema 1 binds selection to a
client ID and its exact configuration path. It contains excluded launcher names
and per-name retired ownership operations; it contains no configuration values,
credentials, or executable arguments. The file is bounded to 512 KiB.
The existing ownership ledger is bounded to 512 addition operations and 64 MiB
of decrypted backup/witness bytes. Each prospective before/after snapshot is
counted before writing configuration, including files with identical content.
A further addition is refused before the ledger becomes unreadable.

Ownership is retained independently for each name, including when an operation
originally added multiple MCPs. Removing one edge does not retire ownership of
its peers. Explicitly re-adding a removed edge creates a new ordinary connection
receipt without re-adopting an old or manually recreated entry.

All operations use the existing client-configuration lock, format-aware merge
and removal routines, encrypted verified backups, optimistic snapshot checks,
and atomic configuration replacement. JSON, JSONC and TOML retain unrelated
settings, server entries, and comments under the existing format contract.

A pending routing journal records exact before/after configuration hashes before
a replacement. Recovery accepts only one of those states, resolves the selection
before subsequent writes, and fails closed if an external edit matches neither.
A damaged routing receipt never authorizes removal or automatic additions.

Removing every current edge preserves explicit client enrollment, so a future
new MCP can still be added. Existing opted-out MCPs stay excluded. Remaining
included launchers must still match their ownership evidence before automatic
additions; a graph preference does not bypass external-edit protection.
Disconnecting and reconnecting a client with every MCP excluded restores
enrollment without changing its settings or silently re-enabling excluded MCPs.

## Running clients

Edge changes do not terminate AI clients or existing MCP processes. Successful
configuration changes track the currently running client generation using the
same restart receipt as normal Connect/Disconnect. The result reports whether
that client needs to restart to load the configuration. An edge shown as removed
can therefore coexist temporarily with an MCP process cached by a running client.

## Validation

`cargo test --locked --manifest-path src-tauri/Cargo.toml clients::tests --lib`
includes temporary-directory tests for enrollment boundaries, all three config
formats, repeated operations, future installations after all edges are removed,
protected manual/edited entries, moved launcher ownership, external-edit checks,
and interrupted journal recovery. These tests never alter real AI client configs.
