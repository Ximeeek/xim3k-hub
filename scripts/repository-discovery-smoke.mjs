/** Public source reads in an isolated debug CLI. Never starts a GUI or installs MCPs. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const run = promisify(execFile);
const executable = path.resolve("src-tauri/target/x86_64-pc-windows-msvc/debug/xim3k-hub.exe");
const parent = path.resolve(".test-data");
await mkdir(parent, { recursive: true });
const root = await mkdtemp(path.join(parent, "repository-check-"));
const data = path.join(root, "hub");
const report = { passed: false, sourceDebugCli: true, isolatedStorage: true,
  productionApplicationTouched: false, mcpPackagesInstalled: false, checks: [] };
const env = { ...process.env, XIM3K_HUB_DATA_DIR: data, XIM3K_HUB_CLIENTS_ROOT: path.join(root, "clients") };
const cli = async (action) => JSON.parse((await run(executable, ["--hub-cli", action], {
  env, windowsHide: true, timeout: 120_000, maxBuffer: 1024 * 1024,
})).stdout);
try {
  await mkdir(data, { recursive: true });
  await writeFile(path.join(data, "state.json"), JSON.stringify({ schemaVersion: 1,
    preferences: { autoUpdate: false }, installed: {}, latest: {},
    errors: { underc0de: "GitHub API rate limit reached. Try again later; installed servers keep working.",
      reddit: "A package health check failed." }, activity: [], lastChecked: null }));
  const first = await cli("refresh");
  first.catalog = first.catalog.filter(item => item.source !== "system");
  assert.equal(first.catalog.length, 9);
  assert.equal(first.activity[0].message, "Checked 9 of 9 repositories for updates.");
  assert.equal(first.activity[0].kind, "check");
  assert.equal(first.catalog.find(item => item.id === "underc0de").error, null);
  assert.equal(first.catalog.find(item => item.id === "reddit").error, "A package health check failed.");
  assert.ok(first.catalog.every(item => /^[a-f0-9]{40}$/.test(item.latestCommit)));
  assert.ok(first.catalog.every(item => !item.installed));
  report.checks.push("all nine public repositories resolve, legacy rate-limit error clears, package errors survive");
  const cache = path.join(data, "repository-cache");
  const files = (await readdir(cache)).sort();
  assert.equal(files.length, 9);
  assert.ok(!files.includes("api-cooldown.json"));
  const before = await Promise.all(files.map(file => readFile(path.join(cache, file), "utf8")));
  assert.ok(before.every(text => JSON.parse(text).revision.etag === null));
  report.checks.push("all metadata came from Git without REST fallback");
  for (let reopen = 0; reopen < 3; reopen++) {
    const next = await cli("refresh");
    next.catalog = next.catalog.filter(item => item.source !== "system");
    assert.deepEqual(next.catalog.map(item => item.latestCommit), first.catalog.map(item => item.latestCommit));
    assert.deepEqual(await Promise.all(files.map(file => readFile(path.join(cache, file), "utf8"))), before);
  }
  const state = JSON.parse(await readFile(path.join(data, "state.json"), "utf8"));
  assert.deepEqual(state.sourceErrors, {});
  assert.deepEqual(state.installed, {});
  report.checks.push("three new CLI processes reuse identical persisted metadata without extra cache files");
  report.passed = true;
  await mkdir("artifacts", { recursive: true });
  await writeFile("artifacts/repository-discovery-smoke.json", JSON.stringify(report, null, 2) + "\n");
  for (const check of report.checks) console.log(`PASS ${check}`);
} finally {
  assert.equal(path.dirname(path.resolve(root)), parent, "Cleanup must remain inside the test directory");
  await rm(root, { recursive: true, force: true });
}
