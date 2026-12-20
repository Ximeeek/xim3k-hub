# AI client connection validation — 0.2.0

> **Historical evidence.** See the [current guide](APP-UPDATES.md) for supported behavior.

Date: 2026-12-07. Host/build: Windows x64, MSVC, Tauri 2/WebView2.

## Results

| Lane | Result | Evidence |
| --- | --- | --- |
| Rust tests, including parsing, registry, disk writes and recovery | 62 passed | `cargo test --manifest-path src-tauri/Cargo.toml` |
| Rust Clippy | Passed, warnings denied | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` |
| Frontend state, schema export and status tests | 12 passed | `npm test` |
| Production frontend, Rust release, NSIS installer | Passed | `npm run desktop:build` |
| Executable-driven configuration integration | 29 checks passed across 20 configuration destinations | `artifacts/client-connections-smoke.json` |
| Native one-click configuration UI | 7 checks passed, no page errors | `artifacts/client-connections-webview.json` |
| Existing native catalog/export/settings regressions | 7 checks passed, no page errors | `artifacts/webview-smoke.json` |
| Real personal-client discovery | 7 configuration destinations detected; read-only scan | Native AI clients screenshot |

At v0.2.0, the packaged-executable integration and new UI checks used the hub's original five installed MCP records and their stable launch commands. MCP source tools were not executed as part of these connection tests. No new anticheat or security research functionality was added.

All Connect/Undo writes in integration tests are confined to dedicated client homes under `.test-data`. Real personal-client files were inspected only by detection. The screenshot showing seven detected configurations comes from that real read-only scan; the connection and Undo screenshots come from isolated test configurations. The native UI lane attaches only to a deliberately launched packaged application at `http://tauri.localhost/` using a loopback debugging port and its own WebView2 profile. Debugging flags are not shipped in Tauri configuration.

## Preservation and recovery exercised

The tests cover strict JSON, JSONC, JSON with comments but no trailing commas, and Codex TOML. They verify BOM/CRLF/comment preservation, existing unrelated sections, duplicate keys at every depth, invalid encodings and depth limits, string/Unicode escaping, malformed/empty input, non-object server maps, normal and inline TOML tables, integer bounds, same-name collisions, mixed safe additions and conflicts, and byte-identical repeated no-op merges.

Filesystem tests verify original-byte backup and restore, account-encrypted Windows backup contents, unchanged receipts on an idempotent Connect, new-file creation and Undo to absence, malformed-input refusal before backup/write, external-edit Undo refusal, read-only and hard-link refusal, a competing in-place writer, a competing atomic replacement, an injected partial replacement failure, original NTFS alternate data streams, and preservation of restrictive DACL entries and inheritance protection.

The 20 executable-level destinations include Claude Code, Claude Desktop, an existing Store configuration, current and legacy Antigravity, Copilot, Cursor, three Windsurf channels, Cline CLI, two Cline IDE hosts, Roo Code, Devin, Codex, two VS Code editor-managed variants, Gemini and Zed. Every destination exercises additive connection, backup, idempotence and exact Undo. Additional checks cover a single selected MCP, colliding names, later external edits, malformed and duplicate-key configs, Gemini trailing commas, Continue YAML refusal and invalid client/source IDs.

The native UI checks exercise actual Tauri IPC for detection, all-five connection, Undo, later external edits, malformed-input blocking, single-source connection, manual export in three formats and a 1000 × 700 viewport without horizontal overflow.

## Issues corrected during implementation

- An initial JSON parser treated a zero-byte existing file as a new document. Missing files are now distinguished before parsing; existing empty JSON is refused.
- Generic JSONC was too permissive for Gemini's actual loader. Its adapter now supports comments while refusing trailing commas at every depth.
- Windows replacement needed an explicit OS backup. Partial-failure recovery now retains the original and prepared files, restores a missing destination when possible, and avoids deleting recovery files on an interrupted replacement.
- Temporary plaintext initially inherited its parent's ACL. Windows private temporary files now receive a protected DACL before any contents are written.
- Receipt and backup reads were bounded after allocation. They now use bounded reads and file/path validation before decoding.
- A racing atomic save could displace a newer external file between comparison and replacement. The OS-captured original is checked and restored when possible; external bytes are retained as recovery if a further competing edit prevents automatic restoration.
- Undo of a newly created file originally compared and then deleted its pathname. It now first moves the actual file to a unique recovery location, verifies the captured bytes, and removes only its own unchanged file.
- The UI test harness initially reused an active WebView2 profile, preventing a separate debugging port. It now uses a dedicated test profile. A selector was corrected to the native source name `Reddit Research`.
- Running two write-test lanes against one hub backup store correctly triggered operation locking. The final passing integration and UI lanes ran sequentially; their client fixture homes remain separate.

## Practical limits

These tests establish the hub's configuration behavior and preservation guarantees within exercised Windows paths and failure cases. They do not establish successful live startup inside every supported third-party client, every historical client release, arbitrary vendor policies or every portable/remote/profile layout. Configured entries can still need client refresh, trust approval, authentication or an administrator policy change. Remote/WSL/cloud clients need a runtime on their own host. Continue global YAML remains manual.

An absolute no-loss claim against every external process, broken filesystem driver or sudden power failure would be inaccurate. The implementation uses additive edits, verified encrypted backups, Windows ACL-preserving replacement, retained recovery files and guarded Undo; [AI-CLIENTS.md](AI-CLIENTS.md) describes remaining concurrent-writer and recovery boundaries.

## Screenshots and artifact

Screenshots are in `artifacts/screenshots-v0.2.0/`. The release installer is `xim3k-hub_0.2.0_x64-setup.exe`, 2,968,729 bytes.

SHA-256: `ce68687ebc055aa958bfbdfc6d677a16d0978b633c803540e23a37f940a37d24`.

The baseline v0.1.0 delivery evidence remains in [VALIDATION.md](VALIDATION.md). It is historical; the table above describes this feature release.
