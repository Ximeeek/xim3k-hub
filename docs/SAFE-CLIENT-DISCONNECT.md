# Safe complete client disconnection

> **Historical implementation notes.** See the [current guide](AI-CLIENTS.md) for supported behavior.

The AI clients screen's **Disconnect hub MCPs** action removes unchanged entries that xim3k hub can prove it added to that exact client destination. It covers successive explicit connections and automatic new-install additions. It does not restore an entire old configuration file, uninstall an MCP, delete the client configuration, or modify another client destination.

## Ownership and preservation

- An `xim3k-` prefix or a matching executable name alone never proves ownership. An exact no-op Connect does not acquire ownership of a preexisting identical entry.
- Each successful new connection retains its existing schema-1 receipt and encrypted original backup. New connections also save an encrypted exact post-commit `.after` witness. On Windows these files use user-bound DPAPI and private file creation permissions.
- Historical entries are checked against verified receipt hashes and encrypted snapshots. Legacy receipts can be reconstructed only when their exact historical output bytes reproduce the recorded SHA-256. Current and allowlisted known launcher values are bounded candidates, never unconditional deletion criteria.
- The entire current server object must equal its proven recorded value. User changes to arguments, environment variables, command, enabled flags or other object fields cause that entry to be retained. Unprovable entries are retained too, and reported for manual review.
- JSON, JSONC and JSON-with-comments deletions operate on parser source spans. The parser rejects duplicate keys and malformed syntax. Comments outside removed objects, unrelated fields, indentation, line endings and a UTF-8 BOM survive. TOML supports ordinary tables, inline maps, nested environment tables and dotted server keys using source spans, then verifies the whole proposed document.
- A server with the same name can therefore be retained deliberately. The result reports retained names rather than claiming that every possible reference was removed.

## Commit safety

All Connect, Undo, automatic additions and Disconnect writes serialize through `client-connections/operation.lock`. The renderer supplies a registered client ID, never a destination path. Existing path normalization, symlink/junction refusal, hard-link refusal, regular-file/size checks, private temporary files, encrypted backup verification, concurrent-editor detection and OS atomic replacement safeguards apply.

Before a changed configuration is committed, Disconnect saves and verifies another encrypted backup. The normal Windows `ReplaceFileW` path preserves the destination's DACL and alternate streams. The exact snapshot is rechecked immediately before replacement; a competing atomic replacement is preserved through the existing recovery mechanism.

A separate pause receipt disables future automatic additions before any disconnect edit. This remains effective when edited entries are retained or a later configuration write fails. A successful explicit connection that actually adds a new MCP can resume additions; a no-op call cannot silently adopt existing user entries.

Completed disconnections retire the associated historical operations, so a later manually re-added identical entry does not become owned again. Undo retires only its latest addition, leaving older valid connections available for a subsequent full Disconnect.

A pending disconnect receipt records the before/after hashes and retirement set. An interrupted commit can be recognized against either exact state. If another program subsequently changed the file and neither state matches, further deletion stops for manual review. Backups and recovery evidence remain available.

## Fail-closed limits

Missing configuration files are not recreated. Corrupt receipts, mismatched destinations, missing or corrupt encrypted backups, duplicate keys, unsafe filesystem destinations and unrecognized receipt files prevent deletion. Historical inspection is bounded to 512 connection receipts and 64 MiB of decrypted snapshots per client destination; oversized histories require review instead of an unbounded scan.

The action does not edit remote hosts, WSL homes, export-only YAML, or an unregistered destination. Clients may need a restart/new session to unload a removed MCP. It does not forcibly terminate an existing MCP process.

## Application update leases

`Manager::app_update_leases()` obtains nonwaiting exclusive leases for each catalog MCP operation, client configuration commits, workspace state commits, and every valid current/previous/retained revision session. It includes old revision lock files even when their package directory is absent. Any active installation or MCP session blocks application replacement; no process is killed to make an update proceed. The updater must retain the returned file handles until launching the installer or cancelling preparation.

## Verification

Source tests cover all four supported configuration formats, JSON separator positions/BOM/comments, TOML tables/inline/dotted entries, unrelated TOML datetimes and arrays of tables, incremental automatic additions, latest-only Undo followed by full Disconnect, preexisting identical names, edited managed entries, legacy receipts after launcher relocation, corrupt history/backup/destination rejection, absent configurations, competing connection locks, repeated Disconnect and manual re-additions, interrupted receipts, and updater refusal for live current/retained sessions and existing commits.

These tests use isolated temporary fixtures, not personal AI client configurations. Existing atomic-replacement tests also cover Windows restrictive DACLs, alternate streams, in-place writers, concurrent atomic saves and partial OS replacement failures.
