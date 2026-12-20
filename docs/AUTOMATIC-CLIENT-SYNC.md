# Automatic connection of newly installed MCPs

> **Historical implementation notes.** See the [current guide](AI-CLIENTS.md) for supported behavior.

## Behavior

A successful **Connect** operation enrolls that concrete AI-client configuration
destination for future new MCP installations. Connecting is also available
before any MCP has been installed. In that case the hub records consent locally,
validates the safe destination and any existing configuration, and leaves the
AI-client file unchanged. It does not insert an empty MCP map, create a missing
client file, create a launcher, create an Undo point, or request a restart merely
for enrollment. The UI shows **Auto-connect on** so enrollment is distinct
from having actual servers configured.

The first newly installed MCP is added through the normal safe merge. Later
installs keep using that destination without another Connect click. Client
reload/restart requirements are recorded when a real registration is added,
including the first addition after empty enrollment. Enabling auto-connect alone
cannot make an already running client discover a server that has not been
installed yet.

Existing successful, non-undone connection receipts remain valid enrollment for
legacy clients. Their schema is unchanged; no migration or startup config write
is required. Enrollment never applies globally to every installation of a client.

After a previously absent MCP has been downloaded, built, verified and activated, the backend offers **only that newly installed MCP** to enrolled clients. A previous one-MCP selection does not implicitly expand to unrelated tools that were already installed. Updates and no-op installation checks do not change client configurations.

The exact command response remains `Dashboard`. `client-sync` activity records report successful additions with the client's restart/session hint. `client-sync-error` records report destinations needing attention, tied to the installed MCP's `mcpId`. A failed client-config update does not undo or mislabel a successful MCP installation. Client applications can still require a restart or new session to reload their changed configuration.

## Safety and enrollment checks

Automatic setup requires explicit, unpaused enrollment for the exact same
discovered client ID and absolute configuration destination. It does not connect
a merely detected client or adopt launchers configured manually. A moved
destination, damaged receipt, unsupported client, read-only/malformed
configuration, or conflicting server name is kept unchanged and reported in
Activity.

### Enrollment before the first installation

`client-connections/<client-id>/enrollment.json` is a hub-local schema-1 record
with `clientId`, `configPath`, `configExisted`, `afterOperationId` and `createdAt`.
It contains no copied AI settings or credentials. `afterOperationId` binds the
initial consent to the connection-history position at enrollment; it does not
grant permission to bypass future ownership checks.

If the client file was absent at explicit enrollment, the first automatic
addition may safely create it. If it existed at enrollment and is subsequently
deleted, the hub refuses to recreate it automatically. An existing file can
receive unrelated edits before the first addition: the hub revalidates and
source-preserves its current contents, keeps conflicting names, and claims only
entries it actually adds. A repeated Connect with no installed MCPs and active
consent is a no-op; it does not rewrite either the client file or the consent.

Once a real addition has created a new latest connection operation, the initial
empty-library consent is consumed. Subsequent automatic additions use the
ordinary receipt anchors below. Removing or editing a launcher after that point
cannot fall back to the earlier consent as a way around the anchor checks.

### Existing successful connections

Enrollment is verified against the exact snapshot used for the subsequent optimistic config commit:

1. If the current configuration's SHA-256 matches the successful receipt's `afterHash`, the original enrollment is proven directly. This also supports an untouched legacy configuration whose older hub executable path differs from the current executable. Existing launcher commands are **not** migrated or replaced; only the new entry uses the current executable.
2. If the user has since edited unrelated settings, every launcher recorded in that receipt must still match the hub's allowlisted current launcher definition. This allows independent preference changes without silently treating a removed or edited launcher as permission to keep writing.
3. If both the configuration and hub executable location changed, enrollment may not be provable from the older receipt. Automatic additions pause and Activity directs the user to review/reconnect explicitly. The hub never rewrites old executable paths to conceal a conflict. If the older executable is removed, its pre-existing launcher entries require separate explicit repair.

The original source-preserving JSON/JSONC/JSON-with-comments/TOML merge, encrypted Windows backup, exact-byte no-op behavior, path/link/read-only checks, external-editor detection, Windows ACL preservation and recovery behavior remain in use. Automatic setup does not replace existing MCP names, unrelated preferences or third-party servers.

**Undo** restores the exact configuration from before the latest addition and marks its receipt undone. This pauses future automatic additions for that client, including after a process restart or a later MCP reinstall. A subsequent successful explicit connection that adds entries creates a fresh active receipt. No automatic background retry re-enrolls an undone receipt.

**Disconnect** pauses automatic additions even when enrollment has not yet added
a server. For an empty enrollment it changes only hub-local consent state and
does not write the client configuration. For a configured destination it uses
the normal ownership-checked removal of unchanged hub entries; edited entries
and unrelated settings stay in place. Undo after the first real addition also
pauses enrollment, so initial consent cannot silently reactivate it.

An explicit Connect with an empty installed library can re-enroll after
Disconnect or Undo, bound to the current history position. It does not erase
ownership history. A nonempty Connect that adds no entries remains an exact
no-op and does not enroll manually existing matching launchers.

Concurrent installs wait up to 15 seconds for the same short config-commit lock used by Connect and Undo. Each adds only its own MCP using a freshly checked snapshot. The config lock is released before activity is merged under the hub state lock; network download/build work never holds the config lock. A busy timeout is reported for manual retry rather than dropping the successful installation or repeatedly writing in the background.

## Verification

The original automatic-sync implementation was verified on 2026-12-07 with
`cargo test --manifest-path src-tauri/Cargo.toml --lib` (**87 tests**, including
nine new regression tests) and
`cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`.
That historical count predates empty-library enrollment; the current change's
validation must also cover the enrollment scenarios below. Tests use temporary
isolated paths and synthetic launcher/config values; no personal client
configurations are fixtures.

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

For empty-library enrollment, verify both absent and existing destination files,
first-file creation, unrelated edits before the first install, refusal to recreate
a deleted existing config, repeated no-op enrollment, first and later real
additions, pause after Undo/Disconnect, explicit re-enrollment, stale/foreign
enrollment records, and preservation of legacy receipt anchors after the first
addition. Include client reload status after the first actual registration;
local consent alone must not report a new restart requirement.
