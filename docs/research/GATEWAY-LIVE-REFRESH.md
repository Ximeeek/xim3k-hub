# Stable MCP gateway: feasibility and isolated protocol experiment

> **Historical evidence — prototype, not shipped.** See the [current guide](../CLIENT-RESTARTS.md) for supported behavior.

Research date: 2026-12-08. This report describes a tested transport prototype and
a production design; it does **not** claim that a gateway has shipped in the hub
or that every supported AI client refreshes its tools dynamically.

## Verdict

A stable, preconnected MCP gateway can make future package additions and routing
changes independent of AI-client configuration discovery. The client connects
once to a hub endpoint. That endpoint updates its tool catalogue and emits
`notifications/tools/list_changed`. A client which actually handles this
notification can discover new tools over its existing connection, with no whole
application restart and no repeated config-file edits.

This does not solve first connection: a client which has not loaded the gateway
still needs its own discovery mechanism once. It does not compel a client to
consume a tool-list notification, refresh an active model turn, or approve new
tools. Source-level and actual-client tests must establish each of those facts
separately. A generic MCP notification is not an external reload command for
another MCP server's configuration.

The current hub architecture is different: `Manager::known_ai_client_launchers`
constructs one `xim3k-<catalog-id>` configuration entry per package, launching
`xim3k-hub --mcp <id>`. `mcp_usage::relay` monitors an opaque one-to-one stdio
session. It does not aggregate servers, rewrite tool names, or multiplex IDs.
Installing a new package therefore introduces a new client configuration entry,
which explains why connected-server notifications alone cannot fix this code.

## Protocol references

