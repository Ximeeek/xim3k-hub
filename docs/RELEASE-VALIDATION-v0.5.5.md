# v0.5.5 — persistent app updates and idle MCP maintenance

## Fixed behavior

Closing the hub after a verified application download no longer discards it.
One signed package and an atomic receipt survive process exits, restore offline,
and are reverified before installation. Applied, invalid, and interrupted cache
entries are cleaned within the dedicated cache; unrelated files are retained.
Corruption after readiness exposes a fresh check instead of leaving an unusable
"verified and ready" state.

An open but idle MCP relay no longer blocks an application update. Previously
`app_update_leases()` required exclusive revision lifetime leases, even though
clients retain shared leases between calls. Disconnect removes configuration,
not those cached processes, which explains why disconnecting did not unblock
the old gate and uninstalling did.

The new preflight locks request/startup gates, checks current and retained
revisions, refuses unfinished work or unmonitored connections, and then retires
only monitored idle hub-owned relays. It preserves packages, saved settings,
and all client configurations. No AI client is terminated by app updating.
Disconnect now also tracks the running client's need to reload a removal.

Settings and Updates reserve their updater status/progress/feedback/actions space.
Preparation has a distinct state and repeated clicks coalesce. A refused gate
cannot briefly claim that an installer opened or move the action button.

## Validation

- Frontend: 53 Vitest tests passed.
- Native: 157 Rust tests passed; the separately opt-in public-network test is
  ignored in the default suite and was explicitly run successfully.
- Clippy with `--all-targets -- -D warnings` passed.
- Production frontend build passed.
- Privacy publication scan, 3 privacy tests, and 5 independent signature tests passed.
- Seven controlled frontend integration scenarios passed. Both update panels
  survived five refused preparation retries with less than one CSS pixel of
  measured change in panel, actions, button, or hint geometry. Triple pending
  clicks produced one preparation call. Reload restored readiness without a
  check or download; installation followed accepted preparation only.
- Three source/debug native runtime scenarios passed: disconnect of a running
  synthetic Codex generation flags reload, its next generation clears it, and
  unrelated Codex settings and another client's file remain intact.
- Fifteen real stdio/source-debug MCP scenarios passed, including call lifetime,
  disconnect during work, async tasks, backpressure, concurrent startup, idle
  retirement, crash cleanup, and private-content exclusion. A first run alongside
  native compilation timed out during initialization; the standalone repeat
  passed all scenarios and left no debug launcher processes running.
- The native downloader fetched the public v0.5.4 installer (3,538,665 bytes),
  verified its production signature, saved it in an isolated temporary cache,
  and reopened that cache three times with a network-disabled updater. Each
  reopen returned identical bytes and retained exactly one payload.
  SHA-256: `470d64c9fbf294d69abca5147d6f83205bb799b64ddd177d24dcf5b4fbc44e27`.
- Regression cases cover forged version metadata, changed key/target/platform,
  invalid signatures, malformed receipts, modified bytes even with a rewritten
  hash, oversized data, interrupted atomic writes, concurrent cache writers,
  obsolete versions, active/legacy/retained sessions, and maintenance races.

## Boundaries

Frontend integration uses controlled native IPC in headless Chromium; native
gate/cache tests use isolated directories and synthetic sessions. Public-package
validation uses actual GitHub bytes and the production verification key. Tests
never execute an installer, restart a real AI client, edit personal client
configuration, or replace/launch the user's production installation.

This version cannot change code already running inside v0.5.2. Its first upgrade
may require closing an idle AI client manually or running the signed installer
once. Uninstalling MCP packages is unnecessary. Verified-cache persistence applies
to downloads made by v0.5.5 and later, not bytes lost by an older process exit.

Signed updater artifacts are not Authenticode signatures. The existing updater
public key and endpoint remain unchanged. Public release verification is recorded
after publication; installer launch alone is never claimed as successful updating.
