# Agents interactions on Windows

## Local preferences

The first empty chat offers an optional name. Skip stores an empty name.
Edit or reset it under **Settings → Privacy** in the Agent group. Windows
DPAPI protects the local preference. The local user ID and project ownership
remain unchanged.

**Web previews** defaults to off. Enabling it in Privacy or on a link card
contacts the destination on hover. Direct connections validate and pin public
addresses on every hop. Networks requiring an outbound proxy may need to use
Open in browser. Automatic requests accept a limited set of query parameters.
An explicit Save as request can use a signed public URL. Redirect credentials
are never written to the preview cache. A filename hint can appear before
the server confirms a file. Downloads have a 512 MiB limit, use a temporary
file beside the destination, and never replace an existing file.

Right-click a web link for actions or press Escape to dismiss. Right-click a
Projects or Chats heading or the section background for creation commands.
Left-clicking the heading toggles the section.

## Project files

Click a supported assistant Markdown file link to inspect the file or save a
copy. The conversation ID and stored reference identify the link. The Hub
checks the assistant transcript and the project's canonical directory on
each request. Reparse points, hard links and private Hub storage are blocked.
Pictures up to 12 MiB open in the viewer. Click to toggle original size.
HTML documents have a text preview with no script execution. An unavailable
provider sandbox file needs to be attached again by the provider. File links
outside the approved project cannot grant access to another directory.

## Verification

Run `node scripts/agents-motion-smoke.mjs <path-to-release-exe>` after
packaging has finished. The harness launches a disposable WebView2 profile,
creates synthetic conversations and records the application surface and
animation samples in `artifacts/agents-motion`. Open `playback.html` there to scrub the captured frames. The harness contacts GitHub to
verify release metadata. It never submits a message to a provider.

Run `cargo test --manifest-path src-tauri/Cargo.toml --lib links:: -- --include-ignored --nocapture`
to include live public metadata and PDF checks.
