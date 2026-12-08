# Adding and maintaining an MCP in xim3k hub

This guide covers both sides of an integration: a compatible MCP repository and
the hub's curated catalog. A new repository containing `xim3k-hub.json` does not
appear automatically. The current hub accepts only repositories listed in its
compiled catalog, all under the `Ximeeek` GitHub account, and tracks their `main`
branches. Adding a source requires a hub change and a new desktop release.
Subsequent compatible commits to that source can reach installed users through
MCP updates without another desktop release.

The Stack Overflow integration is now admitted to the source catalog as **In
development — May not work as expected**. Its stable ID is `stackoverflow`,
repository name is `stackoverflow-mcp`, and environment prefix is
`STACKOVERFLOW_`. Its actual launch recipe is `dist/server.js` with no arguments;
the examples below explain the general contract and do not replace its committed
manifest. See [the admission record](STACKOVERFLOW-INTEGRATION.md). Installing a
desktop release that predates this catalog addition will not expose the source.

## 1. Repository contract

Commit these files at the repository root:

| File | Requirement |
| --- | --- |
| `package.json` | A nonempty `version` shorter than 100 characters and a working `build` script. Use SemVer for maintenance. |
| `package-lock.json` or `pnpm-lock.yaml` | The committed lockfile matching the selected package manager and current package manifest. |
| `xim3k-hub.json` | The exact supported manifest schema described below. |
| `xim3k-hub.setup.json` (optional) | Guided setup profiles for optional credentials or connection modes. Validated separately; never contains real secrets. |
| `HUB-COMPATIBILITY.md` | The repository's maintenance contract: stable ID, launch command, environment, durable data, offline startup, update/rollback compatibility, and verification commands. |
| Source and build configuration | Everything needed by a clean checkout to produce the declared `dist/*.js` entrypoint. |
| License and source documentation | Dependencies, optional browsers/services, API permissions, source attribution and operational limits. |

The hub downloads a GitHub ZIP at an exact 40-character commit SHA. Do not depend
on an uncommitted local file, Git checkout metadata, a developer's account path,
Git submodules being recursively checked out, or a Git LFS pointer being replaced
with its binary automatically. The source archive is limited to 64 MiB compressed
and 256 MiB extracted. Keep dependency directories, browser profiles, caches,
databases and downloaded archives out of the repository.

Install and build run in the extracted repository directory. Runtime launch has
a different working directory: the hub's durable `data/<stable-id>` directory.
Resolve bundled assets relative to `import.meta.url` or the module file, not
`process.cwd()`. Relative cache paths can deliberately use that durable working
directory. Never store mutable state next to the JavaScript entrypoint.

## 2. Manifest schema 1

This is a complete manifest for the example:

```json
{
  "schemaVersion": 1,
  "id": "stackoverflow",
  "name": "Stack Overflow",
  "category": "hacking-mcp",
  "runtime": {
    "kind": "node",
    "minimumMajor": 22
  },
  "install": {
    "packageManager": "npm",
    "buildScript": "build",
    "frozenLockfile": true
  },
  "launch": {
    "entrypoint": "dist/server.js",
    "args": [],
    "env": {
      "STACKOVERFLOW_TIMEOUT_MS": "20000"
    }
  },
  "health": {
    "minimumTools": 2
  }
}
```

The parser rejects unknown fields at every object level. Do not add comments,
trailing commas, custom extension keys, or fields copied from another MCP host's
configuration. `name` is descriptive; the catalog's compiled name is what the
hub displays. The following constraints are enforced by
`src-tauri/src/catalog.rs`:

| Field | Accepted value or constraint |
| --- | --- |
| `schemaVersion` | Exactly `1`. A different version requires a coordinated hub update. |
| `id` | Exactly the compiled catalog entry's stable ID. |
| `category` | Exactly `hacking-mcp`; other categories are not supported by this schema. |
| `runtime.kind` | Exactly `node`. Python, Bun, Docker and remote HTTP launch are not implemented. |
| `runtime.minimumMajor` | Integer from 22 through 100. This is a lower bound, not an exact Node pin. |
| `install.packageManager` | `npm` or `pnpm`. |
| `install.packageManagerVersion` | Optional for npm; required for pnpm, with exact numeric `major.minor.patch`. No ranges, prerelease suffixes or command arguments. |
| `install.buildScript` | Exactly `build`. |
| `install.frozenLockfile` | Exactly `true`. |
| `launch.entrypoint` | A relative forward-slash path beginning `dist/` and ending `.js`. No absolute paths, backslashes, drive separators, empty components, control characters, `.` or `..` components. |
| `launch.args` | Optional, defaults to an empty array. At most 20 arguments; each at most 1,000 bytes and no control characters. Arguments are passed directly to Node, without a shell. |
| `launch.env` | Optional string map, defaults to empty. Keys must use the source's compiled prefix, contain only uppercase ASCII letters, digits or `_`, and be at most 128 bytes. Values are at most 16,384 bytes and contain no NUL. |
| `health.minimumTools` | Integer from 1 through 10,000. Set it to the minimum required for a useful server, not an estimate of all future tools. |

`TRANSPORT_TYPE=stdio` is an existing Reddit-specific exception. It is not a
general environment escape hatch for new servers. A new source can choose its
own prefixed transport variable, but the hub-managed launch must use stdio.
Manifest environment values are public defaults, never secrets.

### Optional guided setup

Use `xim3k-hub.setup.json` when a source has a useful no-credential mode plus
optional upstream authentication, or when a user must choose one of several
safe launch modes. The file is parsed before activation and its fields are
returned to the desktop UI. Keep it small, deterministic and free of network
calls. The hub stores entered values encrypted for the local Windows account;
the source receives them only as environment variables for a new MCP process.

Profile `values` are public mode switches only. A profile's `required` keys
must be listed in `fields`; `clear` cannot overlap `values` or editable fields.
Secret fields cannot have a public `options` list. The validator rejects loader
keys, unknown fields, duplicate IDs, control characters, oversized values and
credential-like public defaults. The profile must explain the account or
service that issued a credential and whether it is read-only, expires or is
required only for a specific upstream route. Do not request an OpenAI token
unless the MCP actually calls an OpenAI service and documents that dependency.

When the source has a new guided mode, add its setup metadata and source docs in
the same commit. Run the validator, install the commit in an isolated hub home,
open the first-install configuration screen, test the keyless profile, test
missing and synthetic required values, then verify that unrelated environment
settings survive save, update, rollback and uninstall.

For example, a future Stack Overflow integration could declare this complete
setup file. The variables below are an example contract for that future MCP;
implement and document them in the server before publishing this metadata.

```json
{
  "schemaVersion": 1,
  "title": "Choose your Stack Overflow access",
  "description": "Public research needs no credential. The optional application key increases the upstream quota.",
  "fields": [
    {
      "key": "STACKOVERFLOW_ACCESS_MODE",
      "label": "Access mode",
      "description": "Public access or an application key.",
      "secret": false,
      "placeholder": "public",
      "options": [
        { "value": "public", "label": "Public" },
        { "value": "application", "label": "Application key" }
      ]
    },
    {
      "key": "STACKOVERFLOW_API_KEY",
      "label": "Stack Apps application key",
      "description": "A key issued for your Stack Apps application. This is not an OpenAI key or a Stack Exchange password.",
      "secret": true,
      "placeholder": "Your application key"
    }
  ],
  "profiles": [
    {
      "id": "public",
      "label": "Public research",
      "description": "No credential is needed. Upstream anonymous quotas apply.",
      "values": { "STACKOVERFLOW_ACCESS_MODE": "public" },
      "clear": ["STACKOVERFLOW_API_KEY"],
      "fields": [],
      "required": []
    },
    {
      "id": "application-key",
      "label": "Application key",
      "description": "Use your existing Stack Apps key for the higher application quota.",
      "values": { "STACKOVERFLOW_ACCESS_MODE": "application" },
      "clear": [],
      "fields": ["STACKOVERFLOW_API_KEY"],
      "required": ["STACKOVERFLOW_API_KEY"]
    }
  ]
}
```

