# Delivery and validation

> **Historical evidence.** See the [current guide](APP-UPDATES.md) for supported behavior.

This file records the initial v0.1.0 delivery. For the v0.2.0 AI-client detection and one-click connection checks, see [AI-CLIENT-VALIDATION.md](AI-CLIENT-VALIDATION.md); both reports are historical evidence.

Date: 2026-12-07. Target: Windows x64, Tauri 2, MSVC, WebView2. Project: the repository root.

## Delivered behavior

At that initial v0.1.0 delivery, the application contained five public MCP repositories owned by Ximeeek. It installed immutable GitHub commits, provisioned Node if required, installed frozen npm or pinned pnpm dependencies, built each package, and checked MCP initialization and tool discovery before activation. Candidate servers were checked again from their final path after staging. Configurations used a stable `--mcp <id>` command.

Automatic checks run on application startup and every 30 minutes while the application remains open. Automatic activation is enabled by default and can be disabled in Settings. Rollback excludes the rejected commit from automatic reinstallation; a manual update can explicitly retry it. Unused old versions are pruned while preserving the active revision, the previous revision, and versions held by running MCP processes.

User data and source configuration survive code updates and uninstalling a server. Windows stores saved MCP environment settings using DPAPI for the current Windows account. Normal dashboard, diagnostics, activity and client configuration responses do not include saved secrets.

## Checks

| Check | Result | Evidence |
| --- | --- | --- |
| Frontend model/export tests | 8 passed | `npm test` |
| Rust boundary, storage, process and lifecycle tests | 22 passed | `cargo test --manifest-path src-tauri/Cargo.toml` |
| Rust lint | Passed with warnings denied | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` |
| Frontend production compilation | Passed | `npm run build` |
| Tauri release and NSIS packaging | Passed | `npm run desktop:build` |
| Real desktop/GitHub integration | 16 checks passed | `artifacts/desktop-smoke-managed.json` |
| Actual packaged Tauri WebView interaction | 7 checks passed | `artifacts/webview-smoke.json` |
| Controlled failure/lifecycle scenarios | 6 checks passed | `artifacts/lifecycle-smoke.json` |
| Five repository compatibility validators and SDK discovery probes | All passed | `node scripts/check-hub-compatibility.mjs --smoke` in each MCP repository |

The real-install lane removes Node from the child's PATH, exercises the official Node 24 bootstrap and checksum validation, downloads the five actual GitHub source revisions, installs dependencies, builds and connects through the stable executable launcher. It also verifies persisted preferences, rejection of unknown MCP IDs and loader environment settings, client configuration, and saved environment preservation on a no-change update.

| MCP | Tools discovered during source integration |
| --- | ---: |
| Underc0de | 20 |
| elhacker.net | 10 |
| bugbounty.forum | 12 |
| UnknownCheats | 23 |
| Reddit | 20 |

The WebView checks use the actual `http://tauri.localhost/` release application and its Tauri commands. They cover search, zero-match recovery, research filters, installed-source details, optional configuration, JSON and Codex TOML export, preferences, diagnostics, real activity and an up-to-date state. Screenshots are retained in `artifacts/desktop-catalog.png`, `desktop-configuration.png`, and `desktop-connect.png`.

The controlled lifecycle lane uses small synthetic MCP processes in an isolated test directory. It verifies a healthy rollback, blocked automatic reuse of a rejected revision in state, encrypted configuration, rejection of a corrupt rollback target while retaining the working revision, protection of a running MCP during uninstall, preservation of user data/configuration, and explicit errors for corrupted state. It does not claim to have published two successive GitHub releases or executed the research tools against forum targets.

## Issues found and corrected during implementation

- pnpm 12 uses a `bin/pnpm.mjs` wrapper and optional native binary rather than the earlier `.cjs` path. The first real Reddit install exposed this; the hub now verifies the exact installed pnpm package version and supports both layouts.
- A rollback was initially eligible for immediate automatic reinstallation. A persisted rejected-commit hold now prevents that.
- Child processes could keep build pipes open after their parent exited. Process jobs and bounded pipe draining now enforce cleanup and time limits.
- Persistent data paths needed normalization and Windows case handling to prevent accidentally resolving inside managed versions.
- Present manifests needed strict unknown-field rejection and explicit stdio validation.
- Verification in a staging path alone was insufficient for relocatable dependencies. Final-location discovery now precedes activation.
- Old dependency trees needed pruning without deleting versions still in use. Usage locks now govern cleanup.
- The system's GNU resource compiler failed on the requested project path containing a space. The project pins the installed MSVC toolchain and target locally; system defaults were not changed.
- The development URL now uses the same explicit `127.0.0.1` address as Vite.
- Test discovery is restricted to the hub's `src` tests, preventing downloaded MCP test suites in `.test-data` from being collected by Vitest.

One attempted native Windows automation helper reported a missing native pipe. The desktop checks instead attached Playwright directly to a deliberately launched local WebView2 debugging endpoint. Test-instance debugging is not enabled by the shipped application.

## Repository changes

Each of the five existing MCP projects receives these additive compatibility files:

- `xim3k-hub.json`
- `HUB-COMPATIBILITY.md`
- `scripts/check-hub-compatibility.mjs`
- `.github/workflows/hub-compatibility.yml`

No existing MCP runtime source, transport behavior or dependency lockfile was modified. The Reddit PR also formats two existing audit documents because the repository's format gate rejected them; their content is preserved. Its new validator was formatted using the same project configuration and passed the SDK discovery probe again. The seven unrelated untracked Reddit documents remain untouched. Compatibility changes have been committed on isolated branches based on each repository's GitHub `main` and published as five pull requests. Earlier local commits and working branches were preserved. See [the publication record](PUBLICATION.md) for the exact commits and PRs. Current GitHub revisions without a manifest work through the hub's explicit legacy recipes; merging the compatibility PRs enables the manifest contract and CI checks on `main`.

## Boundaries

This is the initial Windows desktop release. The workflows are published and GitHub Actions runs have started; the publication record links to the remote checks. The generated NSIS installer was built successfully; validation exercised the packaged release executable rather than installing over a user's existing application. No automatic hub-binary self-update service is configured.

The checks establish installability, discovery and the exercised lifecycle behavior. They do not establish a 99% reliability statistic or guarantee arbitrary future changes. Forum transport availability, browser/session admission, credentials, optional solver services and each tool's research results remain responsibilities of the individual MCPs. A breaking runtime, protocol or manifest change requires a coordinated hub update, as documented in `COMPATIBILITY.md` and the per-project maintenance guides.
