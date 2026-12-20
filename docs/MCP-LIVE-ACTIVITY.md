# MCP activity and idle-session removal

> **Historical implementation notes.** See the [current guide](COMPATIBILITY.md) for supported behavior.

Status: included in v0.5.1, after the original v0.5.0 release.

## Reported failure and cause

Opening Codex could start an MCP process without any prompt or tool call. The
launcher retained a shared revision lease until that process exited. Uninstall
interpreted every retained lease as active AI work. Disconnect correctly removed
owned configuration entries, but an already-running client retained its cached
MCP process. Disconnecting every client therefore did not unblock uninstall.

The revision lease was necessary to protect executable files; its interpretation
as proof of active work was wrong. Configuration presence also cannot establish
whether an existing process is executing a request.

## Current behavior

Installed cards show the client executing an unfinished MCP operation, for
example `Using now · Codex`. Details list clients and outstanding request counts,
with separate `Connected · idle` and `Starting · no calls` states. A configured
client with no live transport is not included as an active user.

The frontend samples a lightweight native `get_mcp_usage` command sequentially
approximately once per second. A call shorter than that interval may finish
between samples. This is a current-state view, not a complete invocation log.
Failed reads clear the previous active indication rather than retaining it.

The stdio launcher observes JSON-RPC in both directions. `tools/call`,
`resources/read`, `prompts/get`, completion requests and unknown request methods
count as work. Initialization, discovery/list requests, pings and known protocol
maintenance do not. Maintenance requests still retain a safety gate until they
finish; uninstall can briefly refuse while a connection is negotiating.

Request IDs retain their JSON type and direction. A server sampling/elicitation
request cannot complete an unrelated client request sharing its ID. Only the
matching result/error completes a request; progress and cancellation notifications
do not. MCP background tasks retain work until terminal task status or a
successful `tasks/result` response. A client that disappears causes its owned
server job to be reaped and its leases to be released.

## Attribution and privacy

Client attribution comes from `initialize.params.clientInfo.name`, mapped to a
fixed product allowlist. It is a protocol-reported identity, not OS attestation
or a way to distinguish individual prompts/windows. Unknown identities appear
as `Unidentified client`. Identical client products are grouped in the UI.

Live sidecars persist only an opaque session UUID, revision commit, allowlisted
client ID, outstanding-operation count and phase. They contain no prompt text,
arguments, tool results, arbitrary client names, environment values, usernames,
process command lines or local paths. OS-held liveness leases establish whether
a sidecar is current. Unlocked stale records are pruned; concurrent normal exits
do not fail the entire snapshot. Reads and directory inspections are bounded.

## Uninstall and disconnect safety

Uninstall first acquires an exclusive activity gate for that MCP. Each launcher
holds a shared gate throughout unfinished requests, background tasks and pending
transport writes. The gate prevents a new call from racing idle-session removal.

When idle, monitored launchers observe a generation token and close only their
own child process jobs. Uninstall waits up to four seconds for revision leases
before deleting downloaded versions. It preserves research data, saved MCP
settings and client configuration entries. Other MCPs and AI client processes
are untouched. A new installation starts with the current stop generation, so an
old removal command cannot terminate newly created sessions.

Disconnect continues to edit only unchanged entries proven owned by the hub.
It pauses automatic additions and preserves unrelated or edited settings. It
does not interrupt an active tool call or pretend that removing a configuration
entry closes a cached transport. Feedback now makes that distinction explicit.

Windows modern launchers use a shared lock on byte 1 of the existing revision
lease file. This still conflicts with every legacy whole-file exclusive deletion
or application-update lock. An exclusive byte-0 probe detects old whole-file
shared sessions even when modern peers use the same revision. Closing the file
releases the byte-range lease; `fs2::unlock` must not be used for this range.
New launchers wait briefly for transient revision-lock contention. Polling does
not acquire an exclusive lock over their byte-1 leases.

Already-running launchers from older builds cannot retrospectively report tool
activity or obey idle retirement. They show `Activity unknown · restart client`.
Restart their AI client using the updated launcher once. No arbitrary PID or
client process is killed to bypass a legacy lease. Old binaries retain their
original nonblocking startup behavior until replaced; they cannot receive the
new bounded-wait fix in memory.

