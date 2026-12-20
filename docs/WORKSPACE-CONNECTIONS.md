# Workspace connection graph

The workspace graph edits the saved relationship between an installed MCP and an
AI client that the user has already connected to this hub. Detecting a client or
finding an identical launcher in its configuration is not enrollment. Clients
enter the graph only through the existing explicit Connect/enrollment flow.

## Edit connections

Open **Personal workspace**. Drag an installed MCP output to a connected client
or select a node and use its switches. Dashed links are pending background
saves. Review any conflicts before retrying. To disconnect, select the MCP and
drag the highlighted client input away. Press Esc to cancel the drag.

Use **Fit** to see all nodes. Layout is local. For a saved connection, follow
the [client refresh instructions](CLIENT-RESTARTS.md) to load it.

## Native interface

The remaining sections describe the implementation for maintainers.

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

## Interactive editing and save queue

`WorkspaceStore` belongs to the application, outside the graph page lifecycle.
Each click updates the displayed desired state synchronously. The affected row
says **Saving…** and pending connections are dashed; these do not claim that the
AI client has already loaded a change. The switches remain interactive while
other writes are pending. Navigating between tabs does not discard the queue.
Normal window closing waits for pending writes to finish; an OS crash or forced
process termination can still lose edits that have not reached the native layer.

A 100 ms initial window coalesces quick edits to the same edge. Returning an
unsent edge to its original state skips the native write. A newer intent arriving
during a write remains queued after that write settles. Native operations stay
serial, retaining the existing cross-process configuration lock and protection
checks. After a batch, one authoritative graph read replaces the old per-edge
full scan. An error triggers an immediate read before processing newer edits,
because a native error can occur after a configuration replacement. Failed
uncommitted edits roll back, other queued edges continue, and the error remains
visible. A failed recovery read discards that edge's unverified newer intent;
the final scan reports any continuing inability to read the configuration.

Connecting reuses the process-generation result already returned by the safe
native connection routine, removing two redundant process queries per addition.
Disconnecting retains its before/after process capture and returns that result
without a third scan. Neither optimization relaxes restart or ownership checks.

Select an MCP or click a wire to identify the connection before detaching its
client endpoint. Only a removable hub-owned edge exposes the detachment gesture.
A release outside the input port after at least 10 screen pixels of movement
requests disconnection. Returning to the port's hit area, Escape, pointer
cancellation, or lost capture cancels it. A plain port click does not disconnect.
Switches provide the equivalent keyboard-accessible action.

Both MCP and AI-client cards can be dragged, including across their original
columns. Wires track their actual node positions. Focused cards support arrow
keys (16 graph units; Shift increases this to 48). Positions alone are stored in
WebView local storage under `xim3k-hub:graph-positions:v1`. Restored keys and
coordinates are validated and bounded; no client configuration is involved.
Reset layout removes custom positions. Fit includes negative coordinates and
leaves room for canvas controls. Resizing the canvas fits the graph; ordinary
background scans preserve its viewport and custom positions.

A non-passive wheel listener consumes wheel scrolling inside the canvas and
zooms around the pointer without requiring Ctrl. Pixel, line, and page deltas
are normalized. Wheel input elsewhere keeps the surrounding page's behavior.
Dragging the canvas background pans it. Zoom buttons and F-to-fit remain usable.

## Validation

`cargo test --locked --manifest-path src-tauri/Cargo.toml clients::tests --lib`
includes temporary-directory tests for enrollment boundaries, all three config
formats, repeated operations, future installations after all edges are removed,
protected manual/edited entries, moved launcher ownership, external-edit checks,
and interrupted journal recovery. These tests never alter real AI client configs.

`npm test` also checks delayed six-edge saves, serial execution, intent
coalescing, edits during a write, stale scan protection, partial-commit errors,
failed-write rollback, protected entries, and page unsubscription.
`npm run test:workspace-ui` exercises the built UI with synthetic IPC, including
real pointer gestures, cancellation, layout persistence, keyboard movement,
wheel anchoring/no page scroll, 18 clients, and six delayed saves across tabs.
