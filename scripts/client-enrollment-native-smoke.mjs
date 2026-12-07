/** Actual source/debug CLI + concurrent public-source MCP installs.
 * Client configuration homes and process observations are isolated fixtures.
 * No installed release, real client process, or personal config is modified.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { publicReport, publicText } from "./privacy.mjs";

const executable = path.resolve(process.argv[2] || "src-tauri/target/x86_64-pc-windows-msvc/debug/xim3k-hub.exe");
assert.ok(executable.toLowerCase().includes(`${path.sep}debug${path.sep}`), "Only a source-built debug executable may run this test.");
await access(executable);
await mkdir(".test-data", { recursive: true });
await mkdir("artifacts", { recursive: true });
const root = await mkdtemp(path.resolve(".test-data/client-enrollment-native-"));
const hub = path.join(root, "hub");
const clients = path.join(root, "clients");
const env = { ...process.env, XIM3K_HUB_DATA_DIR: hub, XIM3K_HUB_CLIENTS_ROOT: clients };
const hash = async (file) => createHash("sha256").update(await readFile(file)).digest("hex");
const protectedFiles = [
  ["installedRelease", path.resolve("../realse/xim3k-hub/App/xim3k-hub.exe")],
  ["publishedInstaller", path.resolve("artifacts/release-v0.5.2/xim3k-hub_0.5.2_x64-setup.exe")],
  ["personalCodexConfig", path.join(process.env.USERPROFILE || "", ".codex/config.toml")],
];
const protectedBefore = new Map(await Promise.all(protectedFiles.map(async ([name, file]) => [name, await hash(file).catch(() => null)])));
const report = {
  testedAt: new Date().toISOString(), sourceDebugBuild: true, mockedIpc: false,
  realPublicSourceInstallations: true, freshEmptyHub: true, isolatedClientHomes: true,
  syntheticRuntimeProcesses: true, realAiClientRestartAttempted: false,
  releaseLaunched: false, root, checks: [], installations: [], protectedFiles: [],
};
const active = new Set();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function cli(action, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--hub-cli", action, ...args], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    active.add(child);
    let out = "", err = "", timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; child.kill(); }, action === "install" ? 300_000 : 30_000);
    child.stdout.on("data", (chunk) => { out += chunk; if (out.length > 8_000_000) child.kill(); });
    child.stderr.on("data", (chunk) => { err = (err + chunk).slice(-100_000); });
    child.once("error", (error) => { clearTimeout(timeout); active.delete(child); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timeout); active.delete(child);
      if (timedOut) return reject(new Error(`Native ${action} exceeded its bounded test deadline.`));
      if (code !== 0) return reject(new Error(`${action} ${args[0] || ""} exited ${code}: ${publicText(err.trim())}`));
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`Invalid native JSON response: ${action}`)); }
    });
  });
}
async function put(relative, bytes) {
  const file = path.join(clients, relative);
  await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, bytes); return file;
}
async function exists(file) { try { await access(file); return true; } catch { return false; } }
async function check(name, work) { await work(); report.checks.push(name); console.log(`PASS ${name}`); }
async function scan() { return (await cli("clients")).clients; }
const one = (all, id) => { const client = all.find((item) => item.id === id); assert.ok(client, id); return client; };
const codexOriginal = "# exact personal layout\r\nmodel='personal-model' # spacing stays\r\n[mcp_servers.original]\r\ncommand='personal-wrapper'\r\n";
const claudeOriginal = '{\r\n  "theme":"personal-theme",\r\n  "mcpServers":{"original":{"command":"personal-wrapper"}}\r\n}\r\n';
const codex = await put("Home/.codex/config.toml", codexOriginal);
const claude = await put("Home/.claude.json", claudeOriginal);
const cursor = path.join(clients, "Home/.cursor/mcp.json");
await mkdir(path.dirname(cursor), { recursive: true });
await writeFile(path.join(clients, "runtime-processes.json"), JSON.stringify([
  { pid: 44001, parentPid: 0, birth: 100, exe: "C:/Program Files/WindowsApps/OpenAI.Codex_fixture/app/Codex.exe", window: true },
]));
let failure;
try {
  await cli("preferences", JSON.stringify({ autoUpdate: false }));
  await check("fresh hub has no installed MCPs and detected clients can connect", async () => {
    const dashboard = await cli("dashboard"); assert.equal(dashboard.catalog.filter((item) => item.installed).length, 0);
    const all = await scan();
    for (const id of ["codex", "claude-code", "cursor"]) {
      const client = one(all, id); assert.equal(client.detected, true); assert.equal(client.canConnect, true); assert.equal(client.autoSyncEnabled, false);
    }
    assert.equal(one(all, "codex").runtime.running, true);
    assert.equal(one(all, "claude-code").runtime.running, false);
  });
  await check("empty-library Connect persists consent without client writes or restart", async () => {
    for (const id of ["codex", "claude-code", "cursor"]) {
      const result = await cli("connect-client", id);
      assert.deepEqual(result.added, []); assert.equal(result.operationId, null); assert.equal(result.runtime.restartRequired, false);
    }
    assert.equal(await readFile(codex, "utf8"), codexOriginal);
    assert.equal(await readFile(claude, "utf8"), claudeOriginal);
    assert.equal(await exists(cursor), false);
    const all = await scan();
    for (const id of ["codex", "claude-code", "cursor"]) { assert.equal(one(all, id).autoSyncEnabled, true); assert.equal(one(all, id).disconnectAvailable, true); }
    const receipt = await readFile(path.join(hub, "client-connections/codex/enrollment.json"));
    await cli("connect-client", "codex");
    assert.deepEqual(await readFile(path.join(hub, "client-connections/codex/enrollment.json")), receipt);
  });
  await check("disconnect before first MCP is safe and explicit reconnect can resume absent configuration", async () => {
    const off = await cli("disconnect-client", "cursor"); assert.deepEqual(off.removed, []);
    assert.equal(await exists(cursor), false); assert.equal(one(await scan(), "cursor").autoSyncEnabled, false);
    await cli("connect-client", "cursor"); assert.equal(await exists(cursor), false);
    assert.equal(one(await scan(), "cursor").autoSyncEnabled, true);
    await writeFile(codex, codexOriginal.replace("personal-model", "externally-edited-model"));
    await writeFile(claude, claudeOriginal.replace("personal-theme", "externally-edited-theme"));
  });
  await check("two actual public-source MCP installs overlap and activate successfully", async () => {
    const started = Date.now();
    const installs = ["elhacker", "bugbounty-forum"].map(async (id) => {
      const installStarted = Date.now();
      try {
        const dashboard = await cli("install", id);
        const entry = dashboard.catalog.find((item) => item.id === id);
        assert.ok(entry?.installed); assert.match(entry.installedCommit, /^[a-f0-9]{40}$/i); assert.ok(entry.toolCount > 0);
        report.installations.push({ id, status: "activated", commit: entry.installedCommit, version: entry.installedVersion, toolCount: entry.toolCount, startedAfterMs: installStarted - started, elapsedMs: Date.now() - installStarted });
      } catch (error) {
        report.installations.push({ id, status: "failed", failure: publicText(error.message), elapsedMs: Date.now() - installStarted });
        throw error;
      }
    });
    const outcomes = await Promise.allSettled(installs);
    const failed = outcomes.filter((item) => item.status === "rejected");
    assert.equal(failed.length, 0, "Public-source installation failed; see report.installations for explicit external/native outcome.");
    const [first, second] = report.installations;
    const overlapMs = Math.min(first.startedAfterMs + first.elapsedMs, second.startedAfterMs + second.elapsedMs)
      - Math.max(first.startedAfterMs, second.startedAfterMs);
    report.concurrentInstallOverlapMs = Math.max(0, overlapMs);
    assert.ok(report.concurrentInstallOverlapMs > 0, "The two independently started native installations did not overlap.");
  });
  await check("both new MCPs auto-connect without repeat Connect and preserve unrelated edits", async () => {
    const all = await scan();
    for (const id of ["codex", "claude-code", "cursor"]) {
      const client = one(all, id);
      assert.deepEqual([...client.connected].sort(), ["xim3k-bugbounty-forum", "xim3k-elhacker"]);
      assert.equal(client.autoSyncEnabled, true); assert.deepEqual(client.added, []);
    }
    const codexText = await readFile(codex, "utf8");
    assert.ok(codexText.startsWith(codexOriginal.replace("personal-model", "externally-edited-model")));
    const claudeValue = JSON.parse(await readFile(claude, "utf8"));
    assert.equal(claudeValue.theme, "externally-edited-theme"); assert.equal(claudeValue.mcpServers.original.command, "personal-wrapper");
    assert.equal(JSON.parse(await readFile(cursor, "utf8")).mcpServers["xim3k-elhacker"].command, executable);
    assert.equal(one(all, "codex").runtime.restartRequired, true);
    assert.equal(one(all, "codex").runtime.running, true);
    assert.equal(one(all, "claude-code").runtime.restartRequired, false);
    const activity = (await cli("dashboard")).activity.filter((item) => item.kind === "client-sync");
    assert.equal(activity.length, 6);
  });
  await check("safe full disconnect retires auto-enrollment and leaves other clients unchanged", async () => {
    const peerBytes = await readFile(claude); const cursorBytes = await readFile(cursor);
    const result = await cli("disconnect-client", "codex");
    assert.deepEqual([...result.removed].sort(), ["xim3k-bugbounty-forum", "xim3k-elhacker"]); assert.deepEqual(result.retained, []);
    const after = await readFile(codex, "utf8");
    assert.ok(after.includes("externally-edited-model")); assert.ok(after.includes("command='personal-wrapper'")); assert.doesNotMatch(after, /xim3k-(elhacker|bugbounty-forum)/);
    assert.deepEqual(await readFile(claude), peerBytes); assert.deepEqual(await readFile(cursor), cursorBytes);
    assert.equal(one(await scan(), "codex").autoSyncEnabled, false);
    const beforeRepeat = await readFile(codex); await cli("disconnect-client", "codex"); assert.deepEqual(await readFile(codex), beforeRepeat);
  });
} catch (error) { failure = error; report.failure = publicText(error.message); }
finally {
  for (const child of active) child.kill();
  for (const [name, file] of protectedFiles) {
    const before = protectedBefore.get(name); const after = await hash(file).catch(() => null);
    report.protectedFiles.push({ name, present: before !== null, before, after, unchanged: before === after });
    if (before !== after) failure ||= new Error(`Protected ${name} unexpectedly changed.`);
  }
  report.passed = !failure; report.finishedAt = new Date().toISOString();
  await writeFile("artifacts/client-enrollment-native-smoke.json", JSON.stringify(publicReport(report), null, 2));
}
if (failure) { console.error(publicText(failure.message)); process.exitCode = 1; }
else console.log(`Passed ${report.checks.length} native enrollment scenarios with two real public-source MCP installations.`);