The official [MCP 2025-11-25 tools specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
declares `tools: { listChanged: true }`; when tools change, such a server should
send `notifications/tools/list_changed`. Tool discovery is a separate
`tools/list` request and can be paginated. Names should be unique within a
server, case sensitive, 1–128 characters, using the documented character set.
This guidance is not proof of provider-specific lower limits or client support.

The [lifecycle specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)
requires version and capability negotiation during initialization. An aggregator
cannot simply forward an arbitrary child's capabilities or pretend a child was
initialized before completing its handshake. Both pages were fetched directly
on 2026-12-08 and retained as inert research evidence on D:.

## Executed experiment

All files, temporary data, child processes and protocol captures were isolated
under `D:\xim3k-hub-research\hot-reload-20261208\gateway`. No real AI-client
configuration, credentials or personal processes were modified or restarted.
No dependencies were installed. The experiment used the installed Node
v24.18.1, fake stdio children, and a synthetic JSON-RPC client.

Reproduction from that directory:

```powershell
$env:TEMP = 'D:\xim3k-hub-research\hot-reload-20261208\gateway'
$env:TMP = $env:TEMP
node protocol-test.mjs
```

Files retained on D: are `fake-child.mjs`, `gateway.mjs`, `protocol-test.mjs`,
`routes.json`, and `protocol-report.json`. These are research artifacts outside
the repository. The prototype is deliberately tools-only and must not be used
as a drop-in production MCP implementation.

The successful run at 2026-12-08T13:31:48.664Z passed seven checks:

| Check | Observed result |
| --- | --- |
| Stable initialized endpoint | Two independent per-client gateway processes stayed connected throughout all catalogue changes. |
| Child addition | Adding beta after initialization emitted `notifications/tools/list_changed`; a subsequent `tools/list` returned alpha and beta without reinitialization. |
| Name and ID collisions | Both children used raw name `echo`; exposed names `alpha__echo` and `beta__echo` routed correctly. Concurrent numeric ID `42` and string ID `"42"` retained their types and responses despite opposite completion order. Child request counters were scoped to each child. |
| Per-client exclusion | Client b could only see beta; a direct call using a cached alpha name returned `-32602`. |
| Upstream error | A child `-32042` error reached the downstream caller with its original request ID. |
| Removal during work | Alpha disappeared from discovery and rejected new calls immediately; an already accepted 500 ms alpha call completed before that child was closed. |
| Empty gateway | Removing all children left a valid, connected gateway returning an empty tool list. |

The first run also exposed a useful Windows failure mode: replacing the routes
file with `rename()` returned `EPERM` while another process read it. A bounded
retry for sharing errors made the subsequent run pass. Production writes must
keep the hub's existing atomic-write/verification contract, close read handles
promptly, retry only bounded transient sharing errors, and never implement
replacement as delete-then-write. Readers need revision validation, retries and
the last verified state. A malformed or partially published state must not
silently authorize new child commands.

The experiment does not test real clients, model tool-cache refresh,
authorization prompts, resource or prompt routing, server-initiated requests,
cancellation, progress tokens, tasks, logs, frame quotas, or backpressure.
Passing the seven checks therefore establishes feasibility, not readiness.

## Production design for this hub

### Stable entry and safe migration

Introduce a separate `--mcp-gateway <client-id>` mode and one stable owned
`xim3k-hub` entry per enrolled client. Its command must refer to a stable
launcher path which survives hub executable updates. With zero installed MCPs,
the endpoint must initialize successfully with an empty catalogue; it must not
exit simply because no package is active yet.

Do not reinterpret an old direct-launcher ownership receipt as gateway consent.
Connect must create the gateway through the same typed merge, encrypted backup,
optimistic snapshot check and provenance ledger used by current connections.
Legacy direct entries can be retired only if still byte-for-byte provably owned.
Externally edited or preexisting entries stay protected. Migration must avoid
showing both gateway tools and their legacy direct equivalents as a completed
state. An already running legacy client can keep its direct process until an
idle, verified transition; the hub must disclose that one-time limitation.

After migration, package installation updates hub-owned routing/catalogue state,
not the client file. Per-client graph decisions remain separate from ownership.
Disconnected clients must not be re-enrolled by a package installation or graph
edit. One gateway process per actual client session is preferable initially:
it naturally preserves distinct capability negotiation, roots, approvals,
subscriptions, cancellation state and working directories. Avoid sharing one
authenticated child session across unrelated clients.

### Authoritative routing and accepted work

Gateway routes must derive only from verified installed manifests, active
revisions and enrolled per-client include/exclude state. A route file is not an
arbitrary command execution API. Secrets continue to come from existing secret
storage; route snapshots contain no tokens. Respect current installation
validation, child working directories, minimum runtime versions, manifests,
Windows Job Objects, protected package leases and activity gates.

Publish a new catalogue revision only after a new child initializes and its
bounded lists validate. Debounce/coalesce notifications, while preserving the
latest revision. On removal, deny new calls for the removed route immediately,
hide its tools, notify, and drain accepted work before closing that exact owned
child. This prevents cached client tool lists bypassing graph exclusions. It
does not mean an already accepted operation is undone. Existing active-request
and task accounting must remain authoritative for uninstall/update safety.

Retain the old revision for in-flight requests across package updates. A child's
crash marks only its own routes unavailable and fails affected requests with
bounded errors; it must not kill independent children. Never terminate an AI
client as a gateway recovery strategy.

### Names, metadata and bidirectional routing

Maintain a deterministic persistent mapping from `(server-id, original-name)` to
one exposed name. The prototype's simple concatenation is inadequate for long
or adversarial names. Use an allowlisted prefix plus a collision-resistant hash
suffix when truncation is needed, enforce the strictest supported provider
limit, and retain the original mapping for calls. Preserve descriptions,
annotations, input/output schemas, structured content, resource links, images,
audio and embedded resources without rendering or executing them. A changed
schema at the same name needs a catalogue revision and re-discovery.

Every downstream request, child request, server-initiated request, progress
token, cancellation target, task ID and subscription must be correlated by
session, child and direction. JSON number and string IDs are distinct. Do not
forward `sampling/createMessage`, `elicitation/create`, `roots/list` or other
child requests using a shared numeric namespace. Do not advertise unsupported
capabilities. Client consent and client authorization remain in the client.

Prompts need namespacing and a reverse map for `prompts/get`. Resources and
templates require an explicit reversible URI strategy, including embedded and
linked URIs in tool results, subscriptions and update notifications. Passing
every URI through unchanged creates collisions between children. Arbitrary
remote URLs must not be fetched merely because they appear in a result.

Authentication, trust and policy changes cannot be hidden by aggregation. A
single gateway approval may otherwise accidentally broaden consent to future
tools. Preserve an explicit per-package enrollment policy and display client
approval requirements when necessary. OAuth callbacks must remain bound to the
correct upstream, account and session, with state validation. No extraction of
private application IPC tokens is needed or justified by this design.

### Protocol and lifecycle coverage required before shipping

Use a maintained MCP SDK or implement an explicitly bounded protocol version
matrix. Include initialization failure, malformed frames, unexpected IDs,
client/child exits, cancellation races, deadlines, paginated tools/resources/
prompts, Unicode, duplicate names, invalid schema limits, request quotas,
write-backpressure limits, child logs, dynamic child tool lists, and queued
notification storms. Expose health separately from configuration presence and
from active work.

Do not overwrite the running gateway executable during self-update. Put stable
launcher/runtime ownership into the existing update/lease design or use
versioned executables behind a stable dispatcher. A hub UI shutdown must not
terminate gateways still owned by AI-client stdio sessions.

## Minimum client acceptance tests

For every claimed supported surface and version, open a gateway with alpha,
verify its actual connected tools, add beta without editing the client file,
observe the client's actual second `tools/list`, and verify beta is offered on
the next eligible turn. Remove beta and verify both catalogue refresh and
gateway-side rejection of a cached beta call. Run the same test during an
active alpha request, with a failed child, and with client tool approvals.

Classify results separately as file watcher, own-session MCP RPC, dynamic
connected-gateway list, next-turn adoption, or manual fallback. An MCP server
sending a notification is not proof the AI client consumed it. A successful RPC
against a newly spawned test app-server is not proof an existing desktop
app-server was refreshed.

Where a client ignores dynamic tool notifications, a fixed `list_sources` plus
`call_source_tool` façade could technically retain a stable top-level tool list,
but it changes tool schemas, discoverability, auditing and approvals. It is a
distinct product/compatibility mode, not transparent MCP hot reload, and was
not tested here.

## Storage observation

Before this agent's work, C: free space was 14,534,770,688 bytes; after the
protocol and document-source tests it was 14,536,220,672 bytes. D: free space
changed from 101,010,563,072 to 100,520,546,304 bytes while parallel research
agents were also active. These are machine-wide measurements, not a claim of
exclusive per-agent disk usage. This agent installed no dependencies and kept
its research artifacts on D:.
