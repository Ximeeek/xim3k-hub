# Additional AI client integration research

> **Historical evidence.** See the [current guide](AI-CLIENTS.md) for supported behavior.

Research date: 2026-12-07. This note records live official documentation and upstream source reads for the hub's client connection work. It does not claim that every client was installed or launched locally. No existing client configuration was modified during this research.

## Recommended integration targets

`~` means the selected local Windows user's home directory, normally `%USERPROFILE%`. Environment overrides must be resolved before constructing a path. A detected configuration file proves that a configuration exists; it does not prove that the corresponding application remains installed.

| Client/surface | Verified personal configuration | Server object | Recommendation |
| --- | --- | --- | --- |
| Cursor-compatible local editor / current Grok Build Agents Window | `~/.cursor/mcp.json` | `mcpServers` | Support the documented local file. Use an existing file, application/PATH evidence, or an explicit user selection. |
| GitHub Copilot CLI + current VS Code Copilot harness | `$COPILOT_HOME/mcp-config.json`, otherwise `~/.copilot/mcp-config.json` | `mcpServers` | Support as one shared native destination. A VS Code installation alone does not prove Copilot authorization or policy allows MCP. |
| VS Code editor-managed Local MCP, stable | `%APPDATA%/Code/User/mcp.json` in the default profile | `servers` | Label as editor-managed/legacy. Support existing files without migrating or removing entries. |
| VS Code editor-managed Local MCP, Insiders | `%APPDATA%/Code - Insiders/User/mcp.json` in the default profile | `servers` | Treat as a separate editor/profile target. |
| Windsurf stable | `~/.codeium/windsurf/mcp_config.json` | Standard `mcpServers` map for recognized existing configurations | Support the existing legacy channel configuration; do not confuse it with the new Devin Local destination. |
| Windsurf Next | `~/.codeium/windsurf-next/mcp_config.json` | As above | Detect separately if its configuration exists. |
| Windsurf Insiders | `~/.codeium/windsurf-insiders/mcp_config.json` | As above | Detect separately if its configuration exists. |
| Gemini CLI | `$GEMINI_CLI_HOME/.gemini/settings.json`, otherwise `~/.gemini/settings.json` | `mcpServers` | Support a lossless JSON-with-comments merge. Preserve unrelated authentication, model, security, and MCP allow/exclude settings. |
| Cline CLI | `$CLINE_MCP_SETTINGS_PATH` if set; otherwise `<cline-data-dir>/settings/cline_mcp_settings.json` | `mcpServers` | Verified standalone CLI target. Follow the override chain described below. |
| Cline VS Code extension | `<host globalStorageFsPath>/settings/cline_mcp_settings.json` | `mcpServers` | Support existing discovered files for the exact editor host. Do not assume the CLI shares this file. |
| Roo Code VS Code extension | `<effective extension storage>/settings/mcp_settings.json` | `mcpServers` | Support an existing discovered default file only when no conflicting custom-storage choice is known. Export/manual path for custom storage. |
| Zed on Windows | `%APPDATA%/Zed/settings.json` | `context_servers` | Support default configuration with a lossless JSONC edit. A custom data directory changes the config destination. |
| Continue IDE extension | `%USERPROFILE%/.continue/config.yaml` or configured `CONTINUE_GLOBAL_DIR` | YAML `mcpServers` list | Export-only unless a real YAML-preserving merge is implemented and tested. Do not rewrite YAML through a JSON adapter. |
| Continue workspace additions | `<workspace>/.continue/mcpServers/<file>.json` or YAML | Standard JSON `mcpServers` or a documented YAML block | A dedicated hub-owned file is possible after the user selects a workspace. This is not evidence of a global drop-in directory. |
| Devin CLI / Devin Local | `%APPDATA%/devin/mcp_config.json` on Windows | `mcpServers` | Verified current additional client. Existing older `config.json` is not the same destination; avoid creating a competing file for an unverified old version. |

