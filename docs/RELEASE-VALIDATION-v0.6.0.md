# v0.6.0 — personal connection workspace

> **Historical evidence.** See the [current guide](APP-UPDATES.md) for supported behavior.

## Behavior

Personal workspace now opens an interactive connection map. Source nodes are
installed MCPs; destination nodes are clients explicitly enrolled with Connect.
Detection alone never enrolls a client. New clients receive the offered installed
sources and future installations by default. Individual graph exclusions persist
through rescans, reconnects, future installs, and hub restarts.

Users can drag an output port to a client or use keyboard-accessible ports and
connection switches. A source can connect to multiple clients, including all
eligible enrolled clients. A batch reports partial failure and reads the saved
configuration back; it never claims an optimistic connection succeeded. Canvas
pan, zoom, fit, empty states, protected entries, and restart notices are included.
The first installed tool introduces the map without stealing keyboard focus.

Lines represent saved launcher configuration, not active MCP calls. A running
AI client is marked separately. Removing a connection does not terminate an
existing MCP process; the AI client may need to restart to reload its settings.
Only entries with exact hub ownership evidence are removable. Other settings,
comments, preexisting identical servers, and externally edited entries remain
protected. Configuration writes retain the existing lock, backup, snapshot,
atomic replacement, and client generation tracking. The routing journal recovers
only exact before/after states.

Explicit reconnect also works after every MCP was excluded and the client was
disconnected. It restores enrollment without rewriting the client configuration
or silently enabling excluded sources. New ownership receipts are refused before
the existing 512-operation or 64 MiB recovery-history limit would be exceeded.
Duplicate snapshot contents are counted per stored file.

Stack Overflow (`Ximeeek/stackoverflow-mcp`) is admitted with its actual Node 22+,
npm, `dist/server.js` launch contract, setup profiles, and bundled vector mark.
It is labeled **In development — May not work as expected**. Admission checks
installability and startup; it does not establish full live-site reliability.

AI surface badges use delayed, themed hints with stationary-pointer intent,
keyboard focus, Escape, viewport clamping, and reduced motion support. Settings
can open a prefilled bug report for the hub or a selected catalog project. Only
the supplied title/body enter the GitHub draft; nothing is submitted automatically.
Native URL validation limits these drafts to the compiled project repositories.
The header GitHub link points to the hub repository; its target was regression
checked. Catalog counts are dynamic. Connect remains accessible when a package
also has an update available.

## Validation

- 62 frontend unit tests passed.
- 169 native unit tests passed; the opt-in live release test is separately gated.
- Strict Clippy for all targets with warnings denied passed.
- Production frontend and source debug desktop builds passed.
- Eight controlled workspace UI scenarios passed, including pointer and keyboard
  linking, persisted exclusion across reload, failed-write recovery, enrollment,
  18 clients, minimum window layout, both themes, and map fitting.
- Four isolated tooltip/issue-draft scenarios passed; five issue URL unit tests
  and the native URL allowlist regression passed.
- Existing seven application-update UI scenarios passed.
- Stack Overflow actual source install/start/update/uninstall/reinstall tests
  passed in isolated data/client homes; its startup exposed 27 tools.
- Native client UI smoke exercised real Tauri IPC with synthetic client homes,
  including selective graph changes preserving personal settings and peers.
- Source/executable/package privacy checks and updater signatures are release
  gates. Release preparation retains the existing updater key and endpoint.

## Boundaries

The user's production executable, running AI sessions, and personal client
configuration were not changed. Native UI tests use a separate source debug
application and isolated data/client directories. Frontend browser checks use
synthetic IPC. An initial legacy UI runner selected a repository build and stale
fixture history; it was corrected to use the source debug binary, fresh ownership
history, bounded metadata-only fixtures, and both supported WebView URL schemes.
No test executes an application installer or submits a GitHub issue.

Undetected clients cannot be dragged into the workspace to enroll them. That
future interaction was explicitly deferred. Live Stack Overflow research,
challenge handling, and external helper availability remain source-level limits.

## Public release verification

Published: https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.6.0

The stable update endpoint returned 0.6.0 on 2026-12-08 at 09:12:23 UTC.
All seven uploaded asset digests and sizes matched the prepared local files.
The public installer matched the prepared bytes and independently verified
against the original production updater public key. The updater endpoint and
signing identity are unchanged.

- Source tag: `12c2389881c7e65bbf3018ea46e0ce406502d6a6`.
- Installer: `xim3k-hub_0.6.0_x64-setup.exe`, 3,609,399 bytes.
- SHA-256: `a855b3ced30f67cd965949e321370a2d721e02e080123d9b76ee3c2a849c844a`.
- The explicit native live-release test fetched 0.6.0, verified its signature,
  and reopened its isolated cache offline three times with identical bytes and
  exactly one payload. The installer was never executed.
- The user's existing production executable retained its original hash and
  process; it was not replaced, restarted, or used to run the new UI tests.

The release attachment is the prepublication validation record. This repository
appendix adds public endpoint/cache evidence without replacing published assets.
