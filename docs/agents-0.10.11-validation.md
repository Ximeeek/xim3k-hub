# Agents verification for v0.10.11

The public Windows installer for commit `b541a893bec73f20ab874eaf3738438ac9be29dc` was downloaded after publication. The detached updater signature verified with the configured public key. The URL, signature and version in latest.json and the size and SHA-256 in build-manifest.json matched the downloaded installer. The installer has no Windows Authenticode signature.

- Installer size is 13,507,078 bytes.
- SHA-256 is `cf0ef58e02d0a7107b459e9c3ef25c2c96e5c15500491d02b65b7ceb241ae824`.
- The executable extracted with 7-Zip reports 0.10.11. Its embedded config reports v0.10.11, release, the full commit above, win32 x64 and a build time of 2026-12-31T08:26:37.850Z.
- The About copy handler was checked with a disposable clipboard destination. It included Hub and the full commit. The installer was not run over the user's installation.

## WebView2 observations

The v0.10.9 baseline showed the welcome greeting and composer above Settings during tab changes. The replacement animates the keyed pane only. The dialog stayed above the composer in the reviewed frames. The test samples three hit locations inside the panel and checks focus and snapshot layers at start, middle and end across seven tabs. Rapid tab changes and dismissal were exercised separately.

The source of the v0.10.10 composer error was the shared protocol field taking priority over the per-account endpoint. The signed v0.10.11 build passed the following tests at standard scale and emulated 1.5 device pixel ratio. Each run used a disposable Hub directory and WebView2 profile. Both runs had zero page or console errors.

- Full, System with and without OS reduction, and Reduced settings were exercised across dark and light themes. Six diagnostics checks passed per run.
- A synthetic 100% weekly reading blocked Enter while 67% of the five-hour bucket remained. The picker kept exhausted rows visible with an explanation. The draft survived. A fresh synthetic reading restored selection and the test switched accounts and sent once. Four quota bridge requests were counted through this point in each run. These are not counts of native network calls.
- The chat endpoint was intercepted inside the disposable test only. The recording shows the submitted bubble and a three-part synthetic reply. A 200-message history, background event replay and an expandable tool with fixture output were exercised. No paid inference was used.
- Both the message and Session opened the same pasted text. Script markup stayed literal, Escape restored focus and the close button dismissed the preview. The unsupported inclusion switch was removed.
- Example Domain and a GitHub repository returned metadata. The existing GitHub release EXE retained file actions. Page screenshots remain unavailable because the app has no isolated browser network boundary that enforces public-only destinations for every redirect, frame and subresource, including DNS changes.

## Measurements

These are single-machine samples with different test coverage. They do not establish a performance trend. Working set sums include shared pages across seven processes. CPU is expressed as a percentage of one core over a short idle sample.

| Observation | 0.10.9 | 0.10.11 |
| --- | ---: | ---: |
| First Agents entry in full mode, ms | 1624 | 1059 |
| Warm return range, ms | 45–75 | 48–88 |
| Input to next frame, ms | 9.0 / 7.9 | 1.9 / 12.2 |
| Frame gap p95 / max, ms | 3.4 / 99.9 | 3.2 / 87.6 |
| Long task count / max ms | 8 / 98 | 10 / 107 |
| Idle working set, MiB | 572 | 568 |
| Idle CPU, % | 2.46 | 0.35 |

## Reproduction and limits

Run `node scripts/agents-motion-smoke.mjs <path-to-extracted-exe>` with the release tag and commit in XIM_RELEASE_TAG and XIM_RELEASE_COMMIT. Set XIM_HIGH_DPI=1 for the emulated high-DPI run. XIM_LINK_PAGES=1 additionally contacts Example Domain and GitHub. Results stay under artifacts/agents-motion and artifacts/agents-motion-high. The public page checks ran separately in the same disposable setup.

Live provider exhaustion, reset and paid requests were not tested. Only known applicable account and exact model scopes enforce admission. Ambiguous family, surface and Antigravity buckets remain informational. The full matrix of provider brands, removed connections, all tool types, queue races, OS sleep/resume, accessible keyboard navigation and every exit animation has not been validated. Some historical fixture headers still show Unknown account where the original turn lacks identity metadata. The baseline did not count quota requests.
