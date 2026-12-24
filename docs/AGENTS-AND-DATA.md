# Agents and local data

Choose **New chat** to start without a project. Standalone chats share an application-managed working directory and appear in conversation history. Select a project explicitly to use its folder.

Open **Add provider** beside the conversation list to connect OpenAI, Claude, Antigravity or Grok through the installed CLI. Return from browser sign-in to name the connection. Grok uses the local CLI's shared login. Removing a connection preserves chat history and removes its hub-managed profile. Choose another provider before continuing those chats.

**Usage** shows processed tokens, costs, cache reads and model totals across this hub's chats. The seven-day trend uses UTC completion dates. Older runs without dates contribute to lifetime totals. Provider cards show plan windows and resets when the CLI reports them. Cost and cache savings estimates use known API prices and can differ from subscription billing.

On Windows, the hub uses current-user DPAPI to protect chat state, transcripts, stored attachments, composer drafts, usage history and API credentials. Existing local history migrates on launch. Older builds cannot read the encrypted files. CLI adapters receive temporary readable copies of attachments during a turn. External CLI histories, login stores and project files follow their own storage policies.

For an OpenAI-compatible text API, choose **OpenAI API** or **Custom endpoint**. Enter the API root including its version path, such as `https://example.com/v1`, and the bearer key. **Detect models** reads `GET /models`. You can edit the list or enter IDs manually. Save the account and select a model. Requests use `POST /chat/completions` and return the complete text response. Images, tools and streaming are unavailable for this connection type.

Only connect endpoints you trust with your credentials, prompts and conversation history. Windows encrypts the saved configuration for the current user. Remote endpoints require HTTPS. Local loopback servers can use HTTP.

## Working with chat replies

**Back to hub** keeps running chats active. Use the activity count to show or hide the list and select a chat to return to it. Web links in replies open in your default browser.

For images, choose a CLI provider and a model that supports image input. If an attachment is missing, attach it again before sending.

After a reply finishes, **Run** is available on PowerShell, PS1 and CMD code blocks. Review the interpreter, working directory and complete command in the Windows prompt. Only approve commands you understand and trust. They run with your Windows account and can read private data, use the network or change files.

Each run starts a new process. You can run one command at a time per chat. **Cancel** stops the process but cannot undo changes it already made. Output is limited to 256 KiB.

## Network access and recovery

A chat can send prompts, conversation history and supported attachments to
the selected service. Check the provider and project before sending. CLI
profiles and provider-side retention are separate from Hub storage.

Other network requests include GitHub release checks, MCP downloads, package
registries, CLI update feeds and exchange rates. Individual servers can contact
their own services when used. This list is illustrative.

Keep access to the Windows profile that encrypted your data. Before sharing
diagnostics, remove personal paths, chat content and secrets. For client file
changes, follow [backup and recovery](AI-CLIENTS.md#backup-and-recovery).
