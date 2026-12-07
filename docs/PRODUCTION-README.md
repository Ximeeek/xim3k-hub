# xim3k hub v0.5.0 — production

Open **App/xim3k-hub.exe**. This is the installed Windows x64 production app.
The signed **xim3k-hub_0.5.0_x64-setup.exe** is retained for reinstallation.
The App directory is registered with the current-user NSIS installer, so later
updates use the same location. Do not move only its executable to a different
directory: AI client launcher paths and the registered update destination must
remain stable. No Node.js, npm, Rust, development server, or source checkout is
required to use this version; MCP runtimes are managed by the hub.

## Check the next repair

Automatic app updates are enabled by default, independently of automatic MCP
updates. After a newer signed version is published, the app checks eight seconds
after opening and every six hours. You can also open **Settings → Check app
updates**. It downloads and verifies the release, then offers **Restart and
update**. Close active MCP sessions in AI clients before applying it. A busy hub
operation/session pauses application replacement instead of being stopped by
the hub. The current version remains usable when a download/signature check fails.

v0.4.0 did not have this app updater. This v0.5.0 installer is the one-time entry
into the new signed release channel. A test baseline already proved automatic
discovery/download/verification against the public release; applying the next
repair to this installed production copy is the remaining end-to-end test.

## Client disconnection

**AI clients → Disconnect** removes unchanged MCP entries that this hub can prove
it added to that client. Confirming pauses future automatic additions for that
destination. Edited/unprovable entries and unrelated settings are retained, with
backup/recovery evidence kept locally. Undo last connection remains a distinct
latest-operation action. Reload the AI client/new session when it needs to unload
removed servers. Disconnect does not kill an existing MCP session.

## Included evidence

Read `V0.5.0-VALIDATION.md`, `APP-UPDATES.md`, `SAFE-CLIENT-DISCONNECT.md`, and
`UI-LAYOUT.md` for exact behavior, executed checks, and limits. JSON reports and
reviewed screenshots accompany them. `SHA256SUMS.txt` covers distributed release
files; the installer also has a Minisign updater signature. No signing private
key, token, personal client configuration or development fixture is included.
Update signatures are not Windows Authenticode certificates.

The app's own uninstaller is `App/uninstall.exe`. Uninstalling the application is
separate from disconnecting AI clients or removing individual MCP packages.

Source and releases: https://github.com/Ximeeek/xim3k-hub
