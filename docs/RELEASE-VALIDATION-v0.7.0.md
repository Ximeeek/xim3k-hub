# v0.7.0 — NVD, GitHub Advisories, and OSV.dev

> **Historical evidence.** See the [current guide](APP-UPDATES.md) for supported behavior.

This release adds three existing Ximeeek MCP repositories to the hub's curated
catalog. All six earlier sources remain available, giving nine total. The new
sources install immutable GitHub revisions with frozen dependencies and expose
their own guided setup profiles after installation. Stable client launchers,
encrypted local settings, automatic enrollment, updates and rollback continue
through the existing hub mechanisms.

New source manifests are mandatory. Explicit NVD, GitHub Advisories and OSV.dev
data-directory overrides must be absolute and outside immutable package revisions.
Public research needs no credentials; an NVD-issued API key is optional and masked.
The [admission record](VULNERABILITY-MCPS.md) includes exact tested source commits.

## Completed admission validation

- 81 frontend tests and 196 native tests passed; two optional network tests were
  excluded from the ordinary native suite.
- Clippy passed for all targets with warnings denied; Rust formatting passed.
- Three privacy tests, source privacy scanning, and the production frontend build passed.
- Twelve real GitHub install/lifecycle checks passed with isolated hub/client
  homes: concurrent installs, additive client configuration, compatible and
  unchanged updates, failed downloads, corrupt rollback rejection, successful
  rollback, reinstall, retained settings/data, and ownership-safe disconnection.
- Stable launcher discovery exposed 20 NVD tools, 16 GitHub Advisories tools,
  and 23 OSV.dev tools. The offline local-status tools succeeded.
- Built-frontend setup checks passed for all three source profiles, including
  optional key masking, required helper fields and saved-profile reopening.
- A separate packaged WebView check used real native IPC to confirm nine
  catalog entries, both themes, and the three new source detail panels.

## Release verification

The release uses the existing production updater identity and the existing
Windows x64 NSIS pipeline. Release preparation must independently verify the
installer signature, scan the executable and all prepared assets for private
paths/credentials, and generate `latest.json`, a build manifest and SHA-256 sums.
The complete asset set is uploaded as a draft before publication.

The final v0.7.0 production build and executable privacy gate passed. Independent
release preparation verified the installer against the unchanged production
public key and passed the installer privacy scan. Windows version resources
report both file and product version `0.7.0`.

| Package | Value |
| --- | --- |
| Installer | `xim3k-hub_0.7.0_x64-setup.exe` |
| Size | 3,630,475 bytes |
| SHA-256 | `ce6f30afa8042894da3dbe877a1b428ce4c602f8b0c7784bee3475135228a886` |

The release frontend repeated all three setup checks plus the complete
nine-source catalog check. Seven application updater UI cases and five signature
tests passed. An isolated v0.7.0 packaged WebView confirmed the version label,
all nine native catalog entries, no horizontal document overflow at 1100 by 760,
both themes, and all three new source-detail dialogs. Screenshots and redacted
machine-readable reports accompany the release.

Publication checks compare all uploaded asset sizes and digests against the
prepared files before marking the complete draft as the latest stable release.
Updater signatures authenticate artifacts; they do not provide Windows
Authenticode publisher signing. Source tool availability and every optional
browser/helper recovery route are outside the hub's installation checks.
Test runs use disposable data and client homes; no personal AI-client
configuration or installed production application is used as a fixture.

## Public release verification

Published on 2026-12-09 at 17:06 UTC:
https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.7.0

The immutable tag points to `aad03c9`. The release contains 11 assets. Every
uploaded size and GitHub digest matched the local prepared file, and all 11
downloaded draft files matched byte-for-byte before publication. After
publication, the stable `latest.json` endpoint returned version `0.7.0` and
the public installer matched the SHA-256 above and verified against the original
production public key.

The native Tauri live cache test independently downloaded the public v0.7.0
installer, verified it, persisted one payload, and reopened it three times with
network explicitly disabled. No installer was executed during these checks.
The source branch is available in [PR #1](https://github.com/Ximeeek/xim3k-hub/pull/1);
GitHub's required approval for merging into `main` remains separate from the
published tagged release. No branch protection was changed or bypassed.
