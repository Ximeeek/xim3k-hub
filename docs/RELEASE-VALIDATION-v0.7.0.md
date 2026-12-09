# v0.7.0 — NVD, GitHub Advisories, and OSV.dev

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

Publication evidence and package hashes are recorded with the completed release.
Updater signatures authenticate artifacts; they do not provide Windows
Authenticode publisher signing. Source tool availability and every optional
browser/helper recovery route are outside the hub's installation checks.
Test runs use disposable data and client homes; no personal AI-client
configuration or installed production application is used as a fixture.