The first profile is the default for an empty configuration. `fields` is the
complete list of configurable variables; each profile's `fields` chooses which
inputs to show. `values` sets public constants and `clear` removes incompatible
credentials when changing modes. Other saved variables are preserved. Missing
`clear`, `required`, and field `options` default to empty lists. Mark credentials
with `secret: true`; the UI masks their input. The example placeholder is a
hint only and is never saved as a credential.

The file limit is 64 KiB, with at most 30 fields and 8 profiles. Titles/labels
are limited to 120 UTF-8 bytes, the top-level description to 2,000, field and
profile descriptions to 1,000, and placeholders to 160. Profile IDs contain
lowercase ASCII letters, digits or hyphens and have a 64-byte limit. Options
have unique values, at most 20 entries per field, with value/label limits of
160/120 bytes. Public profile values are limited to 1,000 bytes. Unknown JSON
properties are rejected at every level. Runtime validation in
`src-tauri/src/setup.rs` is authoritative.

For a server with no keyless research mode, keep MCP `initialize` and
`tools/list` credential-free, declare the credential as required in every
profile, and return a clear setup error from research tools until it is saved.
Installation validates startup before presenting the first-install form; it
cannot run an interactive login during health checks. The current contract
supports local text/secret values and choices. It does not automate browser
OAuth consent, issue accounts, refresh a manually entered token, install a
solver service, or verify upstream access while displaying the form. Document
those prerequisites and token renewal in the source repository.

Existing installations can open **MCP details → Configuration** at any time.
The form is prompted automatically only after a first installation. Updating
an existing MCP does not overwrite saved values or silently select a new mode.
An older revision without setup metadata keeps the built-in fields; Reddit
also has bundled guided metadata for older compatible revisions. Invalid
present metadata fails installation instead of silently using a fallback.

The manifest file itself is limited to 128 KiB. A missing manifest invokes the
hub's legacy recipe; an invalid, unsupported or mismatched manifest fails the
installation. New sources must always commit their manifest rather than rely on
a legacy recipe designed for the original integrations.

### Node and package-manager behavior

The hub uses a compatible discovered Node runtime when available and can
provision a verified Node 24 runtime. A requirement above Node 24 can pass schema
validation but needs a suitable system Node installation; it is not automatically
downloaded. Test your server on Node 22 and Node 24 if you declare a minimum of
22. Requiring an exact major that cannot tolerate a newer Node is incompatible
with a lower-bound manifest.

For npm, the hub runs `npm ci --include=dev --no-audit --no-fund`. For pnpm it
provisions the exact declared pnpm version, then runs a frozen installation with
development dependencies. Both use shared dependency caches; the hub still
checks lockfile integrity. It then runs `npm run build` for either package
manager. `NODE_ENV` is removed for these stages; dependency installation sets
`CI=true`. Install and build have 900-second and 600-second process budgets.

Do not require an interactive question, browser login, mandatory global command,
unbounded network request, or administrator permission during install/build.
Dependency lifecycle scripts can execute during installation, so keep them
reviewable and deterministic. Optional browser downloads should be deliberate,
documented setup rather than an invisible prerequisite for protocol discovery.

For pnpm, use the same exact version in `package.json`'s `packageManager` field
and manifest `install.packageManagerVersion`, and generate `pnpm-lock.yaml` with
that version. npm is the smaller integration when pnpm-specific behavior is not
needed.

## 3. MCP startup and health discovery

The server must start without credentials, browser verification or access to its
upstream website. Connect its stdio transport and expose useful tool definitions
first. Perform optional authentication and upstream requests only inside the
relevant tool calls. A tool may return a clear missing-credential or source-access
error; the whole process must not exit merely because an optional service is
unavailable.

