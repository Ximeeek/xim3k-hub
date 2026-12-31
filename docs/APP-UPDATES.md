# Signed application updates

Find the [latest installer](https://github.com/Ximeeek/xim3k-hub/releases/latest)
and [release notes](https://github.com/Ximeeek/xim3k-hub/releases). Versions before
v0.5.0 need a manual install to enter the signed channel. MCP revisions and
provider CLI updates have separate checks.

## User behavior

Automatic application checks are enabled by default. A single scheduler checks
at startup and every 45 seconds while the window is active, including in Agents.
While idle, it checks every five minutes. Focus, resume, and reconnect can bring
forward the next check, with at least 45 seconds between automatic requests.
Checks pause while the device reports it is offline and back off after network
errors or rate limits. The hub conditionally requests the GitHub release manifest
using its ETag when available. It downloads the installer only after **Update**
is selected.

A banner appears across the hub when a newer release is found. **Dismiss** hides
the banner for that version on this device. Both **Settings** and **Updates**
show application-update status, a manual **Check for updates** action, and the
verified download when ready. **Check MCP updates** checks repository revisions.

The native Tauri updater must verify the downloaded package before **Restart
and update** becomes available. A finished download alone does not count
as verification.

Source commits on `main` do not themselves create an application update. For
example, if v0.5.0 is installed while v0.5.0 is the latest published release,
**You have the latest published version** is the correct result even when newer
source changes exist. A newer signed release and its public `latest.json` must
be published first.

Starting with v0.5.5, completed downloads persist in the hub's dedicated
`app-update-cache` directory. Opening the app restores a verified candidate
without network access, including when automatic checks are disabled. One
payload and its receipt are retained, rather than a new file for each check.
The native verifier checks the signature and signed version again on restore
and install, using the current application's key, target, and installation path.
The cache is removed when that version is installed or its data fails validation;
interrupted atomic writes are cleaned up on the next cache access. An interrupted
network download stays in memory and never becomes a ready or partial disk file.
The payload limit is 128 MiB and metadata limit is 256 KiB. No arbitrary operating
system temporary directories or other applications' installers are deleted.

Earlier versions kept downloaded bytes only in a native WebView resource. Exiting
lost those bytes and required another download. Download alone did not extract
or write a Tauri installer to disk; repeated downloads do not by themselves prove
that multiple installers accumulated. Installer extraction is a later operation.

Installation requires an explicit restart. It refuses active hub operations,
configuration writes, active Agents chats and sign-ins, unfinished MCP requests,
and unmonitored legacy processes.
Before installation, the updater freezes request/startup gates across all MCPs,
preflights all sessions, then asks demonstrably idle hub-owned relays to retire
their own child jobs. It waits up to four seconds for their revision leases.
Current and retained revisions are included, even after client configuration was
removed. AI clients themselves are never terminated to make progress. An active
call or unknown legacy process refuses the update before any idle retirement.
Idle frames arriving during a refused preflight can resume after the gate opens.

Disconnecting an AI client edits only verified hub-owned configuration entries;
it does not unload the client's existing processes or stop pending requests.
Configuration removals now record a pending reload for running client generations,
just as additions do. Restart/reload that client to unload its cached configuration.
This reload notice does not turn an idle connection into an active tool call.
The native installer restarts the hub after applying an update. Network,
signature, and installer-start errors remain retryable and retain the current
application. The updater never edits AI configuration documents or removes MCP
packages. Do not claim that an installation completed merely because its process
was launched; subsequent startup supplies the installed-version evidence.

The UI distinguishes preparation from installer launch and reserves status,
progress, feedback, action, and hint space in both update panels. Repeated
preflight refusals retain the verified candidate. A missing/corrupted candidate
instead exposes **Check for updates** again, without requiring a hub restart.

The fix runs after installing v0.5.5. An already running older hub retains its
old gate and memory-only download behavior. If that gate is blocked, close the
AI client holding the cached MCP process after finishing its work, or use the
latest published installer once. MCP packages do not need to be uninstalled.

## Trust and keys

The production endpoint is:

```text
https://github.com/Ximeeek/xim3k-hub/releases/latest/download/latest.json
```

Only stable releases with a higher SemVer are candidates. Transport is HTTPS;
`dangerousInsecureTransportProtocol` is not enabled. The public update key is
embedded in `src-tauri/tauri.conf.json`. The private counterpart is never bundled,
committed, placed in the release folder, or passed as a command-line argument.

The publisher helper stores it outside the repository, encrypted with Windows
DPAPI CurrentUser and protected by a current-user/SYSTEM directory ACL. It is
decrypted only into a publisher process environment for signing. GitHub Actions
has its own encrypted `TAURI_SIGNING_PRIVATE_KEY` repository secret, uploaded over
`gh` stdin. Build logs must not print the environment or signer-key output.
An unencrypted temporary file is used only during initial Tauri key generation,
then deleted; deletion is not a secure-erasure guarantee. Current-user DPAPI
does not protect against malicious code already running as that user.

**Keep the original signing identity.** The helper retains an existing identity
instead of rotating it. Losing access to it breaks the update chain for already
installed apps. Preserve the publisher's Windows account/profile or create a
separately encrypted offline recovery copy deliberately. A DPAPI blob alone is
not a portable backup for another account or machine. GitHub does not return a
repository secret's original value. Never resolve a missing key by silently
generating a different one.

Updater signatures authenticate update artifacts. They are **not Windows
Authenticode code signing**; Windows can still display an unknown-publisher
warning. No commercial signing certificate is included.

Use the **NSIS installer** for the production auto-update test. It registers the
stable installation directory that future NSIS updates use. A loose executable
is useful for diagnostics, but is not a portable-update distribution: starting it
from an arbitrary folder does not register that folder as the update destination.
The release folder therefore contains the installer, not a misleading portable
launcher. Keep connecting clients through the installed application so their
launcher paths remain stable across upgrades.

## Publish a Windows release

1. Run `node scripts/bump-version.mjs X.Y.Z` with the next stable version.
   Run the [development checks](../CONTRIBUTING.md#run-checks) and relevant
   packaged tests. Check that the distribution includes the [LibreChat](../public/LICENSE-LIBRECHAT.txt)
   and [T3 Code](../src-tauri/src/agent/LICENSE-T3CODE.txt) notices. Commit and push reviewed metadata and the matching
   `vX.Y.Z` tag. Never replace published assets or retarget a published tag.
2. In Actions run [Publish signed Windows update](../.github/workflows/release.yml)
   from the tagged revision with that existing tag as input. Confirm the
   revision before dispatch. The workflow rejects version mismatches and existing
   releases, runs checks, signs the build, uploads a draft and publishes it as latest.
3. Verify public `latest.json`, the installer URL, signature and checksums.
   Test discovery from the previous installed production build, install the
   update and confirm the version after relaunch. Record any untested steps.
4. Summarize user-facing changes and link the CI run in GitHub Releases.
   CI artifacts expire. Preserve a durable report for significant migrations,
   privacy incidents or hard-to-reproduce results. Include version, platform,
   scope, results and limitations. Routine patches need only release notes.

### Alternative local build

Use the same reviewed tag and checks. Skip workflow dispatch for this route.
With the original signing identity, run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/updater-key.ps1 -Mode build
node scripts/prepare-release.mjs
```

`CARGO_TARGET_DIR` may point to an isolated ignored build directory if the
ordinary executable is in use. `prepare-release.mjs` checks the production
artifact's signature, privacy, version, normalized filename, and hashes before
generating `latest.json`. Include any finished validation reports before
running it again to regenerate checksums.

Upload the prepared files to a new draft for that tag. Verify completeness
before publishing as latest, then perform steps 3 and 4 above.

The workflow is manually dispatched on purpose: a normal source commit must not
publish an unreviewed desktop installer. The release installer is current-user
NSIS with a custom progress page for passive updates. The Hub shows download,
verification and preparation while it is running. Once the Hub exits, the
installer owns the window and its native installation progress. The restart
message marks the handoff to Tauri's existing relaunch path. An exclusive
write check waits up to five seconds for the executable to be released and
aborts if another copy is active. The interactive setup wizard still handles
first installs. No secondary runtime or resident helper is installed.

 The public manifest currently includes
Windows x64 only; it does not claim macOS, Linux, ARM, or 32-bit support.

## Sources

- Tauri official updater guide: https://v2.tauri.app/plugin/updater/
- Tauri official process/relaunch guide: https://v2.tauri.app/plugin/process/
- Installed primary-source API implementation: `tauri-plugin-updater` 2.14.1
  (`commands.rs`, `updater.rs`) and `@tauri-apps/plugin-updater` 2.14.1.
- Independent release preflight follows the Minisign signature framing used by
  `minisign-verify` 0.3.0. Runtime verification remains Tauri's native verifier.

See the v0.5.0 validation report for checks actually executed and explicit limits.
