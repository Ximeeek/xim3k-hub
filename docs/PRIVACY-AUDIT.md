# Privacy and secret-exposure audit

> **Historical evidence.** See the [current guide](AGENTS-AND-DATA.md) for supported behavior.

Date: 2026-12-07. Audited project: Ximeeek/xim3k-hub. Original HEAD: `369e3a03e8ae76b93c70444691aa73ac61be6195`. Corrected application version: **0.2.2**.

## Verdict

**Confirmed privacy disclosures were found and corrected in the current source and distribution. No live credential was detected by the scans performed.** The disclosures were the build account's local name and filesystem locations, not a demonstrated API-token compromise. The original release executable contained the account name even though it was not visible in the normal dashboard.

Historical Git commits and tags retain the old documentation locations. They have deliberately not been rewritten. Previously downloaded installers, copied screenshots, caches and external mirrors cannot be recalled. Consequently, this report does **not** claim that every historical copy of the account information has disappeared from the internet.

## Scope and evidence

- Inspected the original seven reachable commits and 106 unique reachable file blobs, the working source, package/build configuration, Git author/committer metadata and current release surfaces. The Git identity uses a public handle and GitHub noreply email rather than a personal mailbox.
- Downloaded every asset from the three existing releases, v0.1.0, v0.2.0 and v0.2.1. Inspected Markdown/JSON reports, checksum manifests and all eight published screenshots. Extracted the NSIS installers with 7-Zip instead of scanning only their compressed outer bytes.
- Ran checksum-verified **Gitleaks 8.30.1** against reachable Git history and release reports. Separately checked UTF-8, UTF-16LE and UTF-16BE strings for account paths, the local build account name, private keys and recognized credential formats. Scan output reports counts and locations without reproducing detected values.
- Reviewed the native configuration, child-process error, diagnostic, network-download and frontend presentation paths. Used synthetic credentials and isolated client homes for regression checks. Personal AI-client configuration files were not edited.
- Scanned the final release executable, extracted installer payload and production frontend. There were no frontend source maps in the production output. The distributed application does not bundle local `.env`, test-data, user-client configs, Git authentication files or the audit tools downloaded for this check.

## Findings and repairs

### PRIV-01 — build account paths embedded in release binaries

**Confirmed; fixed for v0.2.2.** Rust source locations from dependencies and the local project were compiled into release executables. `strip = true` did not remove these strings. Extracted v0.1.0 had **517** Windows user-path occurrences; v0.2.0 and v0.2.1 each had **539**. Those paths disclosed the local build account and installation layout even though the application derives its runtime storage dynamically.

Reproduction: extract the old NSIS installer with `7z x`, then scan the contained `xim3k-hub.exe` for ASCII/UTF-16 user-directory prefixes. The match is inside the payload, so scanning only the compressed setup file can miss it. Avoid printing the actual matched paths in a public issue.

Repair: `scripts/desktop-build.mjs` derives Rust `--remap-path-prefix` arguments for the project, home, Cargo, Rustup and temporary locations. Neither those local roots nor account names are hardcoded into the wrapper. `npm run desktop:build` preserves inherited Rust flags, packages the application, and then runs a privacy gate against the resulting executable. CI uses this command. The final v0.2.2 executable and all eight extracted installer entries passed the path/account/credential-pattern scan.

### PRIV-02 — local project location in public documentation

**Confirmed; fixed in the current tree.** README development instructions and `docs/VALIDATION.md` contained a developer-specific absolute project location. They now use a repository-relative instruction and a generic description. The old v0.1.0 validation attachment was also redacted with a visible correction note.

Historical Git objects still contain the previous text. Removing it from all reachable Git versions requires a separately coordinated history rewrite, tag changes and replacement of downstream clones. A normal corrective commit cannot erase it from prior commits.

### PRIV-03 — release evidence and screenshots disclosed account locations

**Confirmed; corrected on GitHub Releases.** The v0.1.0 `desktop-smoke-managed.json` and `lifecycle-smoke.json` reports included absolute local locations; v0.2.0 `client-connections-smoke.json` and `client-connections-webview.json` did too. Three images in the v0.2.0 screenshot ZIP displayed local configuration or launcher paths. The v0.2.1 screenshot set did not show the account name in the inspected images.

Repair: affected JSON/Markdown assets were replaced with redacted copies, retaining their historical timestamps and check outcomes and adding a publication correction note. The v0.2.0 screenshot ZIP was withdrawn. All three original installer assets were withdrawn because of PRIV-01. Each affected release now has a prominent notice and `PRIVACY-NOTICE.md`; checksum manifests were regenerated and verified by downloading the remaining assets again. Source commits and tags were preserved. Historical build manifests are provenance records for withdrawn binaries, not promises that those binaries remain available.

Prevention: shared smoke-report serialization removes local roots, recognized credential-bearing fields and raw error details. Screenshot capture masks configuration exports, client-location/evidence fields, runtime paths and inline errors. The actual test assertions still operate on unmodified values. Exported launch configurations are intentionally machine-specific and must not be published as diagnostic reports.

### PRIV-04 — copyable diagnostics and ordinary UI exposed local account paths

