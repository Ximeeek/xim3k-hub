# v0.3.0 UX, parallel installation and lifecycle validation

> **Historical evidence.** See the [current guide](APP-UPDATES.md) for supported behavior.

Date: **2026-12-07**. Platform: Windows x64, packaged Tauri 2 / WebView2 application. Baseline: `5013632`. Application changes are split into `b0c5f6e` (installation/lifecycle), `14e7a98` (automatic connections) and `47a981b` (window chrome, motion and installation controls). Documentation and the final presentation harness follow separately. No history was rewritten.

## Verdict

The requested flows passed the checks below. Different MCPs can install together; connecting additional installations preserves earlier entries and unrelated client settings; uninstall protects active sessions and retains research data and settings. Automatic setup no longer replaces the client list, forces Details open or inserts its result above the cards. The stock decorated window has been replaced with matching application chrome.

The audit found an additional real race: an automatic updater could reinstall an MCP after an intentional uninstall. Automatic work now validates the captured candidate after taking its package lock and again during activation. Tests cover removed tools, disabled updates, newer candidates, rollback holds and an already completed update.

This is evidence for the exercised Windows scenarios, not a 100% reliability claim or an exhaustive claim about every operating system, driver, client release or filesystem failure.

## Findings and corrections

| Finding | Correction and verification |
| --- | --- |
| A global busy guard and long-lived metadata lock rejected unrelated installs. | Per-MCP in-memory and cross-process guards; short serialized state commits; fresh-state merges; separate shared Node/pnpm provisioning locks. Unit tests and two simultaneous real GitHub/dependency installations passed. |
| Concurrent completions or settings changes could be overwritten by an old state snapshot. | Activation and refresh merge fresh disk state. The UI discards mutation-returned dashboard snapshots and reloads through its ordered dashboard reader. |
| Scheduled update candidates could outlive an uninstall. | Explicit and automatic install modes are distinct. Automatic eligibility is rechecked inside the operation guard and activation transaction. Deterministic stale-candidate tests passed. |
| Client cards jumped during connection/rescan. | Retain mounted cards, display order, expansion state and action focus. Keep feedback below the lists; reserve button/status dimensions; synchronously block double submissions. Native bounding-box, element-identity and keyboard-focus assertions passed. |
| Adding B after connecting A required verification of configuration safety. | JSON, JSONC and TOML regression tests preserve A, unrelated settings and external preference edits; repeated no-op connections preserve bytes and Undo receipts. A real installed A → connect → install B/C → reconnect sequence also passed. |
| A blanket reduced-motion rule finished the spinner after one almost-instant iteration. | Normal-motion indicators rotate continuously with an explicit origin/box; the installation cards use an HTML wrapper. Reduced motion deliberately uses a static indicator and persistent stage text. Both modes were inspected through computed styles and timed transform samples. |
| Progress and notification animation used avoidable layout changes; a toast covered the transfer tray. | Progress uses `scaleX`; toast entry uses opacity/transform and its final position is below window controls, above the tray. The overlay separation has a dedicated final-CSS assertion. Source download progress uses actual streamed bytes; later bar positions are stage checkpoints, not an ETA or an exact measurement of total build work. |
| Uninstall existed only deep in Details. | Add a labeled card action and confirmation describing retained data, client entries and active-session requirements. A real uninstall/reinstall round trip preserved an on-disk research marker and exact client config bytes. |
| Native decoration did not match the application. | A 40px application title bar with real minimize, maximize/restore and close controls, native drag region, focus state and narrowly scoped Tauri permissions. Maximize/restore, double-click maximize/restore and final close were exercised natively. |
| “Reversing” was too narrow for the collection. | The filter and native UnknownCheats research copy now use “Hacking.” |

## Reconnection and uninstall contract

Connections are additive. Existing same-name entries are checked, not overwritten. Nonconflicting missing entries can still be added, while conflicts produce an accurate partial/attention result. Undo restores the previous bytes only when subsequent external changes have not invalidated the receipt.

Uninstall removes downloaded package revisions, while preserving research data, encrypted saved configuration and client registrations. Keeping the stable launcher entry is intentional: reinstalling makes the same entry usable again. The confirmation explains this. While an MCP is absent, that retained registration cannot launch it. An active MCP session blocks removal before state or package files are changed.

