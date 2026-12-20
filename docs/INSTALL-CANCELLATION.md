# Parallel installation and cancellation

> **Historical implementation notes.** See the [current guide](COMPATIBILITY.md) for supported behavior.

Source archives download concurrently. The hub does not turn five installs into
one download queue. Two shared worker leases bound extraction, dependency
installation, builds and health checks, including across hub processes using
the same data directory. A downloaded source can therefore show **Waiting**
while another job finishes this heavier work.

The installation HTTP client reuses a connection pool. Package installations use
a shared hub-owned npm cache or pnpm store, prefer cached packages, retain frozen
lockfiles and integrity checks, and limit npm sockets to eight per origin per
worker. pnpm uses eight network requests and two build children per worker.
Archive buffers are released after extraction. Existing Node and package-manager
provisioning locks still prevent duplicate shared provisioning.

These limits reduce contention; they do not guarantee equal bandwidth or a
specific speed increase. Network speed, registry throttling, cache state,
antivirus scanning and repository build time still matter. No before/after
five-repository throughput benchmark is claimed.

## Cancellation contract

The card and transfer panel offer **Cancel** while an install or MCP update is
cancellable. **Cancelling…** remains visible until the native worker finishes
stopping its work. Retrying creates a new operation ID. A stale cancellation
request cannot reach a newer installation of the same MCP.

Cancellation checks cover source/API requests, shared-worker and provisioning
waits, extraction, installer/build children and MCP health checks. Only
installation-owned processes are stopped. AI clients are not selected or killed
by process name. Shared caches and verified runtimes are retained for peer jobs.

An atomic gate resolves cancellation versus activation. If cancellation wins,
the existing active revision and saved settings remain unchanged. If activation
wins, cancellation is rejected and the verified installation finishes. The UI
removes Cancel during activation and client synchronization. Cancellation is
not an uninstall, rollback, or application-updater cancel command.

Terminal cancellation is reported separately from an installation failure. A
newly prepared immutable revision can remain as an inactive cached revision;
the active state and client configuration are not switched to it.

## Validation

The frontend smoke runner is `scripts/install-cancellation-ui-smoke.mjs`. It uses
the built frontend in headless Edge with explicitly mocked Tauri IPC and progress
events. Seven scenarios cover five simultaneous jobs, exact-generation cancel,
pending termination, unaffected peers, fresh retry, activation protection, late
rejection and independent completion. This is not evidence of real network
throughput.

The 132-test Rust suite passed, including controlled tests for stalled HTTP
headers/body, two actual concurrent local HTTP requests while both heavy leases
are occupied, cancellation of a shared-runtime-lock waiter, stopped established
Node descendants with an independent peer left running, blocked health stdin,
64 cancellation-versus-commit races, stale operation IDs, retained current and
previous revisions, encrypted configuration, terminal events and retry admission.
Clippy with warnings denied and formatting checks passed.

Five simultaneous job registrations and the UI's five-job overlap were tested;
five complete production package builds were not benchmarked. Filesystem calls
cannot be interrupted in the middle of an OS call. The existing Windows process
spawn precedes Job Object assignment by a small interval: established descendants
were tested, but every possible escaping subprocess is not claimed as covered.

The installed release and personal AI client configuration are excluded from
test fixtures. Successful live AI-app restart is not claimed; see
`CLIENT-RESTARTS.md` for the restart verification boundary.

## Primary references

Checked on 2026-12-07:

- npm socket limits: https://docs.npmjs.com/cli/v11/using-npm/config#maxsockets
- npm cache preference: https://docs.npmjs.com/cli/v11/using-npm/config#prefer-offline
- pnpm network concurrency: https://pnpm.io/settings/network#networkconcurrency
- pnpm build concurrency: https://pnpm.io/settings/build#childconcurrency

Current online documentation can describe newer package-manager defaults than
the pinned repository version. The hub sets explicit limits rather than relying
on an assumed upstream default.
