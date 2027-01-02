# xim3k hub for Windows x64

Install curated Model Context Protocol (MCP) servers, connect them to local AI clients, or chat with a provider in **Agents**.

[Download for Windows](https://github.com/Ximeeek/xim3k-hub/releases/latest) · [What's new](https://github.com/Ximeeek/xim3k-hub/releases) · [Report an issue](https://github.com/Ximeeek/xim3k-hub/issues)

Under **Assets**, run the file ending in `_x64-setup.exe`. Skip the source archives. A tag alone doesn't guarantee a published installer. The [Tauri updater signature](docs/APP-UPDATES.md#trust-and-keys) is separate from Windows Authenticode. Windows may show an unknown-publisher warning.

## Connect MCPs to an AI client

1. Choose **Install** on a server card. Complete guided setup if prompted.
2. Open **AI clients** and choose **Connect** beside a detected client. This adds installed servers and enrolls the client for future installs.
3. Follow the [refresh instructions](docs/CLIENT-RESTARTS.md) and check the client's tool list. Use **Personal workspace** to adjust individual connections.

Automatic configuration targets [supported local clients](docs/AI-CLIENTS.md). Remote and WSL environments need manual setup. Stack Overflow is experimental. Roblox Studio supplies its own server.

## Connect a provider in Agents

1. Open **Agents** and select **Add provider** beside the conversation list. This opens **Providers** and its **Connect Provider** panel.
2. Choose an installed provider CLI and follow its prompts. During browser sign-in you can return to settings to finish connecting. Quotas and in-app CLI updates vary by provider.
3. Choose **New chat** for a standalone conversation or select a project to work in its folder. Project skills are available separately from the upcoming standalone Skills library.

Use the shield to inspect permissions and the gauge beside it to set a task budget. **Agents → Usage & Budgets** shows managed turns, account reserves, token breakdowns and private receipt previews. [Read the guide and provider compatibility table](docs/AGENT-BUDGETS.md) before relying on a stop. A provider can report usage after a call has finished.

OpenAI-compatible custom endpoints support text only, without streaming, images or tools. Use HTTPS except on loopback.

## Updates and data

**Check for updates** checks the [desktop app](docs/APP-UPDATES.md). **Check MCP updates** checks server revisions. Provider CLI updates are separate.

Windows protects Hub-managed chat data and credentials for the current user. Sending a message shares context with the chosen provider or endpoint. External CLIs manage their own histories and logins. See [data and recovery](docs/AGENTS-AND-DATA.md).

## Documentation and credits

See the [guides](docs/README.md) or [contribute](CONTRIBUTING.md). Use Node.js 24 to match CI. The first LibreChat build needs Git on PATH and network access.

Agents draws on [LibreChat](public/LICENSE-LIBRECHAT.txt) and [T3 Code](src-tauri/src/agent/LICENSE-T3CODE.txt). Their notices cover the upstream work.

[Agents preferences, web previews and project files](docs/AGENTS-INTERACTIONS.md)