**Confirmed; fixed.** Diagnostics previously serialized the data directory and the runtime's executable path. Copying the diagnostic JSON could disclose an account name. Client details, detection evidence, runtime display and manual setup previews also showed ordinary user-home paths.

Repair: diagnostics now use an explicit allowlist containing versions, platform, architecture, counts and runtime readiness/ownership only; storage locations, saved settings, activity and executable paths are excluded. `pathsRedacted` is set to true. Standard Windows/macOS/Linux home-account components are hidden in local path displays. Manual setup hides account names by default and provides an explicit show/hide control.

**Compatibility detail:** configuration copy/export and native MCP registration still use the real absolute paths generated on the current user's computer. Masking these values in an actual client configuration would break process launch. The default preview is therefore a redacted display, while Copy/Export preserve the functional original; the interface explains this. A failed clipboard operation reveals full paths so manual selection remains functional. Arbitrary custom directory names outside conventional home paths can still be personally identifying; review exports before sharing.

### PRIV-05 — failed installation output could propagate secrets into activity

**Confirmed unsafe data path; no actual leaked credential found.** A failed child process previously appended up to 4,000 characters of stdout/stderr to an error. `Manager::install` persisted that error in state/activity and surfaced it to the UI. A dependency script could print an environment value or a private URL. This was an exposure mechanism, not evidence that a particular credential was printed or published.

Repair: failed-process errors keep an exit status and an actionable message but withhold child output. A read-time compatibility filter suppresses legacy installation-output messages in both errors and activity; the next ordinary state save removes that legacy text from state. The patch does not upload logs or delete unrelated saved data. Tests use stdout/stderr canaries and seeded legacy state to prove these strings are absent from public responses and the subsequent saved state.

## Secret and network observations

Gitleaks reported **zero credential findings** in the original source history and downloaded release reports. The final extracted binary's printable strings also produced no recognized credential finding. The dedicated privacy scanner found no private build-account locations in the final frontend, executable or installer payload.

Saved MCP environment settings use Windows account-scoped DPAPI in this supported Windows build. A synthetic token was absent from saved bytes and ordinary dashboard/diagnostic responses, while the explicit local settings command could still retrieve it for editing. Existing encrypted client-backup tests remain green. Secret form fields use password inputs; advanced environment values are also masked. Secrets are neither embedded into the hub-generated client launch entries nor included in the diagnostic allowlist.

Source review found no hosted analytics, account service or automatic diagnostic upload. Hub update/download destinations are GitHub and Node.js; dependency installation also invokes the package registries declared by the MCP projects. The five MCP subprocesses in the audited v0.2.2 build were separate projects and inherited an execution environment: this audit is not a proof about every network action of their dependencies, future upstream changes or a compromised local process.

## Verification

| Check | Result |
| --- | --- |
| Original Git history secret scan | 7 commits, no Gitleaks findings |
| Reachable historical blob/path review | 106 unique blobs; documentation disclosures identified |
| Frontend tests | 14 passed |
| Publication/privacy utility tests | 3 passed; includes both UTF-16 byte orders, report redaction and credential-format detection |
| Rust tests | 65 passed, including diagnostic allowlist, legacy-state suppression and failed stdout/stderr non-disclosure |
| Rust Clippy | Passed with warnings denied |
| Controlled lifecycle integration | 6 checks passed |
| Native client configuration integration | 29 checks passed across 20 supported fixture destinations |
| Packaged WebView integration | 8 checks passed, including redacted details, exact full-path reveal and path-free diagnostics |
| Packaged privacy regression | 4 checks passed using synthetic credentials and isolated state |
| TypeScript, production frontend and NSIS packaging | Passed |
| Final extracted installer and frontend path scan | No account-path/credential-pattern findings |
| Old release cleanup verification | All 3 releases downloaded again; no original installers; remaining checksums match |

The final build manifest contains the source commit and SHA-256 digests. Re-run the documented checks after changes; do not reuse earlier results to assert that a new artifact is clean.

## Remaining limits and operating rules

This is a focused privacy audit, not a mathematical guarantee that arbitrary secret formats are detectable. No scanner proves the absence of every credential, encoded payload, malicious dependency, memory disclosure or future regression. Compressed installer content must be extracted; screenshot pixels need visual review in addition to text scanning. The publication gate fails recognizable formats, not every imaginable personal identifier.

Only the supported Windows distribution was built and exercised. The existing non-Windows environment-storage branch remains outside this release's support/validation scope. GitHub Actions logs/artifacts, account-wide settings, other repositories, forks and third-party caches were not comprehensively scrubbed. Existing hosted Actions jobs use hosted runner identities; this report makes no universal claim about their historical logs.

Use `npm run desktop:build` rather than a direct Cargo/Tauri command when publishing. Run `npm run check:privacy`, `npm run test:privacy`, Rust/frontend checks and the executable privacy regression. Extract the final installer and scan every payload entry, inspect screenshots, and verify public asset checksums after upload. Keep `.test-data`, `artifacts`, `.env`, private-key material and local package credentials out of Git. Review explicit client exports locally; publish diagnostics instead.

The public GitHub project handle, repository URLs, dependency authors and logo-license notices are intentional public identifiers and were retained. No real secret was pasted into this report.
