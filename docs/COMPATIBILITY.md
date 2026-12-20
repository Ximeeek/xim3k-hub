# MCP compatibility and update contract

The current curated catalog manages these GitHub repositories on their `main`
branches. The collection can grow through a reviewed catalog change and a new
hub release; repositories are not discovered merely by adding a manifest.
For the full authoring and admission workflow, see
[Adding and maintaining an MCP](ADDING-MCPS.md), including the current Stack
Overflow admission reference.

| Stable ID         | Repository                    | Initial launch           |
| ----------------- | ----------------------------- | ------------------------ |
| `underc0de`       | `Ximeeek/underc0de-mcp`       | `node dist/cli.js serve` |
| `elhacker`        | `Ximeeek/elhacker-mcp`        | `node dist/cli.js serve` |
| `bugbounty-forum` | `Ximeeek/bugbounty-forum-mcp` | `node dist/cli.js serve` |
| `unknowncheats`   | `Ximeeek/unknowcheats-mcp`    | `node dist/cli.js serve` |
| `reddit`          | `Ximeeek/reddit-hacking-mcp`  | `node dist/bin.js`       |
| `stackoverflow`    | `Ximeeek/stackoverflow-mcp`    | `node dist/server.js`    |
| `nvd`             | `Ximeeek/nvd-mcp`             | `node dist/cli.js serve` |
| `githubadvisories` | `Ximeeek/githubadvisories-mcp` | `node dist/server.js`    |
| `osvdev`          | `Ximeeek/osvdev-mcp`          | `node dist/server.js`    |

The three vulnerability sources are included in v0.7.0 and newer desktop
builds. Their schema-1 manifests are mandatory;
they do not use the original sources' legacy launch fallback. See
[their integration record](VULNERABILITY-MCPS.md) for setup and pinned checks.

Each repository carries `xim3k-hub.json` and `HUB-COMPATIBILITY.md`. The manifest version is independent of the package version. This permits a new package version, dependency change, tool addition, or launch-path change to reach the hub without embedding a new package recipe in the application, provided the manifest still follows the supported schema.

Use [Adding MCPs](ADDING-MCPS.md) for the admission procedure.

## Install, cancel and remove

Downloads can overlap. **Waiting** can indicate a shared worker limit.
**Cancel** targets only the current install or server update. Wait for
**Cancelling…** to finish. If cancellation wins before activation, settings
and the previous active revision survive. Once activation wins, let it finish.
A failed build or discovery check leaves the previous working revision active.

New sessions use the active revision through the stable launcher. Existing
processes keep their revision. An open connection alone does not establish
active work. Finish pending requests before uninstalling. The Hub can retire
verified idle relays, but active work and unknown legacy sessions can block
removal. Close those sessions and retry. Uninstall preserves settings, research
data and client registrations. [Disconnect separately](AI-CLIENTS.md) to remove entries.

See the original [cancellation rules](INSTALL-CANCELLATION.md) and
[activity measurements](MCP-LIVE-ACTIVITY.md).

## Schema 1

```json
{
  "schemaVersion": 1,
  "id": "underc0de",
  "name": "Underc0de",
  "category": "hacking-mcp",
  "runtime": { "kind": "node", "minimumMajor": 22 },
  "install": {
    "packageManager": "npm",
    "buildScript": "build",
    "frozenLockfile": true
  },
  "launch": { "entrypoint": "dist/cli.js", "args": ["serve"] },
  "health": { "minimumTools": 1 }
}
```

For pnpm packages, `packageManagerVersion` pins the package manager. Launch environment defaults may be declared using `launch.env`. Runtime secrets are local user settings, never repository metadata.

## Guided setup metadata

An MCP that has optional credentials or mutually exclusive connection modes may
commit a second file named `xim3k-hub.setup.json`. This file is presentation and
validation metadata; it does not change the schema-1 launch contract. The hub
validates the file before activation, shows its profiles after a first install,
and writes selected values through the same encrypted local configuration store.

The file is deliberately separate from `xim3k-hub.json` so a source can add a
new optional field without changing the startup contract. Every field must use
the compiled environment prefix. A profile can set public mode values, clear
other fields, expose a bounded list of editable fields, and require a secret.
Never put a token, password, client secret, API key or private default in this
file. Do not label an unrelated credential as an OpenAI token. Explain whether
the server has a keyless mode, which upstream account owns a credential, what
the credential unlocks, expiry behavior and any restart requirement.

The current Reddit integration uses this contract for three profiles: archive
research without credentials, live Reddit with an existing bearer token, and
live Reddit with an approved application client ID and secret. Reddit's own
OAuth values are `REDDIT_*`; no OpenAI key is involved. The hub does not perform
an authenticated probe while displaying the form and never copies these values
into an AI client's config file.

## Activation rules

The hub resolves a branch to an exact commit, downloads that immutable revision, checks the manifest, installs locked dependencies, builds the package and performs an MCP `initialize` / `notifications/initialized` / `tools/list` exchange. Only a candidate that passes these checks can replace the active pointer. A previous working revision is retained for rollback. An MCP process already launched from a revision continues to use that revision.

Mutable data lives outside revision folders: `UC_DATA_DIR`, `UNDERC0DE_DATA_DIR`, and `REDDIT_LOCAL_ARCHIVE_DB` are assigned durable locations. The launcher uses a durable working directory. Client configuration points to `xim3k-hub --mcp <stable-id>`; it does not embed a commit folder.

NVD, GitHub Advisories, and OSV.dev use their default state directories under
the durable `data/<id>` working directory. The hub does not inject their data
variables. Explicit `NVD_DATA_DIR`, `GITHUBADVISORIES_DATA_DIR`, and
`OSVDEV_DATA_DIR` overrides must be absolute and outside managed package versions.

When an older repository revision has no manifest, the hub can use the source's explicit built-in launch recipe. Stack Overflow has a distinct `dist/server.js` recipe without arguments and a ten-tool discovery threshold. A present but malformed or unsupported manifest is an error, never a reason to silently fall back. Stack Overflow is included in the current catalog as **In development — May not work as expected**; admission checks establish installability and startup, not reliable access to every Stack Overflow page.

## System sources

Roblox Studio is a **system source**, not a GitHub MCP: its server ships inside Roblox Studio, so the hub reads no manifest, downloads nothing and pins no revision. The hub only detects the launcher (Windows `%LOCALAPPDATA%\Roblox\mcp.bat`, macOS `/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP`) and relays stdio to it as `xim3k-hub --mcp roblox-studio`. Updates come with Roblox Studio itself; install, update, rollback and uninstall are refused. The "Enable Studio as MCP server" setting cannot be detected, and Studio must be running for tools to respond.

## Compatibility boundary

No installer can guarantee that arbitrary future source changes preserve behavior. Schema validation and a startup handshake check installability and MCP startup, not every tool's semantics or availability of the public source. Breaking protocol, runtime, required credentials, data migrations or manifest-schema changes require a coordinated hub update. Repositories must keep the committed lockfile synchronized and the server import/start path free of mandatory external forum requests.

Check for updates runs while the hub is running. An offline machine keeps its installed revision; it cannot fetch a future commit while the hub is closed. Forum browser runtimes, credentials and optional HTML-solver services retain the requirements documented by their individual projects.
