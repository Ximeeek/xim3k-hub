/** Source/debug CLI, synthetic process generations and isolated client homes. */
import assert from "node:assert/strict";
import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { createUsageFixture } from "./mcp-usage-smoke.mjs";

const fixture = await createUsageFixture();
const runtime = path.join(fixture.clients, "runtime-processes.json");
const processGeneration = (pid, birth) => [{ pid, parentPid: 0, birth,
  exe: "C:/Program Files/WindowsApps/OpenAI.Codex_fixture/app/Codex.exe", window: true }];
const codex = async () => (await fixture.cli("clients")).clients.find(client => client.id === "codex");
const checks = [];
try {
  await writeFile(runtime, JSON.stringify(processGeneration(44001, 100)));
  const connected = await fixture.cli("connect-client", "codex", "reddit");
  assert.equal(connected.runtime.restartRequired, true);
  await writeFile(runtime, "[]");
  assert.equal((await codex()).runtime.restartRequired, false);
  await writeFile(runtime, JSON.stringify(processGeneration(44002, 200)));
  assert.equal((await codex()).runtime.restartRequired, false);
  checks.push("a new client generation clears an earlier connection reload");

  const disconnected = await fixture.cli("disconnect-client", "codex");
  assert.deepEqual(disconnected.removed, ["xim3k-reddit"]);
  assert.match(disconnected.message, /configuration removal does not stop calls/);
  const pending = await codex();
  assert.equal(pending.runtime.running, true);
  assert.equal(pending.runtime.restartRequired, true);
  assert.equal(pending.connected.length, 0);
  assert.equal(pending.autoSyncEnabled, false);
  assert.match(pending.runtime.message, /apply the MCP configuration changes/);
  assert.equal((await readFile(fixture.config, "utf8")).trim(), fixture.original.trim());
  assert.deepEqual(await readFile(fixture.peer), fixture.peerOriginal);
  checks.push("disconnect tracks reload for a running client while preserving unrelated configuration");

  await writeFile(runtime, "[]");
  assert.equal((await codex()).runtime.restartRequired, false);
  checks.push("the disconnected client restart clears its pending reload without reinstalling MCPs");
  const report = { passed: true, checks, nativeCli: true, syntheticRuntime: true,
    isolatedClientHomes: true, productionReleaseTouched: false, realClientRestarted: false };
  await writeFile("artifacts/app-update-runtime-smoke.json", JSON.stringify(report, null, 2) + "\n");
  for (const check of checks) console.log(`PASS ${check}`);
} finally {
  await fixture.cleanup();
}