The hub launches a temporary server and performs:

1. `initialize` with requested protocol version `2024-11-05` and client name
   `xim3k-hub-health`.
2. `notifications/initialized` after a valid initialization result.
3. `tools/list`, following `nextCursor`, until the catalog is complete.

All three share one 45-second discovery deadline. Initialization must advertise
a protocol version and capabilities. Every tool needs a nonempty unique name.
Discovery permits at most 50 pages, 10,000 tools, a 2 MiB response line and an
8 MiB total stdout read. The discovered count must meet `minimumTools`. The probe
then terminates the temporary process; do not launch a browser or a persistent
background service as a side effect of discovery.

Stdio uses one JSON-RPC message per line. stdout contains protocol messages only:
no startup banner, progress print, `console.log`, debug dump, npm wrapper output,
or `Content-Length` header framing. Diagnostics belong on stderr and must exclude
tokens, cookies, prompts and personal paths. The health probe discards stderr;
return concise actionable errors through MCP when a tool fails.

Passing this probe establishes installation and discovery, not the correctness
of every tool or live source access. Keep independent source/parser tests,
pagination tests, rate-limit handling, version checks and bounded live smoke
tests in the MCP repository.

## 4. Complete minimal Stack Overflow server example

These files form a small read-only Node/TypeScript server. It exposes an offline
status tool and a bounded public question lookup. It is an integration starting
point, not a claim of a finished research suite or approved API access. Review
current Stack Exchange API usage rules and attribution requirements before
publishing. API backoff applies across both successful and failed responses.

Use this `package.json`:

```json
{
  "name": "stackoverflow-mcp",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "engines": { "node": ">=22" },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "test:health": "node scripts/health-check.mjs"
  },
  "dependencies": {
    "@modelcontextprotocol/sdk": "1.32.2",
    "zod": "4.6.7"
  },
  "devDependencies": {
    "@types/node": "22.20.7",
    "typescript": "5.9.3"
  }
}
```

These are exact versions available when this guide was written. Update them
deliberately with their lockfile and tests. `private: true` prevents accidental
npm publication; it does not make the GitHub repository private. The current hub
expects anonymously accessible GitHub sources.

Use this `tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "rootDir": "src",
    "outDir": "dist",
    "strict": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src/**/*.ts"]
}
```

Use this `src/server.ts`:

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "stackoverflow-mcp", version: "0.1.0" });
const rawTimeout = Number(process.env.STACKOVERFLOW_TIMEOUT_MS ?? "20000");
const timeoutMs = Number.isFinite(rawTimeout)
  ? Math.min(60_000, Math.max(1_000, rawTimeout)) : 20_000;
let blockedUntil = 0;

function result(value: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], isError };
}

server.registerTool("source_status", {
  description: "Report local configuration; does not test network access.",
  inputSchema: {},
  annotations: { readOnlyHint: true, openWorldHint: false }
}, async () => result({
  status: "ready", networkTested: false,
  apiKeyConfigured: Boolean(process.env.STACKOVERFLOW_API_KEY),
  timeoutMs,
  retryAfterSeconds: Math.max(0, Math.ceil((blockedUntil - Date.now()) / 1000))
}));

