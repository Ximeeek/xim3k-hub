# Client restart readiness

Saving an MCP entry does not prove that a running AI client has loaded it.
The hub now tracks configuration and runtime readiness separately.

After an additive Connect changes configuration, the native backend records
the process generations observed immediately before and after the write.
Automatic additions for previously connected clients use the same path. A
matching old process keeps the card at **Restart required**, including after
navigation or reopening the hub. A successful scan clears that state only
when the recorded old generations have ended. PID reuse is checked using
process creation time and a hash of the executable image path.

The first Connect while a client is running opens a restart dialog. **Not now**
keeps the saved configuration and the pending badge. Clicking **Restart
required** opens the dialog again. Visible pending cards refresh quietly every
five seconds and when the hub regains focus; the user can also select **Scan
again**. Configured still means configuration presence, not an observed tool
call or a successful protocol handshake.

## Supported restart behavior

Windows process discovery uses native process/window APIs. A fixed, bounded
local query classifies supported Node/Bun CLI entrypoints; command lines are
never returned to the renderer, saved in restart receipts, or logged. Known
host names are displayed, not executable paths or arbitrary window titles.

Automatic restart is deliberately limited to one verified standalone native
Codex or Claude desktop host in a recognized product installation directory.
The confirmation asks the user to save work and finish prompts. The backend
checks tracked MCP activity under the activity gates during preflight,
releases those gates so unrelated clients can continue using their tools,
revalidates process identities and requests normal window closure. It never
force-kills a client. If an application refuses to exit, keeps its tray process
alive, or cannot be verified, the operation remains pending with manual
instructions. Reopening uses the previously verified executable, with no
renderer-supplied command, path, PID or argument list.

CLI sessions, editor integrations, T3 Code hosts, multiple application hosts
and unsupported installations require a manual host/session restart. Killing
only an editor-owned Codex sidecar could interrupt the host's provider session;
the hub does not do that. Other simultaneous clients remain untouched.

Restart receipts contain process IDs, creation timestamps, image-path hashes
and schema flags. They do not contain prompts, tool payloads, window titles,
command lines, paths, account names or environment values. An inspection
failure cannot clear a pending generation. A later successful observation
establishes a conservative baseline when the earlier generation was unknown.

## Validation boundary

Process classification and generation transitions are covered by Rust tests.
The source/debug WebView smoke runner uses real Tauri IPC and isolated native
configuration files, with synthetic process snapshots. It checks the running
client prompt, refusal, deferral persistence, generation change, manual T3
behavior, stopped-client setup, nested-dialog Escape/focus and the custom
motion menu. In isolation the restart command refuses to close real processes.

No test closes or restarts the user's AI apps. Consequently successful live
closure/relaunch, each vendor's unsaved-work/tray behavior, external MCPs,
untracked non-MCP work and all possible client distributions are not claimed
as verified. Non-Windows runtime restart support remains manual.
Another client or user action can start new work after the idle preflight;
there is no vendor-independent protocol to freeze all AI work. The explicit
restart confirmation therefore asks the user to finish their prompts first.

## Interface controls

The motion preference uses an app-styled combobox/listbox with animated open,
close, hover/keyboard highlight and selected-label transitions. Browser top-layer
placement prevents clipping by surrounding panels. Arrow keys, Home/End,
typeahead, Enter/Space, Escape, Tab and outside dismissal are supported. Reduced
motion disables movement. The saved preference survives reloads.

The former macOS Command glyph in the Windows search field was a keyboard
shortcut, not a counter. Windows now displays **Ctrl K**. macOS retains **⌘ K**.
The shortcut has an explanatory tooltip and can be clicked to focus search.
