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

## Composer controls

Use **+ → Attach from PC** or **+ → More upload options → Reference folder** for local path references. The composer also accepts Windows file drops in the marked chat area. The existing paste and upload flow is separate. Read the [access, interaction and budget guide](AGENT-BUDGETS.md) for what the provider receives and how to interrupt a task.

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

## 0.10.9 Windows x64 check

The locally packaged release executable ran under WebView2 with a disposable
Hub directory. The capture covered 357 frames in 14.99 seconds. The harness
opened Settings repeatedly, switched Privacy, Usage and Providers, opened the
section menu, changed Thinking twice when available, switched chats, returned
to the Hub and reopened Agents. Full remained enabled under emulated OS
reduction. System followed both OS preferences. Reduced stayed off for motion
even when the OS allowed it. Computed opacity in the first Privacy transition
was 0.685, 0.984 and 1 at the three samples.

Initial entry from the Hub took 562–1,425 ms across four runs. Warm entry took
44–96 ms. With a 200-message fixture, one input-to-next-frame sample was
8.8 ms idle and 9.0 ms during synthetic agent events for a background chat.
The first 1,200 frame intervals in the dark Full run had a 9.4 ms 95th
percentile and a 156 ms maximum. Seven long tasks occurred in that run, up
to 153 ms. These are capture-time observations on one machine. They do not
establish a performance improvement over 0.10.8.

Native Save as wrote a 13,264-byte public PDF. The reported TreadDock
installer returned 3,648,450 bytes of declared length using metadata only.
Synthetic assistant links covered an image, a ZIP, an absolute Windows HTML
path and a missing file. The original gallery link labels were not found in
the available chat history. The updater window was checked in a separate
NSIS fixture. A complete installed update and relaunch remains unverified.
