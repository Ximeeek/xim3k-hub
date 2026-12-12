/** Real desktop integration. Usage: node scripts/desktop-smoke.mjs <hub.exe> [--install]. */
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { publicReport } from "./privacy.mjs";

const executable = process.argv[2];
if (!executable) throw new Error("Pass the compiled xim3k-hub executable.");
const doInstall = process.argv.includes("--install");
const managedRuntime = process.argv.includes("--managed-runtime");
const root = path.resolve(
  ".test-data",
  (managedRuntime ? "desktop smoke managed" : "desktop smoke") +
    (process.argv.includes("--fresh") ? ` ${Date.now()}` : ""),
);
await mkdir(root, { recursive: true });
await mkdir("artifacts", { recursive: true });
const env = { ...process.env, XIM3K_HUB_DATA_DIR: root };
if (managedRuntime) {
  for (const key of Object.keys(env))
    if (key.toLowerCase() === "path") delete env[key];
  env.PATH =
    process.platform === "win32"
      ? path.join(process.env.SystemRoot || "C:\\Windows", "System32")
      : "/usr/bin:/bin";
}
const expected = [
  "underc0de",
  "elhacker",
  "bugbounty-forum",
  "unknowncheats",
  "reddit",
  "stackoverflow",
  "nvd",
  "githubadvisories",
  "osvdev",
];
const evidence = {
  startedAt: new Date().toISOString(),
  executable: path.resolve(executable),
  dataRoot: root,
  realInstall: doInstall,
  managedRuntime,
  steps: [],
};

function run(args, timeout = 600_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(path.resolve(executable), ["--hub-cli", ...args], {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out: ${args[0]}`));
    }, timeout);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > 8_000_000) child.kill();
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-100_000);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0)
        return reject(new Error(`${args.join(" ")} exited ${code}: ${stderr}`));
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch {
        reject(
          new Error(
            `Non-JSON CLI output for ${args[0]}: ${stdout.slice(0, 1000)}; ${stderr}`,
          ),
        );
      }
    });
  });
}

async function step(name, work) {
  const start = Date.now();
  try {
    const result = await work();
    evidence.steps.push({
      name,
      passed: true,
      durationMs: Date.now() - start,
      result,
    });
    console.log(`PASS ${name} (${Date.now() - start} ms)`);
    return result;
  } catch (error) {
    evidence.steps.push({
      name,
      passed: false,
      durationMs: Date.now() - start,
      error: String(error),
    });
    throw error;
  }
}

async function stdioProbe(id) {
  const child = spawn(path.resolve(executable), ["--mcp", id], {
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const messages = [];
  let buffer = "",
    stderr = "";
  const pending = new Map();
  let exited = false;
  child.once("close", () => {
    exited = true;
  });
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-5000);
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    if (buffer.length > 8_000_000) {
      child.kill();
      return;
    }
    while (buffer.includes("\n")) {
      const end = buffer.indexOf("\n");
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      try {
        const value = JSON.parse(line);
        messages.push(value);
        const handler = pending.get(value.id);
        if (handler) {
          pending.delete(value.id);
          value.error
            ? handler.reject(new Error(JSON.stringify(value.error)))
            : handler.resolve(value.result);
        }
      } catch (error) {
        for (const waiter of pending.values())
          waiter.reject(new Error(`Invalid MCP stdout: ${line.slice(0, 300)}`));
      }
    }
  });
  const request = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout ${method}; ${stderr}`));
      }, 40_000);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  try {
    const initialized = await request(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "xim3k-hub-smoke", version: "0.1.0" },
    });
    assert.ok(initialized.protocolVersion);
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );
    const result = await request(2, "tools/list", {});
    assert.ok(
      Array.isArray(result.tools) && result.tools.length > 0,
      "A real MCP tool list must be returned.",
    );
    return {
      serverInfo: initialized.serverInfo,
      protocolVersion: initialized.protocolVersion,
      toolCount: result.tools.length,
      tools: result.tools.map((t) => t.name),
    };
  } finally {
    child.stdin.end();
    await Promise.race([
      new Promise((resolve) => child.once("close", resolve)),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    if (!exited) {
      if (process.platform === "win32")
        await new Promise((resolve) => {
          const killer = spawn(
            "taskkill",
            ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true, stdio: "ignore" },
          );
          killer.once("close", resolve);
          killer.once("error", resolve);
        });
      else child.kill();
    }
  }
}

