# Stack Overflow catalog admission

> **Historical implementation notes.** See the [current guide](CATALOG.md) for supported behavior.

Status: **In development — May not work as expected**. Catalog admission checks
installation and MCP startup; they do not establish reliable access to every
Stack Overflow page or challenge variant. The UI receives `maturity:
"development"` in both the native catalog and the browser preview catalog.

## Verified source contract

Reviewed on 2026-12-08 against `Ximeeek/stackoverflow-mcp` commit
`5800582a0e83e15e308f2fd19c07db2145f51495` (version `1.0.1`). The hub continues
tracking `main` by immutable commit as it does for the other admitted sources.

| Item | Actual source contract |
| --- | --- |
| Stable ID | `stackoverflow` |
| Repository | `https://github.com/Ximeeek/stackoverflow-mcp` |
| Runtime/install | Node.js 22+, committed npm lockfile, `npm ci`, `npm run build` |
| Entrypoint | `dist/server.js`, no arguments, stdio |
| Discovery threshold | At least ten tools; the reviewed revision exposes 27 |
| Environment | `STACKOVERFLOW_` only; no process-loader variables |
| Credentials | No Stack Overflow account, API key, or OpenAI token |
| Durable storage | Defaults to `.state` below the hub's `data/stackoverflow` cwd |
| Setup profiles | Automatic public research, existing local helper, direct HTTP |

The source already commits valid schema-1 `xim3k-hub.json` and
`xim3k-hub.setup.json`. No MCP runtime or source manifest changes were necessary.
The source's setup metadata supplies the full profile form after installation;
the hub's preinstallation configuration fields use the same names and meanings.
The explicit compatibility recipe also uses the real server entrypoint, no
`serve` argument, public manifest defaults, and ten-tool minimum.

Automatic public research can lazily provision and start the source's pinned
local helper on Windows when a relevant source request needs recovery. Discovery
and the local `source_status` tool start no browser or helper. Other operating
systems can use an existing helper. The HTTP-only profile disables provisioning;
the existing-helper profile requires its local `/v1` endpoint. The overall
operation timeout defaults to 120 seconds and can reach 300 seconds; a client
tool timeout must permit that budget when a cold helper starts. Remaining source
challenges, rate limits, and upstream changes can still prevent research calls.

Stack Overflow is visible under All MCPs and through text/tag search. Its
programming/Q&A focus is not represented as a verified bug-bounty or hacking
specialization by adding it to those narrower filters. Source artwork provenance
is recorded in [SOURCE-ARTWORK.md](SOURCE-ARTWORK.md).

## Validation

The following passed against the reviewed upstream revision and the hub's debug
binary using a fresh, dedicated hub data root and synthetic Codex configuration:

- Frozen upstream dependency installation and production TypeScript build.
- Upstream raw `2024-11-05` MCP handshake, 27 unique discoverable tools, and local
  status from an independent temporary cwd. The upstream health guard rejects
  network/child-process attempts and checks discovery writes no state.
- Native GitHub archive installation, manifest/setup validation, build and health
  activation; all three setup profiles were admitted.
- Actual `xim3k-hub --mcp stackoverflow` handshake, tool discovery, and local
  status without credentials or source-page requests.
- Empty-client enrollment before installation, automatic stable-launcher
  registration after installation, idempotent update with settings preserved,
  uninstall/reinstall, and safe full disconnection preserving unrelated Codex
  settings. No personal AI client configuration or production installation was
  used.
- Nine native catalog tests and fifteen frontend model tests, including the
  development marker, source environment boundary and distinct launch recipe.

Reproduce the hub admission lane after building the debug executable:

```powershell
cargo build --locked --manifest-path src-tauri/Cargo.toml
node scripts/stackoverflow-admission-smoke.mjs
```

The script writes `artifacts/stackoverflow-admission-smoke.json`. It deliberately
does not call live Stack Overflow research tools, provision a helper, execute the
production app, or claim full source-access/fallback coverage. First discovery
is offline-capable; full research behavior remains subject to the source's
documented development status and its separate upstream test suite.
