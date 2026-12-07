# Automatic connection of newly installed MCPs

## Behavior

A successful **Connect** operation enrolls that concrete AI-client configuration destination for future new MCP installations. The enrollment is the existing local successful connection receipt; no new receipt schema, migration, global client enrollment, or startup write is introduced. Existing v0.3.0 receipts are recognized.

After a previously absent MCP has been downloaded, built, verified and activated, the backend offers **only that newly installed MCP** to enrolled clients. A previous one-MCP selection does not implicitly expand to unrelated tools that were already installed. Updates and no-op installation checks do not change client configurations.

The exact command response remains `Dashboard`. `client-sync` activity records report successful additions with the client's restart/session hint. `client-sync-error` records report destinations needing attention, tied to the installed MCP's `mcpId`. A failed client-config update does not undo or mislabel a successful MCP installation. Client applications can still require a restart or new session to reload their changed configuration.

## Safety and enrollment checks

Automatic setup requires a non-undone receipt for the exact same discovered client ID and absolute configuration destination. It does not connect a merely detected client, a client configured manually without a hub receipt, or a destination whose configuration was deleted. A moved destination, damaged receipt, unsupported client, read-only/malformed configuration, or conflicting server name is kept unchanged and reported in Activity.

Enrollment is verified against the exact snapshot used for the subsequent optimistic config commit:

1. If the current configuration's SHA-256 matches the successful receipt's `afterHash`, the original enrollment is proven directly. This also supports an untouched legacy configuration whose older hub executable path differs from the current executable. Existing launcher commands are **not** migrated or replaced; only the new entry uses the current executable.
2. If the user has since edited unrelated settings, every launcher recorded in that receipt must still match the hub's allowlisted current launcher definition. This allows independent preference changes without silently treating a removed or edited launcher as permission to keep writing.
3. If both the configuration and hub executable location changed, enrollment may not be provable from the older receipt. Automatic additions pause and Activity directs the user to review/reconnect explicitly. The hub never rewrites old executable paths to conceal a conflict. If the older executable is removed, its pre-existing launcher entries require separate explicit repair.

The original source-preserving JSON/JSONC/JSON-with-comments/TOML merge, encrypted Windows backup, exact-byte no-op behavior, path/link/read-only checks, external-editor detection, Windows ACL preservation and recovery behavior remain in use. Automatic setup does not replace existing MCP names, unrelated preferences or third-party servers.

**Undo** restores the exact configuration from before the latest addition and marks its receipt undone. This pauses future automatic additions for that client, including after a process restart or a later MCP reinstall. A subsequent successful explicit connection that adds entries creates a fresh active receipt. No automatic background retry re-enrolls an undone receipt.

Concurrent installs wait up to 15 seconds for the same short config-commit lock used by Connect and Undo. Each adds only its own MCP using a freshly checked snapshot. The config lock is released before activity is merged under the hub state lock; network download/build work never holds the config lock. A busy timeout is reported for manual retry rather than dropping the successful installation or repeatedly writing in the background.

## Verification

On 2026-12-07, `cargo test --manifest-path src-tauri/Cargo.toml --lib` passed **87 tests**, including nine new regression tests. `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` passed. Tests use temporary isolated paths and synthetic launcher/config values; no personal client configurations are fixtures.

New regression coverage includes:

- Automatic additions to a prior selected connection, preserving unrelated external edits and an unselected already-installed MCP across JSON, JSONC, JSON with comments and TOML.
- Legacy receipt compatibility, repeated no-op exact-byte/receipt preservation, encrypted backup verification, Undo and subsequent opt-out.
- Refusal to enroll a never-connected peer or recreate a deleted configuration.
- Changed destinations, removed/edited launcher anchors, changed executable plus external config edits, malformed config and corrupt receipts.
- Exact-hash enrollment across a hub executable move while keeping older launcher entries unchanged.
- Existing new-server name conflicts remaining byte-for-byte unchanged.
- Two concurrent automatic additions both surviving without a lost config update.
- One failed/undetected client not preventing a healthy enrolled peer from updating.
- Activity failure/success reporting preserving installed package state, peer state and credential/path privacy in generic failure messages.

These tests establish the covered backend invariants. They are not a claim that every client version hot-reloads MCP settings or that an interrupted external editor/config-storage failure can always be repaired automatically. The main release validation supplies packaged-WebView and real installation evidence separately.
