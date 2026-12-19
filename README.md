# xim3k hub

A Tauri 2 desktop home for Ximeeek's MCP research servers. Browse the **Hacking MCPs** collection, install servers locally, connect them to an MCP client and keep their source revisions up to date.

The Hacking MCPs library includes Underc0de, elhacker, bugbounty.forum, UnknownCheats, Reddit, Stack Overflow, National Vulnerability Database (NVD), GitHub Advisories, and OSV.dev. **Stack Overflow is in development and may not work as expected.** The hub installs MCPs from its curated GitHub catalog. The Roblox MCPs library detects and connects the server bundled with Roblox Studio. The Agent tab runs sessions with supported local AI providers. Skills are reserved for a later release.

NVD, GitHub Advisories, and OSV.dev join the catalog in v0.7.0; earlier installers do not include them. Their own GitHub manifests provide launch commands and guided setup. Public research requires no credentials; only NVD offers an optional NIST-issued API key. See [vulnerability source integration](docs/VULNERABILITY-MCPS.md).

## Download

Download the [latest Windows x64 release](https://github.com/Ximeeek/xim3k-hub/releases/latest) and select the setup executable. Install and open the desktop application, then choose the MCP servers to install. SHA-256 checksums accompany the release assets.

## Agents

Choose **New chat** to start without a project. Standalone chats share an application-managed working directory and appear in conversation history. Select a project explicitly to use its folder.

Open **Add provider** beside the conversation list to connect OpenAI, Claude, Antigravity or Grok through the installed CLI. Return from browser sign-in to name the connection. Grok uses the local CLI's shared login. Removing a connection preserves chat history and removes its hub-managed profile. Choose another provider before continuing those chats.

**Usage** shows processed tokens, costs, cache reads and model totals across this hub's chats. The seven-day trend uses UTC completion dates. Older runs without dates contribute to lifetime totals. Provider cards show plan windows and resets when the CLI reports them. Cost and cache savings estimates use known API prices and can differ from subscription billing.

On Windows, the hub uses current-user DPAPI to protect chat state, transcripts, stored attachments, composer drafts, usage history and API credentials. Existing local history migrates on launch. Older builds cannot read the encrypted files. CLI adapters receive temporary readable copies of attachments during a turn. External CLI histories, login stores and project files follow their own storage policies.

For an OpenAI-compatible text API, choose **OpenAI API** or **Custom endpoint**. Enter the API root including its version path, such as `https://example.com/v1`, and the bearer key. **Detect models** reads `GET /models`. You can edit the list or enter IDs manually. Save the account and select a model. Requests use `POST /chat/completions` and return the complete text response. Images, tools and streaming are unavailable for this connection type.

Only connect endpoints you trust with your credentials, prompts and conversation history. Windows encrypts the saved configuration for the current user. Remote endpoints require HTTPS. Local loopback servers can use HTTP.

## Development

Use Node.js 22 or newer, Rust stable and the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/). On Windows, these include the Visual Studio C++ build tools and WebView2.

```powershell
cd 'path\to\xim3k-hub'
npm ci
npm run desktop
```

For the frontend by itself:

```powershell
npm run dev
```

The browser preview supports browsing, search and source details. Installation requires the native desktop application; preview mode never simulates a successful installation.

## Build and verify

```powershell
npm test
npm run test:privacy
npm run check:privacy
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
npm run desktop:build
```

Tauri writes platform bundles to `src-tauri/target/x86_64-pc-windows-msvc/release/bundle`. Use `npm run desktop:build` for distribution: its wrapper remaps Rust build paths and rejects account names, private paths and recognized credential formats in the executable. A direct `cargo build` or `tauri build` bypasses this publication gate. Run the installed application before copying its client configuration, so the exported command points to its installed location. This first release pins the Windows MSVC target in `.cargo/config.toml` and `rust-toolchain.toml`; a future native macOS/Linux build should use that host's stable toolchain and target.

The real integration smoke runner uses a separate data directory and downloads the actual allowlisted GitHub source revisions:

```powershell
node scripts/desktop-smoke.mjs src-tauri/target/x86_64-pc-windows-msvc/release/xim3k-hub.exe --install
```

Its evidence is written to `artifacts/desktop-smoke.json`. It performs MCP discovery only; it does not execute forum research tools or change external accounts.

## Installing and connecting

1. Choose **Install** on a source card, or **Install all** for the current collection filter. Different MCPs install concurrently; each card and the transfer panel show its own stage. Shared runtime provisioning is coordinated without serializing the remaining downloads. The hub downloads the exact GitHub commit, installs frozen dependencies and builds the server.
2. The server must pass MCP initialization and tool discovery before it becomes active.
3. Open **AI clients**, then choose **Connect** beside a detected client. The hub adds missing installed servers, saves a backup, and leaves existing settings and colliding server names intact. You can connect before installing any MCP: this enables automatic additions without changing the client's configuration until a server is installed. A source card's Connect action limits the initial connection to that MCP.
4. If a source declares guided setup metadata, the hub opens its configuration panel after the first install. Choose the documented profile, enter only the requested local values, and save. Secrets are encrypted in the hub's local data store and are passed only to new MCP sessions. A source may offer a keyless mode as well as optional OAuth or service credentials; the hub never invents an OpenAI key or asks for a client password unless the source contract explicitly declares it.

Client configuration uses the hub's stable `--mcp <id>` launcher. Future MCP updates change the active revision without requiring a new path in every client. Restart a client connection when you want it to use a newly activated revision; an already running MCP process keeps its original revision.