## Copilot and VS Code: two different configuration systems

The current VS Code reference explicitly recommends native Copilot configuration for new connections:

```json
{
  "mcpServers": {
    "xim3k-example": {
      "type": "stdio",
      "command": "C:\\path\\xim3k-hub.exe",
      "args": ["--mcp", "example"],
      "tools": ["*"]
    }
  }
}
```

The native file is `$COPILOT_HOME/mcp-config.json` or `~/.copilot/mcp-config.json`. VS Code documents this as shared with compatible Copilot clients on the same host, including Copilot CLI. It does not imply shared authentication or cross-machine synchronization.

GitHub's CLI guide currently uses `"type": "local"` in its example. GitHub's current SDK type `MCPStdioServerConfig` accepts both `"local"` and `"stdio"`; `"stdio"` also matches VS Code's current portable example. The SDK documents omitted `tools` or `["*"]` as including all tools, and `[]` as including none. Specifying `["*"]` makes the hub's intended selection explicit without changing approval policy.

VS Code's editor-managed format is different:

```json
{
  "servers": {
    "xim3k-example": {
      "type": "stdio",
      "command": "C:\\path\\xim3k-hub.exe",
      "args": ["--mcp", "example"]
    }
  }
}
```

The current documentation calls this the deprecated Local harness format. Eligible entries can be forwarded to Copilot, but the native harness does not directly read profile `mcp.json` or `.vscode/mcp.json`. The hub must not silently convert `servers` into `mcpServers`, migrate source entries, or remove one destination because another exists.

VS Code upstream source derives `mcpResource` by appending `mcp.json` to each profile's location. Additional profiles live under `User/profiles/<id>` in standard installations. Detect an existing profile file as its own target; do not apply a write to every profile or guess which profile is active. Portable installations and `--user-data-dir` can move these locations. Remote/WSL/container harnesses use the remote host's files and runtime, so a local Windows executable must not be registered as though it were executable there.

Sources:

