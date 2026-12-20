# Claude and Antigravity client configuration research

> **Historical evidence.** See the [current guide](AI-CLIENTS.md) for supported behavior.

Research date: 2026-12-07. Public documentation and published package source were read over HTTPS. Installers and package code were inspected as text; none was executed. No real client configuration was changed for this research.

## Verified integration targets

| Client surface | User configuration | Format and insertion point | Scope and activation |
| --- | --- | --- | --- |
| Claude Code CLI | `~/.claude.json` normally; see override and legacy rules below | JSON object, `mcpServers.<unique-name>` | User scope, across projects; start a new conversation after changing configuration. |
| Claude Code VS Code / compatible editor extension | Same Claude Code configuration as CLI | Same JSON object; do not write an editor's own native MCP configuration for Claude Code | The extension's `/mcp` dialog and `claude mcp add` save to the same configuration. Changes apply to conversations started afterwards. |
| Claude Desktop Chat | Windows: `%APPDATA%\Claude\claude_desktop_config.json`; macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`; Linux: `~/.config/Claude/claude_desktop_config.json` | JSON object, `mcpServers.<unique-name>` | Completely quit and reopen Claude Desktop. |
| Claude Desktop Code tab | Loads Desktop MCP entries alongside `~/.claude.json` and project `.mcp.json` | Prefer showing both supported sources explicitly, without writing duplicate entries | The standalone CLI does **not** read `claude_desktop_config.json`. Desktop Chat and Code are not equivalent to CLI configuration. |
| Google Antigravity App | `~/.gemini/config/mcp_config.json` | JSON object, `mcpServers.<unique-name>` | Personal scope; App exposes MCP Servers in Customizations and server Restart actions. |
| Google Antigravity CLI (`agy`) | `~/.gemini/config/mcp_config.json` | Same JSON object | Shared personal configuration with App/IDE. `/mcp` reloads configuration and exposes restart/enable controls. |
| Google Antigravity IDE | `~/.gemini/config/mcp_config.json` | Same JSON object | MCP Servers → Manage MCP Servers → View raw config. |

`~` is the OS user home directory, not the hub's working directory. On Windows the official Claude documentation describes it as `%USERPROFILE%`.

## Local stdio entry shape

Both Claude's MCP configuration and Antigravity's documented custom MCP schema accept a direct executable plus argument array:

```json
{
  "mcpServers": {
    "xim3k-underc0de": {
      "command": "C:\\Users\\example\\AppData\\Local\\xim3k-hub\\xim3k-hub.exe",
      "args": ["--mcp", "underc0de"]
    }
  }
}
```

The executable location above is illustrative. Generate the actual installed executable's absolute path. Do not invoke a shell, add `npx`, or embed secrets in client config: the hub launcher already resolves the managed MCP and stored environment.

Claude Code also accepts explicit `"type": "stdio"`; Antigravity's local entry is selected by `command`. Do not use one generic remote-server schema across clients: Antigravity documents `serverUrl`/`url` for Streamable HTTP while Claude Code requires a matching transport `type` for URL entries. The hub currently exports local stdio only.

## Claude Code home overrides and legacy resolution

The current official directory documentation states that `CLAUDE_CONFIG_DIR` relocates the Claude configuration directory and applies to `.claude.json` too. The official VS Code extension documentation says its `CLAUDE_CONFIG_DIR` environment-variable setting must be absolute: relative values and `~` are not expanded by the extension.

For exact historical resolution, the official npm publication `@anthropic-ai/claude-code@2.1.80` was downloaded and its `package/cli.js` inspected without execution:

1. Its configuration-directory function resolves `CLAUDE_CONFIG_DIR`, otherwise `join(userHome, ".claude")`.
2. If `<configuration-directory>/.config.json` already exists, it uses this legacy file.
3. Otherwise, it resolves the main global JSON file under `CLAUDE_CONFIG_DIR || userHome` with the normal filename `.claude.json` (internal nonstandard OAuth build suffixes also exist).

Thus the standard override `CLAUDE_CONFIG_DIR=C:\ClaudeWork` targets `C:\ClaudeWork\.claude.json`, **not** `C:\.claude.json` and **not** a sibling of `C:\ClaudeWork`. With no override, an existing `~/.claude/.config.json` is a legacy candidate that must not be ignored.

Treat the package inspection as versioned evidence, not a promise that every future version retains this fallback. If both plausible stores exist or an editor-specific custom environment cannot be resolved reliably, show the ambiguity and avoid writing an arbitrary one. The user's shell aliases, remote hosts, and per-editor launch environment are not necessarily the environment inherited by the hub.

Do not edit `~/.claude/settings.json` as the normal MCP registration path, even though it is another shared settings file. MCP user entries belong under the root `mcpServers` in the resolved global JSON file. Preserve account state, project trust decisions, disabled-server lists, settings, and all other fields. Do not auto-approve project MCP servers or rewrite permissions.

## Claude Desktop Windows packaging

Official Claude Code Desktop documentation identifies the Windows package family `Claude_pzs8sxrjxfjjc` and the need to preserve `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc` as part of user data. Anthropic's third-party Desktop storage documentation explicitly describes MSIX virtualization into `LocalCache\Local` and legacy `LocalCache\Roaming` directories for **Claude-3p**. That page does not prove that the current standard consumer Chat MCP configuration always uses the corresponding `Claude` path.

Therefore:

- The well-documented default consumer MCP path is `%APPDATA%\Claude\claude_desktop_config.json`.
- A pre-existing `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude\claude_desktop_config.json` can be exposed as an existing packaged-install candidate, with its actual path visible. Its exact use is installation/version dependent; it must not be blindly created or declared active from the package-folder name alone.
- If multiple candidate configurations exist, expose separate named locations or refuse ambiguous automatic selection.
- Do not modify `Claude-3p`, `configLibrary`, managed settings, credentials, package state, or policy files as a fallback for normal consumer MCP registration. Enterprise policy can disable MCP independently of successful file editing.

## Antigravity current versus legacy paths

The **current** official documentation and Google Codelab both explicitly use `~/.gemini/config/mcp_config.json`. The customization-discovery document says personal customizations in `~/.gemini/config/` apply in both the App and CLI; the MCP document also specifies this global path for IDE.

`~/.gemini/antigravity/mcp_config.json` appears in older integrations, but it is **not** the global MCP path documented by the pages fetched on the research date. Support an existing legacy file as a clearly labelled older configuration if needed; do not silently migrate, duplicate, or delete it. If current and legacy files both exist, the available evidence does not establish which an arbitrary installed old client reads. Avoid silently choosing one.

`~/.gemini/antigravity-cli/settings.json` is the documented persistent CLI-preferences file, **not** the MCP server file. `~/.gemini/antigravity/mcp_oauth_tokens.json` is token storage, **not** a registration file. Never write either for MCP installation.

The researched official pages document JSON, not JSONC, for `mcp_config.json`. There is no corroborated environment variable for overriding the global Antigravity MCP home in these sources. Do not invent one or assume Gemini CLI's environment variables apply to Antigravity. A hub may preserve comments and trailing commas when reading an existing file, but should generate valid JSON and avoid promising that old Antigravity releases accept JSONC.

Workspace-specific MCP configuration is `<workspace>/.agents/mcp_config.json`. For a global one-click hub integration, use personal scope. Do not scan or modify arbitrary workspace trees, `.agents` manifests, plugin files, or permission files. Current docs state that when global/workspace MCP names collide, a server that is already running retains the name; choose hub-prefixed names and block unrelated collisions.

## Detection without launching clients

- A configuration file's existence is useful evidence of a configured location, **not proof that an app remains installed**. Display detection provenance and avoid implying a live connection.
- Claude Code's official installer supports the `claude` command. Detect a resolved command from `PATH` by filesystem inspection; do not execute it just to scan. The official setup documentation also describes the native macOS/Linux launcher `~/.local/bin/claude`. An installed `anthropic.claude-code` extension is evidence for the IDE surface, even without a global CLI command.
- Claude Desktop's standard config directory/file and the documented package-family folder are useful hints. Avoid requiring a running process or assuming a particular versioned installation subdirectory. An app-specific entry should retain a visible target config path.
- Antigravity's current CLI command is **`agy`**, not merely `antigravity`. The official Windows CLI installer and setup documentation specify `%LOCALAPPDATA%\agy\bin\agy.exe`; macOS/Linux use `~/.local/bin/agy`. The installer supports a custom `-d` directory, so filesystem `PATH` probing is necessary as well. No client should be executed during detection.
- An existing `~/.gemini/antigravity-cli/settings.json` is a CLI-specific hint; the shared `.gemini/config` folder alone does not distinguish App, CLI, or IDE. Present shared-config coverage honestly rather than claiming every product is separately installed.
- Remote SSH, containers, and WSL have separate filesystems/environments. A Windows hub registration is not proof that a remote Claude or Antigravity process can launch a Windows executable. Do not auto-edit remote configuration or imply that local detection covers it.

## Required write behavior

Use root-object validation and insert only new hub-owned server entries. Reject malformed configuration, duplicate keys, unexpected map types, and collisions with unrelated entries. Preserve all existing settings and unknown fields. Avoid serializing and rewriting entire JSON documents when a lossless insertion is possible. Keep original bytes, comments, line endings, and permissions where supported. Make a private backup before a write, check the original bytes immediately before activation, and use atomic replacement. A concurrent writer can still exist; never claim mathematically zero risk. Restore should remove only unchanged hub additions or refuse when doing so would overwrite newer user edits.

## Sources

All sources were fetched on 2026-12-07.

1. [Claude Code MCP](https://code.claude.com/docs/en/mcp.md): user scope at `~/.claude.json`, scope precedence, stdio config, disabled/managed settings.
2. [Claude Code directory reference](https://code.claude.com/docs/en/claude-directory.md): Windows home and `CLAUDE_CONFIG_DIR` relocation, including `.claude.json`.
3. [Claude Code environment variables](https://code.claude.com/docs/en/env-vars.md): override semantics and MCP config lock timeout.
4. [Claude Code VS Code extension](https://code.claude.com/docs/en/vs-code.md): shared MCP configuration, changes on new conversations, editor `CLAUDE_CONFIG_DIR` restrictions.
5. [Claude Code Desktop](https://code.claude.com/docs/en/desktop.md): Desktop Code loading Desktop MCP entries, standalone CLI distinction, Windows package-family identity.
6. [MCP connect-to-local-server guide](https://modelcontextprotocol.io/quickstart/user): consumer Desktop configuration paths, root schema, full restart.
7. [Anthropic Desktop third-party data storage](https://claude.com/docs/third-party/claude-desktop/data-storage): specifically scoped evidence of MSIX virtualization and separate enterprise data.
8. [Official npm package metadata, Claude Code 2.1.80](https://registry.npmjs.org/@anthropic-ai/claude-code/2.1.80), [published archive](https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-2.1.80.tgz): versioned exact config-path fallback inspected as inert text.
9. [Antigravity MCP](https://antigravity.google/docs/mcp): App/CLI/IDE surfaces, global/workspace locations, schema, CLI manager and restart actions.
10. [Antigravity customization discovery](https://antigravity.google/docs/customization-discovery): shared personal configuration and scope rules.
11. [Antigravity settings](https://antigravity.google/docs/settings): separate CLI preferences and MCP configuration, name collisions.
12. [Antigravity getting started](https://antigravity.google/docs/getting-started): actual App, IDE, and CLI products, documented CLI default installation locations.
13. [Antigravity official Windows CLI installer](https://antigravity.google/cli/install.ps1): `%LOCALAPPDATA%\agy\bin\agy.exe` and custom install directory; inspected only.
14. [Google Antigravity Codelab](https://codelabs.developers.google.com/getting-started-google-antigravity): confirms current `~/.gemini/config/mcp_config.json` and root `mcpServers`.