try {
  await step("catalog contains exactly the nine admitted GitHub MCPs plus Roblox Studio", async () => {
    const value = await run(["dashboard"]);
    const github = value.catalog.filter((m) => m.source === "github");
    assert.deepEqual(github.map((m) => m.id).sort(), [...expected].sort());
    assert.ok(
      github.every((m) =>
        m.repository.startsWith("https://github.com/Ximeeek/"),
      ),
    );
    // Roblox Studio is a system source (already on disk), not a GitHub MCP.
    assert.deepEqual(
      value.catalog.filter((m) => m.source === "system").map((m) => m.id),
      ["roblox-studio"],
    );
    return { ids: value.catalog.map((m) => m.id), runtime: value.runtime };
  });
  await step("preferences persist across processes", async () => {
    await run(["preferences", JSON.stringify({ autoUpdate: false })]);
    assert.equal((await run(["dashboard"])).preferences.autoUpdate, false);
    return { autoUpdate: false };
  });
  await step(
    "unknown repositories and process-loader environment are rejected",
    async () => {
      await assert.rejects(run(["install", "../outside"]), /Unknown MCP/);
      await assert.rejects(
        run([
          "config",
          "reddit",
          JSON.stringify({ NODE_OPTIONS: "--inspect" }),
        ]),
        /Invalid environment setting/,
      );
      return { unknownIdRejected: true, loaderEnvironmentRejected: true };
    },
  );
  await step("GitHub refresh resolves immutable revisions", async () => {
    const value = await run(["refresh"]);
    assert.ok(
      value.catalog
        .filter((m) => m.source === "github")
        .every((m) => /^[a-f0-9]{40}$/.test(m.latestCommit)),
      "Every upstream branch must resolve to an exact commit.",
    );
    return value.catalog
      .filter((m) => m.source === "github")
      .map((m) => ({
        id: m.id,
        latestCommit: m.latestCommit,
        error: m.error,
      }));
  });
  if (doInstall) {
    for (const id of expected) {
      await step(`install ${id} from its real GitHub source`, async () => {
        const value = await run(["install", id]);
        const installed = value.catalog.find((m) => m.id === id);
        assert.ok(
          installed.installed &&
            installed.installedCommit &&
            installed.toolCount > 0,
        );
        if (managedRuntime)
          assert.equal(
            value.runtime.managed,
            true,
            "The clean-machine lane must use the managed Node download.",
          );
        return {
          id,
          version: installed.installedVersion,
          commit: installed.installedCommit,
          toolCount: installed.toolCount,
        };
      });
      await step(`stable launcher ${id} MCP initialize and tools/list`, () =>
        stdioProbe(id),
      );
    }
    await step("client configuration uses the stable executable", async () => {
      const value = await run(["client-config"]);
      const servers = Object.entries(value.mcpServers).filter(
        ([name]) => name !== "xim3k-roblox-studio",
      );
      assert.equal(servers.length, expected.length);
      for (const [, item] of servers) {
        assert.equal(path.resolve(item.command), path.resolve(executable));
        assert.ok(item.args.includes("--mcp"));
        assert.ok(!JSON.stringify(item).includes("node_modules"));
      }
      return value;
    });
    await step("saved MCP environment survives no-change update", async () => {
      await run([
        "config",
        "reddit",
        JSON.stringify({ REDDIT_HUB_SMOKE_SENTINEL: "preserve-me" }),
      ]);
      await run(["update", "reddit"]);
      const value = await run(["get-config", "reddit"]);
      assert.equal(value.REDDIT_HUB_SMOKE_SENTINEL, "preserve-me");
      return { preserved: true };
    });
  }
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  console.error(String(error));
  process.exitCode = 1;
} finally {
  evidence.finishedAt = new Date().toISOString();
  await writeFile(
    `artifacts/desktop-smoke${managedRuntime ? "-managed" : ""}.json`,
    JSON.stringify(publicReport(evidence), null, 2) + "\n",
  );
}