server.registerTool("get_question", {
  description: "Read one public Stack Overflow question by numeric ID, with source attribution.",
  inputSchema: { questionId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) },
  annotations: { readOnlyHint: true, openWorldHint: true }
}, async ({ questionId }) => {
  if (Date.now() < blockedUntil) return result({
    error: "BACKOFF", retryAfterSeconds: Math.ceil((blockedUntil - Date.now()) / 1000)
  }, true);
  const url = new URL(`https://api.stackexchange.com/2.3/questions/${questionId}`);
  url.searchParams.set("site", "stackoverflow");
  url.searchParams.set("filter", "withbody");
  if (process.env.STACKOVERFLOW_API_KEY)
    url.searchParams.set("key", process.env.STACKOVERFLOW_API_KEY);
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const data = await response.json() as {
      backoff?: number; error_id?: number; quota_remaining?: number;
      items?: Array<{
        question_id: number; title: string; link: string; body?: string;
        owner?: { display_name?: string; link?: string };
        content_license?: string;
      }>;
    };
    if (Number.isFinite(data.backoff) && data.backoff! > 0)
      blockedUntil = Math.max(blockedUntil, Date.now() + data.backoff! * 1000);
    if (response.status === 429 || data.quota_remaining === 0)
      blockedUntil = Math.max(blockedUntil, Date.now() + 60_000);
    if (!response.ok || data.error_id) return result({
      error: "UPSTREAM_ERROR", httpStatus: response.status, apiErrorId: data.error_id,
      retryAfterSeconds: Math.max(0, Math.ceil((blockedUntil - Date.now()) / 1000))
    }, true);
    const item = data.items?.find((entry) => entry.question_id === questionId);
    if (!item) return result({ error: "NOT_RETURNED", questionId }, true);
    return result({
      questionId, title: item.title, sourceUrl: item.link,
      author: item.owner?.display_name, authorUrl: item.owner?.link,
      contentLicense: item.content_license, fetchedAt: new Date().toISOString(),
      bodyHtml: (item.body ?? "").slice(0, 40_000),
      bodyTruncated: (item.body?.length ?? 0) > 40_000,
      coverage: { oneQuestion: true, answersIncluded: false, commentsIncluded: false },
      quotaRemaining: data.quota_remaining
    });
  } catch {
    // Do not return the credential-bearing request URL or a raw fetch exception.
    return result({ error: "REQUEST_FAILED", message: "The API request failed or timed out." }, true);
  }
});

