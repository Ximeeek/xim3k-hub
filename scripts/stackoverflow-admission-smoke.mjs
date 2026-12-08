/** Real Stack Overflow install/launcher test, isolated from all personal client settings. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { publicReport } from "./privacy.mjs";

const executable = path.resolve(process.argv[2] || "src-tauri/target/x86_64-pc-windows-msvc/debug/xim3k-hub.exe");
await mkdir(".test-data", { recursive: true });
await mkdir("artifacts", { recursive: true });
const root = await mkdtemp(path.resolve(".test-data/stackoverflow-admission-"));
const env = { ...process.env, XIM3K_HUB_DATA_DIR: path.join(root, "hub"), XIM3K_HUB_CLIENTS_ROOT: root };
for (const key of Object.keys(env)) if (key.startsWith("STACKOVERFLOW_") || key === "NODE_OPTIONS") delete env[key];
const report = { testedAt: new Date().toISOString(), checks: [] };
const configPath = path.join(root, "Home/.codex/config.toml");
await mkdir(path.dirname(configPath), { recursive: true });
await writeFile(configPath, 'model = "synthetic-preserve-me"\n');

async function run(action, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--hub-cli", action, ...args], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Timed out: ${action}`)); }, 600_000);
    child.stdout.on("data", chunk => { stdout += chunk; if (stdout.length > 8_000_000) child.kill(); });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-5000); });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`${action} failed: ${stderr}`));
      try { resolve(JSON.parse(stdout.trim())); } catch { reject(new Error(`Invalid JSON: ${action}`)); }
    });
  });
}
async function check(name, task) {
  const result = await task();
  report.checks.push({ name, result });
  console.log(`PASS ${name}`);
}
async function launcherProbe() {
  const child = spawn(executable, ["--mcp", "stackoverflow"], { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let buffer = "", sequence = 0;
  const closed = new Promise(resolve => child.once("close", resolve));
  child.stderr.on("data", () => {});
  const fail = error => { for (const waiter of pending.values()) waiter.reject(error); pending.clear(); };
  child.on("error", fail);
  child.on("close", () => fail(new Error("MCP closed during request")));
  child.stdout.on("data", chunk => {
    buffer += chunk;
    if (buffer.length > 8_000_000) return fail(new Error("MCP output budget exceeded"));
    while (buffer.includes("\n")) {
      const end = buffer.indexOf("\n"), line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      try {
        const value = JSON.parse(line), waiter = pending.get(value.id);
        if (waiter) { pending.delete(value.id); value.error ? waiter.reject(new Error("MCP protocol error")) : waiter.resolve(value.result); }
      } catch { fail(new Error("MCP stdout contained non-JSON text")); }
    }
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}`)); }, 45_000);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    const initialized = await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "hub-admission-smoke", version: "1.0.0" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const listed = await request("tools/list", {});
    assert.ok(listed.tools.length >= 10);
    const local = await request("tools/call", { name: "source_status", arguments: {} });
    assert.notEqual(local.isError, true);
    return { server: initialized.serverInfo, toolCount: listed.tools.length, localStatusPassed: true };
  } finally {
    child.stdin.end();
    await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 3000))]);
    if (child.exitCode === null) child.kill();
  }
}
try {
  await check("development metadata and isolated empty enrollment", async () => {
    const dashboard = await run("dashboard"), source = dashboard.catalog.find(m => m.id === "stackoverflow");
    assert.equal(source.maturity, "development");
    assert.equal(source.repository, "https://github.com/Ximeeek/stackoverflow-mcp");
    assert.ok(source.configFields.every(field => field.key.startsWith("STACKOVERFLOW_")));
    await run("connect-client", "codex");
    return { maturity: source.maturity };
  });
  await check("real immutable source install and guided setup admission", async () => {
    const dashboard = await run("install", "stackoverflow"), source = dashboard.catalog.find(m => m.id === "stackoverflow");
    assert.equal(source.installed, true);
    assert.match(source.installedCommit, /^[a-f0-9]{40}$/);
    assert.ok(source.toolCount >= 10);
    assert.deepEqual(source.setup.profiles.map(profile => profile.id), ["autonomous", "external-local-helper", "http-only"]);
    const config = await readFile(configPath, "utf8");
    assert.match(config, /synthetic-preserve-me/);
    assert.match(config, /xim3k-stackoverflow/);
    assert.match(config, /--mcp/);
    return { version: source.installedVersion, commit: source.installedCommit, toolCount: source.toolCount, profiles: source.setup.profiles.map(profile => profile.id) };
  });
  await check("stable hub stdio launcher and credential-free local status", launcherProbe);
  await check("unchanged update preserves settings and synthetic client configuration", async () => {
    await run("config", "stackoverflow", JSON.stringify({ STACKOVERFLOW_TRANSPORT: "http", STACKOVERFLOW_SOLVER_AUTO_START: "false" }));
    const before = await readFile(configPath, "utf8");
    await run("update", "stackoverflow");
    const saved = await run("get-config", "stackoverflow");
    assert.equal(saved.STACKOVERFLOW_TRANSPORT, "http");
    assert.equal(saved.STACKOVERFLOW_SOLVER_AUTO_START, "false");
    assert.equal(await readFile(configPath, "utf8"), before);
    return { settingsPreserved: true };
  });
  await check("uninstall and reinstall retain settings and unrelated client data", async () => {
    await run("uninstall", "stackoverflow");
    assert.equal((await run("dashboard")).catalog.find(m => m.id === "stackoverflow").installed, false);
    assert.match(await readFile(configPath, "utf8"), /synthetic-preserve-me/);
    await run("install", "stackoverflow");
    assert.equal((await run("get-config", "stackoverflow")).STACKOVERFLOW_TRANSPORT, "http");
    await run("disconnect-client", "codex");
    const final = await readFile(configPath, "utf8");
    assert.match(final, /synthetic-preserve-me/);
    assert.doesNotMatch(final, /xim3k-stackoverflow/);
    return { reinstalled: true, unrelatedConfigPreserved: true };
  });
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = String(error);
  console.error(String(error));
  process.exitCode = 1;
} finally {
  await writeFile("artifacts/stackoverflow-admission-smoke.json", JSON.stringify(publicReport(report), null, 2) + "\n");
}