- [VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration.md)
- [VS Code add and use MCP servers](https://code.visualstudio.com/docs/agent-customization/mcp-servers.md)
- [GitHub Copilot CLI: add MCP servers](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers)
- [GitHub Copilot CLI command reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference), including `COPILOT_HOME` and deprecated `--config-dir`
- [GitHub Copilot SDK server types](https://github.com/github/copilot-sdk/blob/main/nodejs/src/types.ts)
- [VS Code profile path construction](https://github.com/microsoft/vscode/blob/main/src/vs/platform/userDataProfile/common/userDataProfile.ts)

## Cursor and Windsurf documentation redirects

The legacy Cursor documentation URLs fetched during this research redirect to `docs.grok.com/build/agents-window/mcp`. That page still explicitly documents global `~/.cursor/mcp.json`, project `.cursor/mcp.json`, and the standard `mcpServers` object with `command`, `args`, and `env`.

The same page distinguishes its Agents Window from its Terminal UI. The latter has a separate TOML-native format and can also read `.cursor/mcp.json` for compatibility. Hosted cloud agents do not read the local user's `~/.cursor/mcp.json`; a local install button must not claim to configure cloud workers. No separate Cursor early-access directory was verified, so one must not be invented.

The legacy Windsurf MCP page redirects to Devin Local documentation. Its former vendor's current configuration-import reference independently names the legacy Windsurf channel files:

- stable: `~/.codeium/windsurf/mcp_config.json`
- next: `~/.codeium/windsurf-next/mcp_config.json`
- insiders: `~/.codeium/windsurf-insiders/mcp_config.json`

This is source evidence for the paths, but a documentation redirect alone is not evidence that all installed Windsurf releases use the new Devin path. Keep legacy Windsurf and Devin connections separate. Existing recognized `mcpServers` files are safer targets than creating several speculative files.

Devin's current MCP configuration documentation explicitly states the Windows native user file is `%APPDATA%/devin/mcp_config.json`. It also states that pre-v3000.3 releases kept `mcpServers` inside the main `config.json`, and newer releases migrate it on startup. The hub should leave that client-owned migration alone.

Sources:

- [Cursor legacy URL, observed redirect](https://cursor.com/docs/context/mcp)
- [Current redirect destination and local Cursor-compatible path](https://docs.grok.com/build/agents-window/mcp)
- [Windsurf legacy MCP URL, observed redirect](https://docs.windsurf.com/windsurf/cascade/mcp)
- [Same-vendor configuration import reference](https://docs.devin.ai/cli/reference/configuration/read-config-from.md)
- [Devin MCP configuration, Windows destination and version transition](https://docs.devin.ai/cli/extensibility/mcp/configuration.md)
- [Devin Local customizations](https://docs.devin.ai/desktop/devin-local/customizations.md)

## Gemini CLI

Gemini's source implements `homedir()` as `GEMINI_CLI_HOME` when set, otherwise `os.homedir()`. `Storage.getGlobalGeminiDir()` then appends `.gemini`, and `getGlobalSettingsPath()` appends `settings.json`. Therefore `GEMINI_CLI_HOME` is a replacement home directory, not an already-resolved `.gemini` directory.

The top-level `mcpServers` map accepts standard stdio `command`, `args`, and `env`. Preserve the rest of the settings document. In particular `mcp.allowed`, `mcp.excluded`, tool filters, trust, and independently stored enablement can prevent a configured server from becoming usable. A successful file write must be reported as configured, not as an authenticated, policy-enabled, live server connection.

The CLI's settings loader parses `JSON.parse(stripJsonComments(content))`. Comments are supported; this source does not justify emitting trailing commas. A lossless insertion should preserve the existing line endings and comments, and malformed input must be refused without rewriting the file.

Sources:

- [Gemini CLI MCP guide](https://geminicli.com/docs/tools/mcp-server/)
- [Gemini home override implementation](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/paths.ts)
- [Gemini settings path construction](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/config/storage.ts)
- [Gemini settings loader](https://github.com/google-gemini/gemini-cli/blob/main/packages/cli/src/config/settings.ts)

## Cline and Roo Code

Cline now documents a real standalone CLI, in addition to its IDE extensions. The CLI file resolution is:

1. Nonempty `CLINE_MCP_SETTINGS_PATH`, if present.
2. Otherwise `<CLINE_DATA_DIR>/settings/cline_mcp_settings.json`, if `CLINE_DATA_DIR` is present.
3. Otherwise `<CLINE_DIR>/data/settings/cline_mcp_settings.json`, if `CLINE_DIR` is present.
4. Otherwise `~/.cline/data/settings/cline_mcp_settings.json`.

Its upstream source also supports explicit runtime setters, so environment detection is not proof of every running CLI instance's chosen path. The default-home resolver checks `HOME`, then `USERPROFILE`, then Windows home-drive variables before its fallback.

The IDE extension's source constructs `settings/cline_mcp_settings.json` under the host's `globalStorageFsPath`. Its manifest remains `saoudrizwan.claude-dev`. For a standard VS Code stable profile this commonly resolves to `%APPDATA%/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json`. Derive a target from an existing file for the exact host rather than creating extension directories solely because VS Code is installed. Cline watches its MCP settings file, but the UI should still describe this as configured and offer a refresh/reopen instruction if the extension does not reload.

Roo Code's manifest is `RooVeterinaryInc.roo-cline`; its source constructs `settings/mcp_settings.json` under effective extension storage. A standard stable host normally stores this under `%APPDATA%/Code/User/globalStorage/rooveterinaryinc.roo-cline/`. Roo's `customStoragePath` setting can override this base; project `.roo/mcp.json` can override matching global server names. Preserve all `alwaysAllow`, disabled tools, timeouts, and unrelated entries. Do not add auto-approval fields to hub entries.

Sources:

- [Cline MCP overview: CLI and IDE configuration](https://docs.cline.bot/mcp/mcp-overview)
- [Cline CLI path resolution and environment overrides](https://github.com/cline/cline/blob/main/sdk/packages/shared/src/storage/paths.ts)
- [Cline IDE storage and file name](https://github.com/cline/cline/blob/main/apps/vscode/src/core/storage/disk.ts)
- [Cline IDE manifest](https://github.com/cline/cline/blob/main/apps/vscode/package.json)
- [Cline file watcher](https://github.com/cline/cline/blob/main/apps/vscode/src/services/mcp/McpHub.ts)
- [Roo Code configuration guide](https://roocodeinc.github.io/Roo-Code/features/mcp/using-mcp-in-roo/)
- [Roo extension manifest](https://github.com/RooCodeInc/Roo-Code/blob/main/src/package.json)
- [Roo custom storage resolver](https://github.com/RooCodeInc/Roo-Code/blob/main/src/utils/storage.ts)
- [Roo settings filename](https://github.com/RooCodeInc/Roo-Code/blob/main/src/shared/globalFileNames.ts)
- [Roo MCP loading and configuration precedence](https://github.com/RooCodeInc/Roo-Code/blob/main/src/services/mcp/McpHub.ts)

## Zed and Continue

Zed's current documented stdio shape is `context_servers.<name> = { command, args, env }`, with no extra transport wrapper. Its upstream path implementation uses `%APPDATA%/Zed` for default Windows configuration and appends `settings.json`. A custom data directory instead uses its `config` child. The hub can support a known default file with a JSONC-preserving insertion, and leave custom launches to an explicitly selected destination/export. Existing agent profiles can restrict which tools are exposed; do not edit those settings.

Continue's official documentation places local user configuration in `~/.continue/config.yaml`; `CONTINUE_GLOBAL_DIR` can override the base in source. MCP entries in YAML are a list, not a name-keyed object. Its official MCP quick start also accepts JSON files under the workspace's `.continue/mcpServers/` folder. That supports a dedicated workspace drop-in after a workspace is deliberately chosen, but does not establish global scanning of `~/.continue/mcpServers/`. Export-only is appropriate for global YAML until a lossless YAML adapter exists.

Sources:

- [Zed MCP documentation and example](https://zed.dev/docs/ai/mcp)
- [Zed setting reference](https://zed.dev/docs/reference/all-settings)
- [Zed platform/default/custom path implementation](https://github.com/zed-industries/zed/blob/main/crates/paths/src/paths.rs)
- [Continue MCP setup and workspace JSON support](https://docs.continue.dev/customize/deep-dives/mcp)
- [Continue local user YAML configuration](https://docs.continue.dev/customize/deep-dives/configuration)
- [Continue global directory override](https://github.com/continuedev/continue/blob/main/core/util/paths.ts)

## Detection and write boundaries

Detection should inspect known paths, an already-present configuration, and executable/shim existence on PATH; it need not launch AI clients or run their commands. It should label evidence precisely: application found, configuration found, or explicit destination selected. Do not use a directory's existence as proof that the app is running or capable of MCP.

Before any write, parse the complete document with duplicate-key detection and validate the intended root/map shape. Preserve bytes outside the inserted region, including comments and line endings where supported. Back up original bytes before replacement. Re-read and compare immediately before atomic publication, and refuse conflicts rather than overwrite a client's concurrent save. Refuse a same-named server unless it already has the intended exact hub launcher configuration. Never delete another server, change model/provider settings, enable auto-approval, or move credentials.

Automatic configuration is local-host only. Remote SSH, WSL, containers, web-only clients, hosted cloud agents, arbitrary portable layouts, unidentified profiles, client policy, credentials, and custom storage are separate surfaces. They require an explicitly chosen correct destination/runtime or an export; a local Windows launcher must not be presented as automatically usable in all of them.

GitHub and vendor `main` URLs in this note are mutable. The observations above describe the responses fetched on the stated date, and the implementation should retain regression fixtures for the actual supported shapes.