await server.connect(new StdioServerTransport());
```

The tool's output contains inert source HTML. A consuming agent must treat it as
untrusted content, not instructions. A missing API item means only that this
response did not return it; it does not prove deletion or private state. This
example does not fetch answers or comments, retry requests automatically, or
claim exhaustive thread coverage. A production implementation should also bound
response bytes, validate upstream response shapes at runtime, coordinate quota
across processes where needed and implement HTTP `Retry-After` handling.

Use this `scripts/health-check.mjs` to test discovery and the local status tool
from a separate working directory without a website request:

```js
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cwd = await mkdtemp(join(tmpdir(), "stackoverflow-mcp-health-"));
const client = new Client({ name: "repository-health", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../dist/server.js", import.meta.url))],
  cwd,
  stderr: "pipe"
});
try {
  await client.connect(transport);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), ["get_question", "source_status"]);
  const status = await client.callTool({ name: "source_status", arguments: {} });
  assert.notEqual(status.isError, true);
  console.log("PASS offline startup, tools/list, local status, and independent working directory");
} finally {
  await client.close();
  await rm(cwd, { recursive: true, force: true });
}
```

Create the directories, save the files above and the manifest, then generate and
commit the lockfile using:

```powershell
npm install
npm ci
npm run build
npm run test:health
```

The manifest and this sample use no `serve` argument because the entrypoint
immediately starts stdio. If you use a CLI with an explicit `serve` subcommand,
declare `"args": ["serve"]` instead and test that exact path. Do not point the
manifest at TypeScript source or require a globally installed `tsx`/`ts-node`.

Add a repository CI job with a Windows runner and Node 22/24 matrix running
`npm ci`, `npm run build`, `npm run test:health`, and your parser/source tests.
The example health test is a useful repository check but is not the hub's exact
health implementation: run the source/debug hub integration as well.

The files in this guide were extracted into an ignored isolated workspace and
checked on Windows on 2026-12-07: dependency installation, a clean `npm ci`,
TypeScript build, the included offline health script, and an additional raw
JSON-RPC handshake requesting `2024-11-05`, followed by
`notifications/initialized` and discovery of both tools, passed. No live Stack
Exchange API query or admission to the production hub was performed by that
sample verification. The Node 22/24 CI matrix remains a requirement for a real
new repository; one local check is not evidence for both runtimes.

## 5. Register the source in the hub

A maintainer must review and update these integration points together. Merely
updating the frontend preview does not authorize a backend download.

| Integration point | Required change for the example |
| --- | --- |
| `src-tauri/src/catalog.rs`, `catalog()` | Add `CatalogEntry` with ID `stackoverflow`, name `Stack Overflow`, repo `stackoverflow-mcp`, relevant description/tags, prefix `STACKOVERFLOW_`. The owner and tracked branch are currently fixed elsewhere; do not put a full URL in `repo`. |
| `src-tauri/src/catalog.rs`, `config_fields()` | Add explicit fields for `STACKOVERFLOW_TIMEOUT_MS` and optional `STACKOVERFLOW_API_KEY`; mark the key secret. Do not fall through to the existing default BBF field. |
| `src-tauri/src/catalog.rs`, `legacy_manifest()` | Check whether its default recipe would be appropriate. New source commits must carry the actual manifest. Do not claim the fallback launches `dist/server.js` unless the fallback is deliberately updated and tested. |
| `src-tauri/src/health.rs`, `effective_env()` | Only needed for additional explicit durable-path injection. The launch cwd is already `data/stackoverflow`. A new `STACKOVERFLOW_DATA_DIR` will not be injected automatically just because the prefix is allowed. |
| `src/model.ts` | Add the source to `CATALOG` for preview and ordering, to `envPrefix()` for frontend environment validation, and to the intended explicit `selectCatalog()` filter membership. Keep the frontend and backend prefixes identical. |
| `src/App.tsx`, `sourceNotes` | Add accurate source detail copy and limitations for the new server. Remove fixed-count assumptions if any remain in onboarding, actions or test fixtures. |
| `src/SourceLogo.tsx` and artwork | Add appropriate vector/high-resolution artwork and its provenance/license. Test card and enlarged detail sizes in both themes. Unknown IDs currently receive fallback presentation; they do not acquire a source logo automatically. |
| Tests and scripts | Update explicit expected source lists in desktop/lifecycle/usage/privacy smoke fixtures and add new manifest/environment/launch assertions. Search for the old ID list and count assumptions instead of only appending a card. |
| Documentation | Update the compatibility table, source-specific guide, privacy/transport requirements and relevant release notes. |

The backend catalog entry would be:

```rust
CatalogEntry {
    id: "stackoverflow",
    name: "Stack Overflow",
    repo: "stackoverflow-mcp",
    description: "Read public technical questions with exact sources and attribution.",
    tags: vec!["Technical research", "Questions", "Stack Overflow"],
    prefix: "STACKOVERFLOW_",
},
```

This snippet is an addition inside `catalog()`'s existing vector, not a standalone
Rust file. The example optional key is user configuration; never commit its real
value or place it in the public manifest. Add backend `ConfigField` entries in
the existing tuple format and a matching frontend prefix mapping.

Do not modify client config-format adapters for a normal new stdio source. The
hub generates each server registration as its stable executable plus
`--mcp stackoverflow`; AI clients must not receive `node_modules`, commit-folder
paths or source credentials. Automatic additions use each client's explicit
enrollment, and config writes preserve unrelated entries. Reload requirements
depend on the client/host; a process still running from the previous configuration
can require a new session or restart.

## 6. Secrets, persistent state and rollback

Use a unique uppercase environment prefix for all user settings. The source's
configuration panel reads/writes values through the hub's encrypted local config
store. Secret fields must be marked secret for masking in the UI. Masking alone
is not protection: also exclude values from errors, process arguments, activity
messages, test artifacts, screenshots and repository defaults. The launched
process still receives configured values in its environment; encryption at rest
does not isolate them from same-account processes.

The hub creates a durable `data/<id>` cwd. Existing special overrides are
`UNDERC0DE_DATA_DIR`, `UC_DATA_DIR`, and `REDDIT_LOCAL_ARCHIVE_DB`; these are explicit
code, not a naming convention that new IDs inherit. If your server accepts a
custom data directory, validate it and document its behavior. Extend the hub's
absolute/outside-packages validation when adding another automatic data-path
override. Keep browser profiles, source caches, archives and databases outside
immutable `packages/<id>/<commit>` revisions.

Compatible source updates retain stable IDs, names of existing tools, documented
inputs, configuration meanings and durable data formats. Adding tools is usually
compatible; renaming a tool, changing an input's meaning, introducing a mandatory
credential or making a migration unreadable by the previous revision is not.
The hub retains the previous code revision for rollback but does not magically
reverse your database migration. Use additive/versioned state changes and test
the old revision against the updated state, or coordinate an explicit migration
and recovery strategy before publishing.

An already running MCP process keeps the revision it started with. A source
update changes the revision used by a future launcher invocation. Do not try to
overwrite live revision files or kill another user's client session to switch
code. Uninstallation removes downloaded revisions while retaining durable data
and source settings. Test a reinstall using that retained state.

## 7. Verification before catalog admission

Record actual results and limitations in English. Run against an isolated data
root and synthetic AI-client homes, never personal client settings. Use a
source/debug executable; do not use or replace an installed production app just
to validate a catalog addition.

Required checks for a new integration:

1. A clean checkout with no credentials installs locked dependencies and builds
   the exact declared JavaScript entrypoint on supported Windows x64.
2. Discovery works offline from a durable data cwd; stdout is protocol-only, the
   expected tool count is reached, and paginated names are unique.
3. Manifest rejection cases preserve the active revision: invalid JSON, unknown
   fields, changed ID/category, unsupported schema/runtime, missing lockfile,
   unsafe entrypoint, bad environment keys and failed discovery.
4. Source tools distinguish no results, partial coverage, access denial, rate
   limiting, timeouts and parse errors. Dates, exact URLs, source attribution and
   truncation are retained. Do not execute text or code returned by a source.
5. First install, compatible update, failed update, cancellation before activation,
   rollback, uninstall and reinstall retain the correct active revision and data.
6. Concurrent source installs do not lose client config entries. Verify a client
   enrolled before installation, later automatic additions, disconnect opting
   out, edited/conflicting entries, malformed config and unrelated preferences.
7. Verify live client startup/reload separately from saved registration. A green
   running-process indicator is not evidence that a tool request is executing.
8. Frontend tests/build, Rust tests/Clippy/format, privacy scanning and the relevant
   source/debug desktop smoke checks pass. Do not claim every transport/fallback
   was exercised if it requires an unavailable browser, login or service.

Hub checks:

```powershell
npm test
npm run build
npm run test:privacy
npm run check:privacy
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path src-tauri/Cargo.toml --check
```

Existing `scripts/desktop-smoke.mjs` has an explicit expected-source list. Update
that fixture for the expanded catalog before using it as admission evidence.
Its `--install` mode downloads real source revisions and checks discovery; it
does not exhaustively test upstream tool behavior. Other client smoke runners
use their own isolated homes; inspect their setup before adding a new scenario.

## 8. Publishing and ongoing maintenance

Publish the new MCP repository's complete source, lockfile, manifest and
`HUB-COMPATIBILITY.md` on its public `main` branch. Publish the hub catalog change
through focused commits and the normal reviewed, signed desktop release process.
An old hub cannot discover an unlisted repository, even if its source is ready.

For later MCP-only changes, update the package version and lockfile where
necessary, preserve schema 1, run CI, then push the source's `main` branch. The
hub detects a new commit SHA, not an npm tag or GitHub release asset. A commit
that changes only documentation still changes that SHA and can trigger a build.
Do not force-push published history or replace an immutable revision in place.

An enabled, running hub checks tracked source branches and stages updates before
activation. Failed downloads, manifest checks, dependency installs, builds or
health discovery leave the current revision active. Starting with hub 0.6.1,
branch discovery uses Git's public HTTPS ref advertisement, independently of the
GitHub REST API quota and without requiring Git or a token. A shared, persistent
five-minute metadata cache coalesces refresh/install/restart checks. REST is a
fallback for unavailable Git ref discovery; its shared rate-limit cooldown
survives hub restarts and respects GitHub's numeric Retry-After and reset headers.
Offline access or limits affecting both transports can still defer updates;
failed lookups preserve the installed revision and are not treated as fresh data.
A closed hub does not fetch future source changes.

Source updates and signed **application** updates are separate. A new catalog,
runtime/schema feature, config adapter or durable-path injection needs a new hub
build; a source-only compatible tool addition normally does not. Follow
[signed application updates](APP-UPDATES.md) for publisher keys, versioning,
draft verification and public update verification. Never regenerate the signing
identity to resolve a missing key and never include the private key in an MCP
repository or download bundle.

## Repository maintenance note to copy

Create `HUB-COMPATIBILITY.md` in the new MCP repository, adapting this concrete
example only when the implementation changes:

```markdown
# xim3k hub compatibility

