# AI client connections

Configuration-write validation: 2026-12-07. Supported packaged build: Windows x64.
The destination table describes the hub's implemented targets; point-in-time
vendor research and MCP refresh behavior are recorded separately below.

## Connection behavior

### Discover a destination

Open **AI clients** or an installed MCP's **Connect to your AI** action. The hub inspects known configuration locations, immediate extension directories, and executable candidates on PATH. Detection never executes a client. An existing configuration directory or file is evidence, not proof that its application is currently installed or running. **Details** shows the evidence; local account paths stay hidden by default and can be explicitly revealed for manual setup.

### Save a configuration

Choose **Connect** for one detected destination. The default scope includes all installed hub MCPs; the source-card action includes only its source. The backend resolves the destination from an allowlisted registry rather than accepting a renderer-supplied filesystem path. A client with a shared configuration has one destination and multiple surface badges. This avoids adding the same MCP repeatedly for its CLI, IDE and desktop variants.

The hub writes `xim3k-<source>` entries with the existing stable executable launcher. Successful configuration means the entries were saved, not that every client has started or trusted them. Follow the displayed restart/refresh hint. Existing allow/exclude lists, enterprise restrictions, project overrides, disabled entries and client trust policies remain authoritative.

### Check the running client

Follow the [client refresh policy](CLIENT-RESTARTS.md), then confirm the
server and tools appear in the intended session. A saved graph edge records
configuration only. If the tools remain absent, check trust and project scope.

### Manage subsequent installs

Connect can enroll an empty destination before the first install. New installs
join enrolled clients automatically unless excluded. A no-op keeps the previous
Undo receipt. **Undo last connection** requires an exact match to the last write.
If the file changed, keep the backup and review the differences.

**Disconnect hub MCPs** ends enrollment and removes only unchanged entries
with proof of ownership. Edited and unproven entries stay for manual review.
Reload running clients after removal. See the original [sync](AUTOMATIC-CLIENT-SYNC.md)
and [ownership](SAFE-CLIENT-DISCONNECT.md) specifications for edge cases.

## Supported destinations

Paths below are Windows user defaults; `~` means the current native Windows home.

| Client | Destination / schema | Coverage |
| --- | --- | --- |
| Claude Code | `~/.claude.json`, `mcpServers` | Local CLI + IDE; respects `CLAUDE_CONFIG_DIR` and an existing legacy `.config.json` |
| Claude Desktop | `%APPDATA%/Claude/claude_desktop_config.json`, `mcpServers` | Desktop; existing known Store virtualized configuration appears separately |
| Codex | `$CODEX_HOME/config.toml`, default `~/.codex/config.toml`, `mcp_servers` | Local CLI + IDE + native app on the same host |
| Antigravity | `~/.gemini/config/mcp_config.json`, `mcpServers` | Current App + CLI (`agy`) + IDE; existing older IDE `.gemini/antigravity/mcp_config.json` is separate |
| GitHub Copilot | `$COPILOT_HOME/mcp-config.json`, default `~/.copilot/mcp-config.json`, `mcpServers` | Current native CLI + local VS Code; writes `type: stdio` and `tools: ["*"]` |
| VS Code editor-managed | `%APPDATA%/Code/User/mcp.json`, `servers` | Existing Local-harness compatibility file; existing Insiders file is separate; no migration |
| Cursor | `~/.cursor/mcp.json`, `mcpServers` | Local editor-compatible global configuration |
| Windsurf | `~/.codeium/windsurf/mcp_config.json`, `mcpServers` | Stable; existing `windsurf-next` and `windsurf-insiders` files are separate |
| Gemini CLI | `$GEMINI_CLI_HOME/.gemini/settings.json`, default `~/.gemini/settings.json`, `mcpServers` | Comments accepted; trailing commas rejected, matching its loader |
| Cline CLI | `~/.cline/data/settings/cline_mcp_settings.json`, `mcpServers` | Respects `CLINE_MCP_SETTINGS_PATH`, `CLINE_DATA_DIR`, `CLINE_DIR` and home override precedence |
| Cline IDE | Existing editor `User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json` | Exact existing files in supported local VS Code/Insiders/Cursor/Windsurf storage |
| Roo Code | Existing editor `User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json` | Default existing local extension storage only |
| Zed | `%APPDATA%/Zed/settings.json`, `context_servers` | Local JSONC settings |
| Devin Local / CLI | `%APPDATA%/devin/mcp_config.json`, `mcpServers` | Current dedicated configuration; older client-owned migrations are not performed |
| Continue | Global `config.yaml` | Manual setup; the hub does not edit YAML |

The research notes record current official URLs, redirects, schema evidence, overrides and uncertain variants: [core clients](research-clients-core.md), [other clients](research-clients-more.md). Paths and product names can change in future releases; adapters must be updated and retested when vendors change them.

