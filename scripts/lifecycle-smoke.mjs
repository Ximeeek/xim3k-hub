/** Controlled MCP fixtures exercise failure/rollback/removal without publishing GitHub changes. */
import { spawn } from "node:child_process";
import { mkdir, writeFile, readFile, access } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import { publicReport } from "./privacy.mjs";
import assert from "node:assert/strict";
const executable = path.resolve(
  process.argv[2] ||
    "src-tauri/target/x86_64-pc-windows-msvc/release/xim3k-hub.exe",
);
const root = path.resolve(".test-data", `lifecycle ${Date.now()}`);
const nodePath = path.resolve(
  ".test-data/desktop smoke managed/runtime/node/node.exe",
);
await access(nodePath);
await mkdir(root, { recursive: true });
const env = { ...process.env, XIM3K_HUB_DATA_DIR: root };
const id = "bugbounty-forum";
const oldCommit = "a".repeat(40),
  newCommit = "b".repeat(40);
const manifest = {
  schemaVersion: 1,
  id,
  name: "Fixture MCP",
  category: "hacking-mcp",
  runtime: { kind: "node", minimumMajor: 22 },
  install: {
    packageManager: "npm",
    frozenLockfile: true,
    buildScript: "build",
  },
  launch: { entrypoint: "dist/cli.js", args: ["serve"], env: {} },
  health: { minimumTools: 1 },
};
const revision = (commit) => ({
  commit,
  version: "1.0.0",
  installedAt: 1,
  toolCount: 1,
  nodePath,
  sourceSha256: "0".repeat(64),
  manifest,
});
const state = {
  schemaVersion: 1,
  preferences: { autoUpdate: true },
  installed: {
    [id]: {
      current: revision(newCommit),
      previous: revision(oldCommit),
      blocked_commit: null,
    },
  },
  latest: { [id]: { commit: newCommit, etag: null } },
  errors: {},
  activity: [],
  lastChecked: null,
};
const fixture = `const readline=require('node:readline');
const input=readline.createInterface({input:process.stdin});
input.on('line',line=>{ const m=JSON.parse(line); if(m.id==null)return; const result=m.method==='initialize'?{protocolVersion:'2024-11-05',serverInfo:{name:'fixture',version:'1.0.0'},capabilities:{tools:{}}}:{tools:[{name:'fixture_read',description:'Fixture only',inputSchema:{type:'object',properties:{}}}]}; const reply=()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n'); if(m.method==='tools/call')setTimeout(reply,1500);else reply(); });
input.on('close',()=>process.exit(0));
`;
for (const commit of [oldCommit, newCommit]) {
  const directory = path.join(root, "packages", id, commit);
  await mkdir(path.join(directory, "dist"), { recursive: true });
  await writeFile(
    path.join(directory, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  await writeFile(path.join(directory, "dist/cli.js"), fixture);
  await writeFile(
    path.join(directory, ".hub-revision.json"),
    JSON.stringify(revision(commit)),
  );
}
await mkdir(path.join(root, "data", id), { recursive: true });
const marker = path.join(root, "data", id, "user-data.txt");
await writeFile(marker, "keep this user data");
await writeFile(path.join(root, "state.json"), JSON.stringify(state));
function command(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--hub-cli", ...args], {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "",
      err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timeout ${args[0]}`));
    }, 60_000);
    child.stdout.on("data", (data) => {
      out += data;
    });
    child.stderr.on("data", (data) => {
      err += data;
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err));
    });
  });
}
const result = {
  testedAt: new Date().toISOString(),
  fixture: true,
  dataRoot: root,
  checks: [],
};
let live;
async function check(name, work) {
  await work();
  result.checks.push(name);
  console.log(`PASS ${name}`);
}
try {
  await check(
    "rollback verifies and activates the prior revision",
    async () => {
      const value = await command(["rollback", id]);
      assert.equal(
        value.catalog.find((m) => m.id === id).installedCommit,
        oldCommit,
      );
      const saved = JSON.parse(
        await readFile(path.join(root, "state.json"), "utf8"),
      );
      assert.equal(saved.installed[id].blocked_commit, newCommit);
      assert.equal(saved.preferences.autoUpdate, true);
    },
  );
  await check("saved configuration is encrypted and durable", async () => {
    await command([
      "config",
      id,
      JSON.stringify({ BBF_HUB_TEST_SECRET: "synthetic-test-secret" }),
    ]);
    const bytes = await readFile(
      path.join(root, "config", id + ".json"),
      "utf8",
    );
    assert.ok(!bytes.includes("synthetic-test-secret"));
    assert.equal(
      (await command(["get-config", id])).BBF_HUB_TEST_SECRET,
      "synthetic-test-secret",
    );
  });
  await check(
    "corrupt rollback target cannot replace a working revision",
    async () => {
      await writeFile(
        path.join(root, "packages", id, newCommit, "dist/cli.js"),
        "process.stdout.write('invalid-protocol\\n'); process.exit(0);",
      );
      await assert.rejects(command(["rollback", id]), /MCP/);
      const value = await command(["dashboard"]);
      assert.equal(
        value.catalog.find((m) => m.id === id).installedCommit,
        oldCommit,
      );
      assert.equal((await command(["probe", id])).toolCount, 1);
    },
  );
  await check(
    "uninstall protects an unfinished stable-launcher request",
    async () => {
      live = spawn(executable, ["--mcp", id], {
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const reply = once(live.stdout, "data");
      live.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "fixture-client", version: "1.0.0" },
          },
        }) + "\n",
      );
      let startTimer;
      try {
        await Promise.race([
          reply,
          new Promise((_, reject) => {
            startTimer = setTimeout(
              () => reject(new Error("Fixture MCP did not start")),
              8000,
            );
          }),
        ]);
      } finally {
        clearTimeout(startTimer);
      }
      const completed = once(live.stdout, "data");
      live.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "fixture_read", arguments: {} } }) + "\n");
      const deadline = Date.now() + 5000;
      while (true) {
        const usage = (await command(["usage"])).find((m) => m.id === id);
        if (usage.sessions.some((session) => session.activeRequests > 0)) break;
        assert.ok(Date.now() < deadline, "Fixture request must become active.");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await assert.rejects(
        command(["uninstall", id]),
        /unfinished request/i,
      );
      assert.equal(
        (await command(["dashboard"])).catalog.find((m) => m.id === id)
          .installedCommit,
        oldCommit,
      );
      await completed;
      const ended = once(live, "close");
      live.stdin.end();
      await ended;
      live = null;
    },
  );
  await check(
    "uninstall preserves user data and saved configuration",
    async () => {
      const value = await command(["uninstall", id]);
      assert.equal(value.catalog.find((m) => m.id === id).installed, false);
      assert.equal(await readFile(marker, "utf8"), "keep this user data");
      assert.equal(
        (await command(["get-config", id])).BBF_HUB_TEST_SECRET,
        "synthetic-test-secret",
      );
      assert.equal(
        Object.keys((await command(["client-config"])).mcpServers).filter(name => name !== "xim3k-roblox-studio").length,
        0,
      );
    },
  );
  await check(
    "damaged state is explicit and leaves user data intact",
    async () => {
      await writeFile(path.join(root, "state.json"), "{bad json");
      await assert.rejects(command(["dashboard"]), /damaged/);
      assert.equal(await readFile(marker, "utf8"), "keep this user data");
    },
  );
  result.passed = true;
} catch (error) {
  result.passed = false;
  result.error = String(error);
  console.error(String(error));
  process.exitCode = 1;
} finally {
  if (live) live.stdin.end();
  await mkdir("artifacts", { recursive: true });
  await writeFile(
    "artifacts/lifecycle-smoke.json",
    JSON.stringify(publicReport(result), null, 2) + "\n",
  );
}