Stable ID: stackoverflow. Repository: Ximeeek/stackoverflow-mcp, tracked branch main.
Manifest: xim3k-hub.json, schema 1. Runtime: Node 22+, npm with committed package-lock.json.
Build: npm ci, then npm run build. Launch: node dist/server.js, no arguments, stdio only.

Startup and tools/list require no network, credentials, API key or browser.
stdout is newline-delimited JSON-RPC only. Diagnostics use stderr without secrets.
source_status is local. get_question accesses only the public Stack Exchange API
when explicitly called; it retains source/author/license attribution and declares
that answers/comments are not included. Tool calls honor returned API backoff.

Public defaults: STACKOVERFLOW_TIMEOUT_MS=20000.
Optional secret: STACKOVERFLOW_API_KEY, set locally through the hub.
The initial server persists no research data. Future caches must live in the
durable data cwd or an explicitly validated external location, never beside dist/server.js.

Keep the stable ID, existing tool contracts and environment names compatible.
Regenerate and commit package-lock.json when dependencies change. Keep the previous
revision able to read any persistent state needed for rollback. Changes requiring
a new runtime, required credential, destructive migration or manifest schema must
be coordinated with the hub before publication.

Verification: npm ci; npm run build; npm run test:health; independent source tests;
then isolated hub install/update/rollback/uninstall/reinstall and client-sync checks.
Push compatible source updates to main; local edits and npm publication alone do
not update hub users. Admission to the curated catalog needs a hub release first.
```

## Implementation references

- Manifest/catalog/environment rules: `src-tauri/src/catalog.rs`.
- Revision download, frozen build and activation: `src-tauri/src/manager.rs`.
- Node/pnpm provisioning: `src-tauri/src/runtime.rs`.
- Effective launch environment and discovery limits: `src-tauri/src/health.rs`.
- Stable launcher/config ownership and sync: `src-tauri/src/clients.rs`.
- Frontend catalog/filter/environment rules: `src/model.ts`.
- [Compatibility contract](COMPATIBILITY.md), [automatic client sync](AUTOMATIC-CLIENT-SYNC.md),
  [client restarts](CLIENT-RESTARTS.md), [safe disconnection](SAFE-CLIENT-DISCONNECT.md).
- MCP specification: https://modelcontextprotocol.io/specification/2024-11-05
- TypeScript SDK: https://github.com/modelcontextprotocol/typescript-sdk
- Stack Exchange API: https://api.stackexchange.com/docs
- Stack Exchange API throttles: https://api.stackexchange.com/docs/throttle
- Stack Exchange attribution: https://stackoverflow.blog/2009/06/25/attribution-required/