## Preservation and conflict rules

The merge engine parses the whole document before proposing a change. JSON/JSONC duplicate keys, malformed or empty JSON, unexpected root/server-map types, unsupported encodings and files above 4 MiB block writes. UTF-8 BOM, comments, line endings and all original source bytes are retained through range-based insertion. Codex TOML uses parsed source spans; unrelated tables are not serialized again. Gemini has its own comments-without-trailing-commas grammar.

Only absent names are added. A semantically identical server is unchanged. A different existing entry with the same name is a conflict and remains byte-for-byte intact, even if its name starts with `xim3k-`. Other non-conflicting missing entries may be connected in the same operation. The hub does not modify approval settings, run migration commands, restart clients or delete unrelated entries. A second identical Connect is a no-op and does not replace the previous Undo point.

Read-only files, symlinks, junctions and hard-linked configurations require manual setup. Relative home overrides are rejected instead of silently falling back to another file. A missing documented file can be created only when client evidence exists. Unproven legacy/Store destinations are exposed only when an exact existing file can be located.

## Backup and recovery

Before writing an existing config, the hub saves and verifies its original bytes in `<hub-data>/client-connections/<client-id>/<operation-id>.backup`. Windows encrypts these bytes with DPAPI for the signed-in Windows account. Receipts contain paths, hashes, timestamps and added names, never configuration values. Backups and receipts are retained; they are not uploaded. On other hosts backups use private file permissions, but this release is packaged and validated for Windows only.

Temporary plaintext config files are created with a protected Windows DACL allowing the owner, SYSTEM and Administrators. `ReplaceFileW` preserves the original destination's DACL and NTFS alternate streams. A unique same-directory OS recovery file protects the original against partial replacement failures. Normal successful operations remove that transient recovery file; an interrupted operation retains it. Such recovery files carry the original file's ACL and can contain plaintext, so do not upload them.

The hub serializes its own connection operations, checks original bytes immediately before replacement, and denies concurrent in-place writers on Windows during the final write. A client saving via its own atomic rename can still race that check. The hub examines the OS-captured original after replacement and restores displaced external edits when the destination still contains its own output; otherwise it retains the external file for recovery. No portable file API provides an absolute transaction across unrelated clients, editors, filesystem drivers and sudden power loss. Close a client's config editor before connecting if it is actively saving settings.

**Undo last connection** compares the current file's SHA-256 with the recorded post-write hash. It restores the verified original bytes only when that comparison succeeds. If the file did not exist before connection, Undo removes it only while it still consists entirely of the hub's own bytes. Any later edit blocks automatic Undo. Keep the original backup and use a deliberate manual merge if newer user edits must be preserved. Moving to a new config destination or Windows account also requires deliberate recovery; the hub never guesses a different destination or decrypts another account's data.

## Scope limits

This integration targets known native local user configurations. It cannot infer arbitrary executable flags, private account suffixes, portable editor data directories, every custom profile or remote SSH/WSL/cloud host. An executable found on PATH may be a shim; discovery labels it as a candidate and does not execute it for a version probe. Detection is bounded and cannot prove every installation on a machine. Remote and Linux-hosted clients need a launcher/runtime valid on that host, not a pasted Windows executable path. Continue's documented workspace YAML can be added manually in a selected workspace; the hub does not guess a workspace or rewrite global YAML.

This client-connection feature did not modify the original five MCP repository
runtimes. Those five-source references describe the initial v0.2.0 integration;
the current catalog and source-specific launch contracts are in
[COMPATIBILITY.md](COMPATIBILITY.md).

## Developer verification

Since v0.2.2, client details and the manual configuration preview hide ordinary user-home account names. **Copy configuration** and **Export** intentionally retain the real local executable/data paths so that launchers continue to work. **Show local paths** reveals the exact preview for manual selection; hide it before sharing a screenshot. Shareable diagnostics exclude absolute locations and saved settings. Do not publish a client configuration export: it is local connection information, not a support report. See [PRIVACY-AUDIT.md](PRIVACY-AUDIT.md).

`client_config.rs` tests pure source-preserving parsing and merging. `client_registry.rs` tests path/override precedence and isolated detection. `clients.rs` tests actual filesystem writes, encrypted backup, guarded Undo, conflicts, read-only/hard-link refusal, competing writers, partial replacement failure, restrictive DACLs and NTFS streams.

```powershell
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
node scripts/client-connections-smoke.mjs <hub.exe> <isolated-hub-data-with-installed-MCPs>
```

The smoke runner always sets `XIM3K_HUB_CLIENTS_ROOT` to a fresh fixture tree. In this mode discovery ignores the real HOME, PATH, install locations and every real client override. Tests use `Home`, `Roaming` and `Local` under that fixture; they do not mount MCPs into the developer's personal AI clients.
