# MCP compatibility and update contract

The current curated catalog manages these GitHub repositories on their `main`
branches. The collection can grow through a reviewed catalog change and a new
hub release; repositories are not discovered merely by adding a manifest.
For the full authoring and admission workflow, see
[Adding and maintaining an MCP](ADDING-MCPS.md), including a complete Stack Overflow
example.

| Stable ID         | Repository                    | Initial launch           |
| ----------------- | ----------------------------- | ------------------------ |
| `underc0de`       | `Ximeeek/underc0de-mcp`       | `node dist/cli.js serve` |
| `elhacker`        | `Ximeeek/elhacker-mcp`        | `node dist/cli.js serve` |
| `bugbounty-forum` | `Ximeeek/bugbounty-forum-mcp` | `node dist/cli.js serve` |
| `unknowncheats`   | `Ximeeek/unknowcheats-mcp`    | `node dist/cli.js serve` |
| `reddit`          | `Ximeeek/reddit-hacking-mcp`  | `node dist/bin.js`       |

Each repository carries `xim3k-hub.json` and `HUB-COMPATIBILITY.md`. The manifest version is independent of the package version. This permits a new package version, dependency change, tool addition, or launch-path change to reach the hub without embedding a new package recipe in the application, provided the manifest still follows the supported schema.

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

## Activation rules

The hub resolves a branch to an exact commit, downloads that immutable revision, checks the manifest, installs locked dependencies, builds the package and performs an MCP `initialize` / `notifications/initialized` / `tools/list` exchange. Only a candidate that passes these checks can replace the active pointer. A previous working revision is retained for rollback. An MCP process already launched from a revision continues to use that revision.

Mutable data lives outside revision folders: `UC_DATA_DIR`, `UNDERC0DE_DATA_DIR`, and `REDDIT_LOCAL_ARCHIVE_DB` are assigned durable locations. The launcher uses a durable working directory. Client configuration points to `xim3k-hub --mcp <stable-id>`; it does not embed a commit folder.

When an older repository revision has no manifest, the hub can use its built-in launch recipe for these five known projects. A present but malformed or unsupported manifest is an error, never a reason to silently fall back.

## Compatibility boundary

No installer can guarantee that arbitrary future source changes preserve behavior. Schema validation and a startup handshake check installability and MCP startup, not every tool's semantics or availability of the public source. Breaking protocol, runtime, required credentials, data migrations or manifest-schema changes require a coordinated hub update. Repositories must keep the committed lockfile synchronized and the server import/start path free of mandatory external forum requests.

Check for updates runs while the hub is running. An offline machine keeps its installed revision; it cannot fetch a future commit while the hub is closed. Forum browser runtimes, credentials and optional HTML-solver services retain the requirements documented by their individual projects.
