# v0.5.4 release verification

> **Historical evidence.** See the [current guide](APP-UPDATES.md) for supported behavior.

Published release: https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.5.4

Tagged source commit: `304080ab95c9fa78de0b263768d791d001362757`.
Public downloads were verified on 2026-12-08 at 06:59:23 UTC.

## Executed checks

| Check | Result |
| --- | --- |
| Frontend unit tests | 49 passed |
| Rust unit tests | 145 passed |
| Rust Clippy, all targets, warnings denied | Passed |
| Frontend production build | Passed |
| Guided-setup frontend smoke test | Five scenarios passed with controlled IPC |
| Source privacy scan and privacy regression tests | Passed; no findings |
| Updater signature regression tests | Five passed |
| Signed Windows x64 production build | Passed; packaged executable and installer privacy checks passed |
| Reddit manifest validation and isolated MCP discovery | Passed; 20 tools discovered without tool execution |
| Public stable updater endpoint | HTTP 200; version `0.5.4` |
| Public installer signature | Verified against the original v0.5.2 update key |
| Published assets | All seven sizes and GitHub SHA-256 digests matched local prepared files |

The setup smoke test covers the first-install prompt, credential-free archive
save, empty-token validation before IPC, password input masking, application
credentials, clearing incompatible credentials, restoring a saved profile,
and opening the hub repository from the top bar. Native manager tests separately
check encryption, validation before writes, preservation of existing state on
failure, and loading revision records without the new optional setup field.

The Reddit integration metadata and compatibility guide were published in
`Ximeeek/reddit-hacking-mcp`, at commit
`d2c4de177a756e77a82e3fa062c837e36a7d4cd0`. Its setup profiles require Reddit
OAuth credentials only for live Reddit access. No OpenAI credential is required.

## Published artifact

- Endpoint: https://github.com/Ximeeek/xim3k-hub/releases/latest/download/latest.json
- Installer: `xim3k-hub_0.5.4_x64-setup.exe`
- Size: 3,538,665 bytes.
- SHA-256: `470d64c9fbf294d69abca5147d6f83205bb799b64ddd177d24dcf5b4fbc44e27`.
- Signature trust: the existing Tauri updater identity was retained.

The user's existing v0.5.2 executable was read only to compare its version and
hash; it was not replaced, restarted, or launched by these checks. The complete
installation/relaunch step remains a user test through **Updates → Check app
updates**. Public download and signature validation do not claim that the update
has already been installed. No real Reddit credential or authenticated Reddit
request was used for these tests.

## Obsolete build cleanup

Three ignored build directories were removed after checking their resolved paths
and confirming that no executable was running from them: `build-v0.4.0`,
`build-v0.5.0`, and `client-enrollment-native-target`, under `artifacts/`.
The removed files totaled 6,606,643,908 bytes (about 6.6 GB / 6.15 GiB).
Release directories, user data, source files and the current shared build target
were preserved.
