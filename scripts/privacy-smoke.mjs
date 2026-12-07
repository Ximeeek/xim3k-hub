/** Privacy regression checks against the packaged executable; synthetic data only. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { publicReport } from "./privacy.mjs";

const executable = path.resolve(process.argv[2] || "src-tauri/target/x86_64-pc-windows-msvc/release/xim3k-hub.exe");
await mkdir(".test-data", { recursive: true });
const root = await mkdtemp(path.resolve(".test-data/privacy-smoke-"));
const run = promisify(execFile);
async function cli(...args) {
  const { stdout } = await run(executable, ["--hub-cli", ...args], {
    env: { ...process.env, XIM3K_HUB_DATA_DIR: root }, windowsHide: true, timeout: 15000,
  });
  return JSON.parse(stdout.trim());
}
const checks = [];
const canary = "synthetic-privacy-canary-" + Date.now();
await cli("config", "reddit", JSON.stringify({ REDDIT_ACCESS_TOKEN: canary }));
const saved = await readFile(path.join(root, "config/reddit.json"), "utf8");
assert.ok(!saved.includes(canary));
assert.equal((await cli("get-config", "reddit")).REDDIT_ACCESS_TOKEN, canary);
checks.push("DPAPI storage hides the canary while explicit local settings access still works");

const stateFile = path.join(root, "state.json");
const state = JSON.parse(await readFile(stateFile, "utf8"));
state.errors.reddit = `Installation process failed (exit code: 7). ${canary}`;
state.activity.push({ id: "fixture", timestamp: 0, kind: "error", message: state.errors.reddit, mcpId: "reddit" });
await writeFile(stateFile, JSON.stringify(state));
const dashboard = await cli("dashboard");
assert.ok(!JSON.stringify(dashboard).includes(canary));
checks.push("dashboard suppresses legacy child output in errors and activity");

const diagnostics = await cli("diagnostics");
assert.equal(diagnostics.pathsRedacted, true);
assert.equal(diagnostics.secretsIncluded, false);
assert.ok(!JSON.stringify(diagnostics).includes(canary));
assert.ok(!JSON.stringify(diagnostics).includes(root));
assert.ok(!("dataDirectory" in diagnostics));
assert.ok(!("path" in diagnostics.runtime));
checks.push("shareable diagnostics contain neither local locations nor saved settings");

await cli("preferences", JSON.stringify({ autoUpdate: false }));
assert.ok(!(await readFile(stateFile, "utf8")).includes(canary));
checks.push("normal state save removes previously persisted child output");
await mkdir("artifacts", { recursive: true });
await writeFile("artifacts/privacy-smoke.json", JSON.stringify(publicReport({ testedAt: new Date().toISOString(), appVersion: diagnostics.hubVersion, passed: true, checks }), null, 2) + "\n");
for (const check of checks) console.log(`PASS ${check}`);