**Undo last connection** restores the original bytes only while the file still exactly matches the hub's last write. If another application changes it, Undo stops and retains the backup. Windows backups use account-bound DPAPI encryption; temporary configuration files have a restrictive DACL from creation. Manual JSON, Codex TOML, and VS Code editor-managed JSON exports remain available.

A successful **Connect** enrolls that client destination for automatic additions when another MCP is installed. Earlier registrations and unrelated settings stay in place; edited or conflicting entries are retained for review. A client can require a restart or new session to load a newly added server. **Disconnect** stops automatic additions for that destination. Automatic setup keeps cards and keyboard focus in place during the write and rescan. An unchanged connection does not rewrite the configuration or discard the previous Undo receipt. See [automatic client synchronization](docs/AUTOMATIC-CLIENT-SYNC.md).

Use a card's **Uninstall** button to remove its downloaded versions. Research data, saved settings and existing AI client registrations are preserved; reinstalling restores the stable launcher connection. Close active MCP sessions first. Automatic updates recheck eligibility under the package lock, so a stale scheduled update cannot reinstall a tool you just removed.

Detection supports documented local configurations for Claude Code CLI/IDE, Claude Desktop, Codex CLI/IDE/app, Antigravity CLI/IDE/app, Cursor, GitHub Copilot, Windsurf, Gemini CLI, Cline, Roo Code, Zed and Devin Local. Existing legacy/Insiders/Store files appear separately when their destination can be established. Remote/WSL/cloud hosts, arbitrary custom profiles, and Continue's global YAML require manual setup. Client trust prompts and administrator restrictions still apply. See [client integration and recovery](docs/AI-CLIENTS.md) for exact paths and limits.

## Updates and compatibility

With automatic updates enabled, the running hub checks the catalog repositories' `main` branches and installs newer commits. Branch discovery uses public Git HTTPS refs without consuming the GitHub REST API quota; no Git installation or token is needed. A persistent five-minute cache shares checks across installs, refreshes, and restarts. REST remains a fallback with shared retry backoff. Builds take place in separate revision directories. A failed download, build, manifest check or MCP handshake leaves the active version intact. The previous working version remains available for rollback. User configuration and source data are stored separately from installed code.

Arbitrary future breaking changes cannot be guaranteed compatible. Every MCP project receives a `xim3k-hub.json` manifest, a `HUB-COMPATIBILITY.md` maintenance guide and a CI discovery check. See [the contract](docs/COMPATIBILITY.md) for supported changes and the coordination required for a new runtime or schema. Source changes only reach users after they are published on the tracked GitHub branch.

The hub application has a separate signed updater, available in **Updates** and **Settings**. A higher-version published release is verified before **Restart and update** is offered. A source commit alone is not an application update. See [signed application updates](docs/APP-UPDATES.md) for publishing, trust and platform limits.

## Project notes

Open **Personal workspace** in the sidebar for the connection graph. Only clients
explicitly connected through **AI clients** appear. Drag an installed MCP's output
port to a client, or select a node and use its connection switches. Changes appear
immediately and save in the background; pending links are dashed. You can edit
other connections or switch tabs while the queue saves. Select an MCP, then drag
a highlighted client input port away to disconnect; drop back or press Esc to
cancel. Drag either kind of node to arrange the graph, scroll over the canvas to
zoom around the pointer, and use Fit or Reset layout when needed. Node positions
are saved locally. Excluded MCPs stay excluded across hub restarts and future
installations. Saved lines describe configuration, not active tool calls. Edited
and manually created client entries remain protected. See
[the connection contract](docs/WORKSPACE-CONNECTIONS.md).

Settings includes **Report a bug**. Choose the hub or a catalog MCP and describe
the problem; the hub opens the corresponding GitHub issue draft for review and
submission. It includes only the text entered in the form.

### Maintainer and integration guides

- [Contributing to xim3k hub](CONTRIBUTING.md)
- [MCP compatibility contract](docs/COMPATIBILITY.md)
- [Adding and maintaining an MCP](docs/ADDING-MCPS.md), including the current Stack Overflow admission reference
- [NVD, GitHub Advisories, and OSV.dev integration](docs/VULNERABILITY-MCPS.md)
- [AI client connection and recovery](docs/AI-CLIENTS.md)
- [Client refresh and restart behavior](docs/CLIENT-RESTARTS.md)
- [Automatic MCP synchronization](docs/AUTOMATIC-CLIENT-SYNC.md)
- [Workspace graph and saved connections](docs/WORKSPACE-CONNECTIONS.md)
- [Live MCP activity and idle-session behavior](docs/MCP-LIVE-ACTIVITY.md)
- [Safe client disconnection](docs/SAFE-CLIENT-DISCONNECT.md)
- [Signed application updates](docs/APP-UPDATES.md)
- [Privacy audit and remaining limits](docs/PRIVACY-AUDIT.md)

### Research and release history

- [Client refresh research and verdict](docs/research/AI-CLIENT-MCP-HOT-REFRESH-2026-12-08.md)
- [Design and motion references](docs/DESIGN.md) · [motion research](docs/MOTION-RESEARCH.md)
- [Current and historical publication record](docs/PUBLICATION.md)
- [Latest release validation (v0.7.0)](docs/RELEASE-VALIDATION-v0.7.0.md) and [all GitHub releases](https://github.com/Ximeeek/xim3k-hub/releases)
- [Initial delivery validation](docs/VALIDATION.md) and [historical UX validation](docs/UX-VALIDATION.md)

The application has no hosted account service or analytics. Downloads go directly to GitHub, the Node.js distribution service and the dependency registries used by the catalog. The MCPs continue to use the source transports documented in their own repositories.
