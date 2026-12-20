# Selected GitHub publication milestones

> **Historical evidence.** See the [current guide](APP-UPDATES.md) for supported behavior.

This page records selected release milestones and compatibility pull requests;
it is not a complete changelog. See [all published releases](https://github.com/Ximeeek/xim3k-hub/releases)
for the authoritative release list. Release-specific validation reports retain
the checks and limits recorded at the time each version was prepared.

## v0.7.0 — vulnerability research sources

[Release v0.7.0](https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.7.0)
adds NVD, GitHub Advisories, and OSV.dev to the six existing sources. The three
MCPs use their committed launch/setup manifests, the hub's stable launcher,
retained settings/data, and automatic additions to enrolled clients. No existing
source is removed. The original updater signing identity is retained.

See [release validation](RELEASE-VALIDATION-v0.7.0.md) and
[the source admission record](VULNERABILITY-MCPS.md) for exact coverage and limits.

## v0.6.3 — previous Windows release

[Release v0.6.3](https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.6.3)
was published on 2026-12-08 from tag commit `08bc3cdbb51b93d24bf46767e7cac28fd31c09a1`.
It includes current-user installation support, improved AI-client setup and
workspace feedback, client runtime tracking and guards for changes during active
MCP work, plus a Windows build-path correction. The published installer is
`xim3k-hub_0.6.3_x64-setup.exe` (3,651,857 bytes; GitHub SHA-256
`c56574dcebe68aa1acb5aacffb8441c379454e28e653f7b1e576445755f7d067`).

These package details were read from the public GitHub release metadata. This
entry does not claim that the installer was executed or that a separate v0.6.3
validation report exists. See the [v0.6.2 report](RELEASE-VALIDATION-v0.6.2.md)
for the previous release's test evidence and limits.

## v0.5.4 — guided setup and automatic client enrollment

[Release v0.5.4](https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.5.4)
added source-declared setup profiles and allowed users to enroll an AI-client
destination before installing an MCP. Later installations could then be added
automatically. The release also included updated source artwork, a startup
recovery screen, and a GitHub link to the hub project. Its detailed validation
record is [RELEASE-VALIDATION-v0.5.4.md](RELEASE-VALIDATION-v0.5.4.md).

## v0.5.1 — live MCP activity and discoverable application updates

[Release v0.5.1](https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.5.1)
bundles request-level client activity, safe removal of idle cached MCP
sessions, and a visible application updater in Updates. Top-bar notices and
navigation badges keep a pending update accessible across pages; Settings and
Updates share one verified candidate. MCP update checks are named explicitly.

The original v0.5.0 signing identity is retained. Existing production copies are
left for the user's own automatic-update test, without manual installation or
process replacement. See [v0.5.1 validation](V0.5.1-VALIDATION.md) and
[live activity semantics](MCP-LIVE-ACTIVITY.md).

## v0.5.0 — safe disconnect and signed application updates

[Release v0.5.0](https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.5.0)
adds ownership-safe complete client disconnection, stable Automatic/Manual panes,
hidden scrollbar chrome with accessible scrolling, a native 1100 × 760 minimum,
ADP badges, native resting text rasterization, and signed app updates. Updates
download automatically and wait for an explicit idle restart. The production
installer is the one-time entry into the signed release channel for existing
v0.4.0 users.

The code is split into `0cd71b7` (native disconnect/guards), `7601890` (setup and
layout), and `d43b856` (signed updater/release tooling), followed by separate
verification/documentation commits. Runtime history was not rewritten. See
[v0.5.0 validation](V0.5.0-VALIDATION.md), [update publication](APP-UPDATES.md),
[disconnect guarantees](SAFE-CLIENT-DISCONNECT.md), and [layout details](UI-LAYOUT.md).

An isolated older baseline automatically fetched the real public signed release
and reached verified-ready status. Applying an update to an older installed
production version remains the next-repair test. Windows x64 only is validated;
update signatures do not imply Windows Authenticode signing.

## v0.4.0 — black/light appearance and automatic new-MCP connections

[Release v0.4.0](https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.4.0)
packages saved black/light appearance, Full/Reduced/System motion preferences,
visible section transitions and loading indicators, smoothly measured progress,
original source artwork, and automatic additive registration of new MCPs in
previously connected AI clients. Client restarts or new sessions may still be
required to reload settings.

Implementation is split into `431e07a` (palette and artwork), `4cbe791` (appearance
and motion), and `6f17a69` (automatic client additions), followed by release
integration and evidence. See [v0.4.0 validation](V0.4.0-VALIDATION.md),
[automatic client synchronization](AUTOMATIC-CLIENT-SYNC.md), and
[source artwork provenance](SOURCE-ARTWORK.md). The release preserves the existing
configuration backups, collision handling, guarded Undo and privacy gates.

## v0.3.0 — stable setup and parallel installations

[Release v0.3.0](https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.3.0) packages the matching custom title bar, the Hacking filter, coordinated parallel MCP installation, visible uninstall controls and stable automatic client setup. The code is split into three commits: `b0c5f6e` for installation/lifecycle, `14e7a98` for incremental connections and `47a981b` for the window/frontend controls. Documentation and final presentation verification are a separate follow-up.

The release assets include the Windows x64 installer, reviewed final screenshots, motion research, UX validation, privacy-filtered executable/UI reports, a build manifest and SHA-256 checksums. See [UX validation](UX-VALIDATION.md) for exact coverage, the automatic-update uninstall race that was fixed and remaining native-window/testing limits. No client research tools or personal client configuration files were exercised by the isolated test runners.

## v0.2.2 — privacy corrections

[Release v0.2.2](https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.2.2) removes machine-specific Rust source locations from the distributed executable, excludes local paths from shareable diagnostics, redacts account paths in client details and prevents installation output from reaching error/activity exports. The release build and CI now include privacy checks. See [PRIVACY-AUDIT.md](PRIVACY-AUDIT.md) for evidence, tests and limits.

The original v0.1.0, v0.2.0 and v0.2.1 installer assets were withdrawn because they embedded build-account paths. The v0.2.0 screenshot ZIP was also withdrawn. Affected historical reports were redacted, notices were added and checksums regenerated. Earlier version descriptions below are a historical record; they do not indicate that withdrawn assets remain downloadable. Source commits and tags were preserved, so historical Git source still contains the old documentation paths.

## v0.2.1 — recognizable client artwork

[Release v0.2.1](https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.2.1) replaces placeholder client symbols with 13 locally bundled product marks styled for the hub. Cline and Roo use their own marks in editor hosts, and VS Code is visually distinct from Copilot. Source URLs, attribution notices and the scope of validation are recorded in [CLIENT-LOGOS.md](CLIENT-LOGOS.md).

The release originally included the Windows x64 installer, SHA-256 checksums, a build manifest, new screenshots and WebView logo-loading evidence. The installer was later withdrawn.

## v0.2.0 — AI client connections

[Release v0.2.0](https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.2.0) adds detected local AI-client destinations, additive one-click MCP connection and guarded Undo. Native configuration handling and the interface are separate commits, followed by documentation and repeatable integration checks. No existing commits were rewritten.

Withdrawn installer: `xim3k-hub_0.2.0_x64-setup.exe` (2,968,729 bytes). SHA-256: `ce68687ebc055aa958bfbdfc6d677a16d0978b633c803540e23a37f940a37d24`.

The release originally included checksums, a build manifest, the feature validation report, executable/UI evidence and screenshots. The installer and screenshot ZIP were later withdrawn. See [AI client validation](AI-CLIENT-VALIDATION.md) for the exact coverage and its limits. The earlier MCP compatibility PRs below remain a separate publication and were not modified by this feature.

Published on 2026-12-07 to [Ximeeek/xim3k-hub](https://github.com/Ximeeek/xim3k-hub), a public repository. The initial implementation commit is `cfd2246395206924f61b7c585d57945368c7bbeb`. Commits were created from the actual local changes using the configured Git identity and current timestamps.

## Windows release

[Release v0.1.0](https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.1.0) originally provided the tested Windows x64 NSIS installer, SHA-256 checksums, build manifest, validation report and integration evidence. The withdrawn installer was the locally validated release binary; publication did not change runtime code.

Withdrawn installer: `xim3k-hub_0.1.0_x64-setup.exe` (2,834,372 bytes).

SHA-256: `d47deefba6f14e1fad2e6152c69e448036c97f918c4a2ec64aa76458cab014c0`.

The [Windows build workflow](https://github.com/Ximeeek/xim3k-hub/actions/workflows/build.yml) also runs frontend tests, Rust tests and installer packaging on GitHub Actions. Remote checks are separate from the completed local validation recorded in [VALIDATION.md](VALIDATION.md).

## MCP compatibility pull requests

Every PR adds four compatibility files: `xim3k-hub.json`, `HUB-COMPATIBILITY.md`, `scripts/check-hub-compatibility.mjs`, and `.github/workflows/hub-compatibility.yml`. The Reddit PR additionally formats two existing audit documents to satisfy its repository's format gate; no runtime behavior changes.

| Repository | Pull request | Compatibility commit |
| --- | --- | --- |
| Underc0de | [#4](https://github.com/Ximeeek/underc0de-mcp/pull/4) | `6dfd0b6e67e276f16f3b5181e9eb08d8a4012a64` |
| elhacker | [#4](https://github.com/Ximeeek/elhacker-mcp/pull/4) | `39795a2e932001a3b357ffb12db7053a45e9c1c8` |
| bugbounty.forum | [#1](https://github.com/Ximeeek/bugbounty-forum-mcp/pull/1) | `129588d3aad0e9d6fd1c19bb5515b65856d07387` |
| UnknownCheats | [#1](https://github.com/Ximeeek/unknowcheats-mcp/pull/1) | `91d332d34100e9e64fa54209699b0fd351e4574c` |
| Reddit | [#1](https://github.com/Ximeeek/reddit-hacking-mcp/pull/1) | `997093f1e02195a3d0a32e3e8b2d6b6db847aadf` |

At the last read-only GitHub check on 2026-12-08, these PRs remained open. The
five repositories' current `main` branches already contain their manifests and
compatibility guides; the hub reads a manifest when present and retains explicit
legacy recipes for older revisions that do not have one. The PR status and the
contents currently published on `main` are separate facts. Their Checks tabs
report the contract matrix and existing project checks.

The initial remote checks passed for Underc0de (9 jobs), elhacker (9), bugbounty.forum (8), and UnknownCheats (12). Reddit's four Hub contract jobs also passed, but its existing format gate reported the new validator and two audit documents. Formatting was corrected in follow-up commit `997093f1e02195a3d0a32e3e8b2d6b6db847aadf`; the scoped formatting check and a fresh local MCP discovery probe passed. GitHub runs the full matrix again for that commit.

Publication preserved the five, five and two earlier unpublished local commits in Underc0de, elhacker and bugbounty.forum respectively. Those commits were not included in the compatibility branches. Original local branches, user documents and runtime source were left in place; no history was rewritten or force-pushed.