## Verification completed

| Layer | Result |
| --- | --- |
| Rust unit/regression tests | **78 passed**, including concurrency, shared-state activation, cleanup exclusions, live-session uninstall refusal and stale automatic candidates. |
| Frontend unit tests | **20 passed**, including operation admission, stage/progress handling, client scan identity and config export behavior. |
| Privacy utility tests | **3 passed**. |
| Client integration CLI | **29 checks passed**, covering 20 isolated destination fixtures, additive registration, encrypted backup, no-op reconnect, exact Undo and malformed/conflicting files. |
| Packaged lifecycle | **6 checks passed**: rollback, durable encrypted settings, bad target refusal, active-session protection, preserved data and damaged-state handling. |
| Packaged privacy | **4 checks passed**. |
| Packaged client WebView | **8 checks passed**, including stable card position/height/DOM identity/focus, scoped installation, malformed config refusal and manual exports. |
| Real installation UX | **6 checks passed** against an isolated native instance. Installed bugbounty.forum, connected it, installed elhacker and Underc0de concurrently, reconnected, verified exact no-op preservation, then uninstalled/reinstalled bugbounty.forum and probed its launcher. No forum research tools were invoked. |
| Final presentation | **4 checks passed** after the last presentational refinement: overlay separation, normal/reduced busy CSS, clean screenshots from the real isolated installed state and successful native close. |
| Static/build gates | TypeScript/Vite, Rust formatting, Clippy with warnings denied, NSIS packaging, source privacy scan and final executable privacy gate passed. |

The real network and client tests completed before a final presentational-only adjustment to notification placement and busy-card markup. Those completed backend/network stages were not repeated unnecessarily. The final packaged application received the targeted presentation check. That check uses a clearly marked temporary DOM transfer tray to measure CSS separation; it does not pretend to perform another download. Its screenshots are taken after removing that tray, using the existing real isolated installations.

One earlier test attempt started before a replacement build finished. Windows held the old executable open, and the new-selector check correctly failed against that stale build. That attempt was discarded. Packaging then completed with the test processes stopped; subsequent tests ran against an immutable copied executable. This was a harness sequencing error, not a successful application test.

## Reproduce

```powershell
npm test
npm run test:privacy
npm run check:privacy
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
npm run desktop:build

# Only after packaging finishes. Do not replace an executable running on Windows.
npm run test:ux
node scripts/client-connections-smoke.mjs src-tauri/target/x86_64-pc-windows-msvc/release/xim3k-hub.exe
npm run test:clients-ui
npm run test:lifecycle
npm run test:privacy-desktop

# Optional targeted final presentation check; reuses the completed isolated UX fixture.
node scripts/presentation-smoke.mjs src-tauri/target/x86_64-pc-windows-msvc/release/xim3k-hub.exe
```

The native runners use dedicated test storage/client homes. Personal AI-client configurations were not used as disposable test fixtures. Reports and screenshots are privacy-filtered; private test roots and package caches remain ignored.

## Evidence and limits

Evidence lives under `artifacts/`: `ux-polish-smoke.json`, `presentation-smoke.json`, `client-connections-smoke.json`, `client-connections-webview.json`, `lifecycle-smoke.json` and `privacy-smoke.json`. The release includes reviewed final collection/setup screenshots, checksums and a build manifest. The earlier in-progress screenshot with the overlapping toast is retained locally as development evidence and excluded from the release screenshot archive.

The analysis of W3C/browser/Fluent guidance and four pinned GitHub skills is in [MOTION-RESEARCH.md](MOTION-RESEARCH.md). No external skill scripts or global skill installations were needed, and no animation dependency was added.

Remaining limits: no universal frame-rate claim, no full DPI/monitor/touch/pen matrix, no native Windows 11 maximize-hover Snap Layout flyout, and no native macOS/Linux certification. Programmatic maximize/restore, double-click and close are verified; the minimize control and touch/pen drag paths are implemented but were not separately automated. Runtime contention was covered by local locks/tests, but simultaneous cold downloads of every possible runtime/package-manager combination were not exhaustively forced. Interrupted power/filesystem failure and every future client configuration schema remain outside this result.
