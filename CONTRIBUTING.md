# Contributing to xim3k hub

Thanks for your interest in improving xim3k hub. Contributions to the desktop
application, its documentation, and its curated MCP integrations are welcome.
This guide describes the repository's current development and review workflow.

## What to work on

Useful contributions include reproducible bug fixes, accessibility and usability
improvements, tests, clearer documentation, and compatibility fixes for supported
AI clients or MCP sources.

For substantial changes, open a GitHub issue first. Describe the
problem, the behavior you propose, and any compatibility or migration impact.
This helps avoid spending time on a change that conflicts with the project's
curated catalog or security boundaries. Small documentation fixes and focused
bug fixes can be submitted directly as pull requests.

The MCP catalog is deliberately curated. A new source is not admitted merely by
adding a repository or manifest: it needs a coordinated hub catalog change,
compatibility review, tests, and a desktop release. Read
[`docs/ADDING-MCPS.md`](docs/ADDING-MCPS.md) and
[`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) before proposing an integration
or changing the source contract.

## Report a bug

Use the repository's GitHub issue tracker. Include the application version,
Windows version, steps to reproduce, expected behavior, actual behavior, and
relevant error text. For intermittent problems, note how often they occur and
whether restarting the hub or AI client changes the result.

Remove personal information before sharing logs or screenshots. Do not attach
API keys, OAuth tokens, passwords, cookies, private client configuration files,
or unredacted local file paths. If a report may expose a security vulnerability,
do not publish exploit details in a public issue. Use GitHub's private
vulnerability reporting for this repository if it is enabled; otherwise contact
the maintainers privately through the project on GitHub.

## Set up a development environment

The application currently targets Windows. You will need:

- Node.js 24 recommended to match CI. On Node 22 use at least 22.12.
- Git on PATH and network access for the first LibreChat build.
- Rust stable and the Tauri 2 prerequisites.
- Visual Studio C++ Build Tools and WebView2 on Windows.

See the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for
platform setup details. From a clone of this repository, install the locked
JavaScript dependencies and run the desktop application:

```powershell
npm ci
npm run desktop
```

For frontend-only work, start the Vite development server with `npm run dev`.
The browser preview does not provide the native desktop installation flow and
must not be used to claim that an MCP installation succeeded.

## Run checks

Run the checks relevant to your change. The following commands match the main
Windows CI workflow:

```powershell
node scripts/check-doc-links.mjs
npm run check:privacy
npm run test:privacy
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run desktop:build -- --config src-tauri/tauri.ci.conf.json
```

Default Windows bundles go to `src-tauri/target/x86_64-pc-windows-msvc/release/bundle`.
The desktop build command runs the project's publication checks as well as the
CI-configured Tauri build. A direct `cargo build` or `tauri build` does not
replace that check. CI runs on Windows with Node.js 24 and also runs `npm ci`
before these checks.

For interface changes, run the desktop app and verify the affected view at a
representative window size. Include before-and-after screenshots in the pull
request when they make a visual change easier to review. For client-configuration
or MCP lifecycle changes, exercise the relevant success, failure, cancellation,
and recovery paths where practical.

The real-install smoke test is optional and should only be used when a change
needs verification against actual catalog packages. It downloads allowlisted
MCP source revisions and uses a separate data directory:

```powershell
node scripts/desktop-smoke.mjs src-tauri/target/x86_64-pc-windows-msvc/release/xim3k-hub.exe --install
```

Results go to `artifacts/desktop-smoke.json`. This test performs MCP discovery; it does not run the sources' research tools or
change external accounts. Do not include credentials or private user data in
test fixtures.

## Make a focused change

Create a branch for your work and keep each change focused on one problem. Follow
the conventions in the files you edit; the repository does not currently enforce
a separate formatter, linter, or commit-message format. Add or update tests when
behavior changes, and update the relevant documentation when commands, limits,
compatibility, or user-visible behavior changes.

Avoid unrelated formatting or generated build output. Do not commit local
configuration, credentials, signing material, downloaded MCP packages, or
machine-specific paths. Keep privacy checks passing and preserve unrelated AI
client settings when changing connection behavior.

## Open a pull request

Open a pull request against `main`. Explain the user-visible problem and the
resulting behavior, link any related issue, and include:

- Docs affected: README / canonical guide / N/A
- A concise description of the change and its scope.
- Relevant test commands and their results; call out checks you could not run.
- Screenshots for meaningful visual changes.
- Notes about compatibility, migrations, or user configuration when applicable.

Before requesting review, confirm that the change is focused, documentation is
current, no secrets or local paths were added, and the GitHub checks pass. Keep
the pull request up to date if review identifies a problem. Maintainers review
changes for correctness, privacy, compatibility, and fit with the curated
catalog; opening a pull request does not guarantee acceptance.

## Releases

Application releases and signed update artifacts are maintainer-operated. Do not
add, request, or copy signing keys or release credentials into the repository.
Coordinate version changes and release-specific work with a maintainer. The
release workflow requires an existing version-matching tag and must not replace
artifacts for a published release. See [`docs/APP-UPDATES.md`](docs/APP-UPDATES.md) for the current release process.
