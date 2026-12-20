# v0.6.2 — responsive, movable connection graph

> **Historical evidence.** See the [current guide](APP-UPDATES.md) for supported behavior.

## Problem and resulting behavior

Editing one connection previously locked every graph control until a native
configuration write and another full workspace scan finished. Six changes to a
single client therefore required six separate waits. Adding an edge also took
four process snapshots despite the connection routine already returning its
verified before/after restart result. Removing an edge took three snapshots.

The graph now displays each desired change immediately with an explicit pending
indicator. A serial application-owned queue saves it in the background, keeps
other switches usable, and continues when the graph page unmounts. A 100 ms
initial coalescing window skips redundant unsent edits. A newer click on an
in-flight edge survives until its final desired state is saved. One scan follows
each drained batch. Failed writes restore actual state and report the error;
recovery also handles errors occurring after a committed configuration change.
Normal window closing waits for queued writes rather than silently losing them.

The native connection path reuses its existing restart result, reducing process
captures to two for either addition or removal. Existing configuration locks,
encrypted backups, ownership receipts, crash journals and external-edit checks
remain in force. Running clients are not restarted automatically by graph edits.

Both node types can be dragged and their wires follow. Positions survive tab
navigation and relaunch using bounded, validated local WebView preferences. Fit
handles negative coordinates and leaves space for the controls; Reset restores
the original arrangement. Focused cards support arrow-key movement. Selecting
an MCP or a wire highlights its removable client endpoints. Dragging one away
disconnects that specific edge; returning to the port or pressing Esc cancels.
Protected entries cannot be detached.

Plain wheel input inside the canvas zooms around the pointer and is consumed
before it can scroll the surrounding page. Pixel, line and page deltas are
normalized. Background scans preserve the viewport. Window resizing fits the
graph, and restart feedback reserves its space so switches do not jump.

## Validation

- 184 native tests passed; two public-network integration tests are opt-in and
  were excluded from the regular run. Configuration tests use temporary homes.
- Strict Clippy passed for all targets with warnings denied.
- 73 frontend tests passed, including eight save-queue cases and freely moved
  graph bounds, stored-layout validation and pointer-preserving zoom.
- Thirteen graph UI scenarios passed, exercising real DOM/pointer interaction against
  synthetic IPC: instant desired state, navigation during writes, rollback,
  keyboard ports, dragging both node types, persisted positions, Escape and
  return-to-port cancellation, wheel anchoring, no page scrolling, no viewport
  reset during scans, six sequential 600 ms writes without blocking six clicks,
  stable restart feedback, guarded closing, and 18 clients/108 links.
  In the final isolated run, the six UI clicks took 171 ms while each native-write
  stand-in was delayed by 600 ms. All six saves completed after tab navigation.
- Seven application updater UI scenarios passed, including cached downloads
  restored across frontend sessions and stable refused-update layouts.
- Three privacy tests and five update-signature tests passed. Source privacy
  scanning reported no findings.

UI delay measurements use a controlled synthetic transport. They prove that
interaction does not wait for native work; they are not a benchmark of a user's
disk or Windows process discovery. Actual config writes remain asynchronous and
restart-required states still reflect the native result.

## Boundaries

No personal AI-client configuration or running production installation is used
as a test fixture. No installer is executed during validation. A process crash
or forced termination can lose queued edits that have not reached the native
layer. Pending changes are labeled as saving, never as confirmed active MCP use.
Node layout preferences contain only node IDs and coordinates.

The existing production updater identity and endpoint are retained. Release
signatures use Tauri Minisign rather than Windows Authenticode.

## Package verification

The final signed production build passed the executable privacy gate. Release
preparation independently checked all seven prepared assets for privacy findings
and verified the installer against the existing production updater public key.
Generated native capabilities include the main window's destroy permission,
required by Tauri's guarded close-request handler after the queue has drained.

- Installer: `xim3k-hub_0.6.2_x64-setup.exe`, 3,619,225 bytes.
- SHA-256: `12a2f1752ce6209e977ed44132c943d7e27aa436fc5313aed2ea1fcd159d0180`.
- The original production executable hash and all original production processes
  remained unchanged through validation. No installer was executed.

## Public release verification

Published: https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.6.2

All seven uploaded asset sizes and SHA-256 digests matched the prepared files
before publication. At 10:23 UTC on 2026-12-08, the stable updater endpoint
returned version 0.6.2. Its public installer matched the local package and
independently verified against the original production updater public key.

The release tag points to `8e96179`, the package-verification commit. This
appendix records postpublication checks; published assets were not replaced.
