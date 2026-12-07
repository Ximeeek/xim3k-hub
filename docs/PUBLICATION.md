# GitHub publication

Published on 2026-12-07 to [Ximeeek/xim3k-hub](https://github.com/Ximeeek/xim3k-hub), a public repository. The initial implementation commit is `cfd2246395206924f61b7c585d57945368c7bbeb`. Commits were created from the actual local changes using the configured Git identity and current timestamps.

## Windows release

[Release v0.1.0](https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.1.0) provides the tested Windows x64 NSIS installer, SHA-256 checksums, build manifest, validation report and integration evidence. The installer is the locally validated release binary; publication did not change runtime code.

Installer: `xim3k-hub_0.1.0_x64-setup.exe` (2,834,372 bytes).

SHA-256: `d47deefba6f14e1fad2e6152c69e448036c97f918c4a2ec64aa76458cab014c0`.

The [Windows build workflow](https://github.com/Ximeeek/xim3k-hub/actions/workflows/build.yml) also runs frontend tests, Rust tests and installer packaging on GitHub Actions. Remote checks are separate from the completed local validation recorded in [VALIDATION.md](VALIDATION.md).

## MCP compatibility pull requests

Each PR contains exactly four additive files: `xim3k-hub.json`, `HUB-COMPATIBILITY.md`, `scripts/check-hub-compatibility.mjs`, and `.github/workflows/hub-compatibility.yml`.

| Repository | Pull request | Compatibility commit |
| --- | --- | --- |
| Underc0de | [#4](https://github.com/Ximeeek/underc0de-mcp/pull/4) | `6dfd0b6e67e276f16f3b5181e9eb08d8a4012a64` |
| elhacker | [#4](https://github.com/Ximeeek/elhacker-mcp/pull/4) | `39795a2e932001a3b357ffb12db7053a45e9c1c8` |
| bugbounty.forum | [#1](https://github.com/Ximeeek/bugbounty-forum-mcp/pull/1) | `129588d3aad0e9d6fd1c19bb5515b65856d07387` |
| UnknownCheats | [#1](https://github.com/Ximeeek/unknowcheats-mcp/pull/1) | `91d332d34100e9e64fa54209699b0fd351e4574c` |
| Reddit | [#1](https://github.com/Ximeeek/reddit-hacking-mcp/pull/1) | `30ffb8b0e8e2e64efe07696aaaf6a6f5cccf3e59` |

The PRs are open for review; they have not been merged. Their Checks tabs report the contract matrix and existing project checks. The hub already supports the current `main` revisions through its explicit legacy recipes, so installation does not depend on merging the metadata PRs.

Publication preserved the five, five and two earlier unpublished local commits in Underc0de, elhacker and bugbounty.forum respectively. Those commits were not included in the compatibility branches. Original local branches, user documents and runtime source were left in place; no history was rewritten or force-pushed.