The shipped/tested target is Windows. The non-Windows fallback retains whole-file
locks and conservatively reports untracked activity where it cannot distinguish
legacy from modern holders; this work makes no equivalent Unix validation claim.

## Transport bounds

Each direction has an independent writer, so large pipelined requests cannot
prevent the opposite direction from draining progress/results. The observer
keeps the gate until writes are acknowledged. Limits are 32 MiB per newline
JSON-RPC frame, 4,096 outstanding requests/tasks per direction/category, 64 MiB
queued output across both directions, 4,096 queued writes and a 60-second write
stall deadline. Malformed/unsupported frames, duplicate unfinished IDs or quota
violations close only the owned transport and release its resources. Unfinished
tool execution itself has no invented timeout. Arrays/batched JSON-RPC messages
are not accepted by this stdio observer.

## Reproduction and validation

Build the source/debug executable, then run:

```powershell
cargo build --manifest-path src-tauri/Cargo.toml --bin xim3k-hub
npm run test:mcp-usage
npm run test:mcp-usage-ui
node scripts/lifecycle-smoke.mjs src-tauri/target/x86_64-pc-windows-msvc/debug/xim3k-hub.exe
```

The two new harnesses require a source-built executable under a `debug` directory
and refuse release executables. Both use isolated hub storage and client homes.
The protocol harness uses controlled local Node MCP fixtures without network
access. The UI harness opens the actual debug WebView, uses real native IPC and
controlled MCP pipes, disables automatic app updates in its isolated WebView,
and holds the fixture catalog lease to avoid automatic GitHub catalog reads.

Validation on Windows, 2026-12-07:

| Check | Result |
| --- | --- |
| Rust unit/regression suite | 110 passed |
| Rust formatting and Clippy, all targets, warnings denied | Passed |
| Frontend tests | 41 passed, including 7 live-usage semantic cases |
| Native stdio/config scenarios | 15 passed |
| Actual source/debug WebView scenarios | 6 passed; zero page errors |
| Existing lifecycle/rollback/config scenarios | 6 passed |
| TypeScript/Vite build | Passed |
| Source privacy scan | Passed, zero findings |

Native scenarios cover idle initialization/discovery; active-call refusal before
state/config/file mutation; configuration disconnect during work; cancellation;
simultaneous Codex/Claude attribution; reverse request IDs; error completion;
1 MiB results; asynchronous tasks; twelve pipelined 1 MiB requests with large
backpressured progress; paused result consumption; private-data canaries; cached
idle retirement after disconnect; reinstall generations; sixteen concurrent
startups during activity polling; EOF and server crash cleanup. Rust tests also
cover mixed legacy/modern leases, stale sidecars and task-result completion.

Evidence is generated locally under `artifacts/mcp-usage-smoke.json`,
`artifacts/mcp-usage-ui-smoke.json`, `artifacts/lifecycle-smoke.json` and
`artifacts/screenshots-mcp-usage/` (ignored by Git). Screenshots show controlled
fixture activity, not real external AI prompts.

Harness corrections: the first config assertion incorrectly expected removal
of harmless blank separators added during Connect; it now verifies every
original byte and permits only trailing whitespace. A Node stdout-only close
fixture did not actually close all Windows pipe handles, so the native check
uses a real server crash instead; stdout-EOF handling remains implemented, with
no claim of a separate successful stdout-only live test. Initial modal artwork
checks exposed a stalled source dev server. Vite now ignores Rust outputs,
downloaded MCP test trees and artifact/WebView storage. Native artwork decoding
and all six UI checks subsequently passed with the corrected source server.
Early UI harness attempts allowed the existing automatic catalog scan and
encountered GitHub rate limits; the final fixture lease prevents these requests.

## Production boundary

During the original activity repair, no release executable was launched, stopped
or replaced. The installed production executable SHA-256 was identical before
and after the native UI test. The debug fixture process alone was closed
afterward. That repair initially shipped only as source commits. v0.5.1 bundles
it with clearer application-update access, using the original signing identity.
Publishing the new update does not manually install it into the user's existing
production directory. See the v0.5.1 validation report for that separate release.
