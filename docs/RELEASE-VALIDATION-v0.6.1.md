# v0.6.1 — reliable MCP update discovery

> **Historical evidence.** See the [current guide](APP-UPDATES.md) for supported behavior.

## Problem and change

MCP source discovery previously requested GitHub's REST commits endpoint for
every catalog repository on each scan and again during installation. These
anonymous requests share GitHub's IP quota with other applications. Once that
quota was exhausted, every source displayed the same rate-limit error. Old
versions also reported a successful check after failed requests and retained a
hardcoded denominator of five after the catalog grew to six repositories.

The primary lookup now reads the public Git HTTPS ref advertisement and selects
the exact `refs/heads/main` SHA. It consumes no REST quota and requires neither a
Git executable nor a user token. Git packet lengths, framing, content type,
branch identity, duplicate matches, zero/invalid SHAs, and response size are
validated before a revision is accepted. Downloads still use immutable SHAs;
existing manifest, frozen dependency, build, handshake and activation gates apply.

Each source has a bounded persistent metadata cache and an operating-system
lock. Successful metadata is reused for five minutes across refreshes, installs,
concurrent jobs and process restarts. A failed lookup retries after a one-minute
cooldown; it never converts a stale revision into fresh data. Damaged or invalid
cache files are ignored. Each metadata request has a 20-second timeout and a
2 MiB response limit; cached metadata is limited to 16 KiB per file.

If Git ref discovery is unavailable, REST remains a fallback. Its shared lock
and persistent cooldown stop each catalog entry from retrying an exhausted API
quota. Numeric Retry-After and X-RateLimit-Reset headers are bounded between one
minute and one day. A successful final API request can also establish cooldown.
The primary Git transport remains available during API cooldown. Authorization
denials are distinguished from responses with actual rate-limit evidence.

Update-source failures are stored separately from installation failures. The
exact legacy API-limit error is migrated, and recovery clears it without
requiring reinstallation. A source failure during installation uses the same
recovery path. A successful metadata check does not hide a real package/build
failure. Failed/partial scans retain prior source revisions, save an accurate
catalog count, and return an error instead of showing a false success toast.

## Validation

- 184 native tests passed with `--test-threads=4`; two explicit live checks are
  opt-in and excluded from that count.
- The live Git discovery check separately resolved all six allowlisted source
  repositories without making any REST request, then reopened their caches with
  the request callback disabled.
- The isolated source debug CLI smoke resolved all six repositories, removed a
  legacy source-limit error, preserved an unrelated package error, and reused
  identical metadata across three new processes without extra cache files.
- Ten deterministic repository tests cover packet validation, exact branch
  selection, fallback and conditional requests, missing cache rejection,
  persistent/shared cooldown, primary transport recovery, HTTP 429 and exhausted
  HTTP 200 quota, cache expiry/corruption, clock rollback and six concurrent checks
  sharing a single network lookup.
- Native regression checks cover partial/failed scan reporting, dynamic catalog
  counts, source recovery after a refused install, preserved package errors,
  stalled HTTP error bodies and bounded successful-response timeouts.
- Strict Clippy for all targets passed with warnings denied.
- 62 frontend unit tests and seven application-update UI scenarios passed.
- Three privacy tests and five updater-signature tests passed.
- Frontend production build and source debug CLI build passed. The signed Windows
  packaging command applies build-path remapping and an executable privacy gate;
  release preparation independently checks installer privacy and its signature
  against the existing production updater public key.

An initial default-parallel native test run hit the unchanged idle-relay test's
three-second fixture deadline. That test passed separately; the subsequent full
native suite with four test threads passed twice. No idle-session runtime logic
was changed for this release.

## Boundaries

GitHub can still deny or throttle Git/archive downloads, or both discovery
transports can be unavailable. This change removes normal dependence on the
anonymous REST quota; it does not claim unlimited GitHub access. An expired
lookup that cannot be revalidated remains an error, and installed MCPs retain
their working revisions. Metadata checks may reuse a result up to five minutes
old. A closed hub does not fetch updates.

The application update endpoint and signing identity remain unchanged. Signing
uses Tauri's Minisign updater format, not Windows Authenticode. A higher-version
release must be published before existing installations can discover it. No
installer is executed during validation. The user's running production app and
personal AI client configurations are not used as test fixtures.

## Public release verification

Published: https://github.com/Ximeeek/xim3k-hub/releases/tag/v0.6.1

The stable endpoint returned 0.6.1 on 2026-12-08 at 09:47 UTC. All seven uploaded
asset sizes and SHA-256 digests matched the prepared files before publication.
The public installer independently matched the local package and verified
against the original production updater public key.

- Release tag: `95f4c2e` (version and validation commit).
- Installer: `xim3k-hub_0.6.1_x64-setup.exe`, 3,616,991 bytes.
- SHA-256: `d2950b071626dd6f47d2f51e772775a621a3e7d41ffeae44f702e8234f73c48b`.
- The separate native live-release test verified the published package, then
  reopened its cache offline three times with identical bytes and one payload.
- No installer was executed. The original running production process and its
  executable hash were unchanged after publication.

This repository appendix records postpublication checks; published assets were
not replaced.
