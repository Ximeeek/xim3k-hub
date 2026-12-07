/** Real hub executable + isolated client homes. Never writes personal client configs. */
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { publicReport } from "./privacy.mjs";
import assert from "node:assert/strict";

const executable = path.resolve(
  process.argv[2] ||
    "src-tauri/target/x86_64-pc-windows-msvc/debug/xim3k-hub.exe",
);
const dataRoot = path.resolve(
  process.argv[3] || ".test-data/desktop smoke managed",
);
await access(path.join(dataRoot, "state.json"));
await mkdir(".test-data", { recursive: true });
const root = await mkdtemp(path.resolve(".test-data/ai-client-smoke-"));
// Every invocation owns its history too, not just its client destinations.
// Old receipts from a different fixture destination must never authorize removal.
const hubRoot = path.join(root, "hub");
await cp(dataRoot, hubRoot, { recursive: true,
  filter: (source) => path.relative(dataRoot, source).split(path.sep)[0] !== "client-connections" });
const env = {
  ...process.env,
  XIM3K_HUB_DATA_DIR: hubRoot,
  XIM3K_HUB_CLIENTS_ROOT: root,
};
const report = {
  testedAt: new Date().toISOString(),
  executable,
  clientsRoot: root,
  realMcpInstallations: true,
  checks: [],
};
async function run(action, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--hub-cli", action, ...args], {
      env,
      windowsHide: true,
    });
    let stdout = "",
      stderr = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out: ${action}`));
    }, 30_000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0)
        return reject(
          new Error(stderr.trim() || `${action} failed with ${code}`),
        );
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch {
        reject(new Error(`Invalid JSON from ${action}`));
      }
    });
  });
}
async function put(relative, text) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  return file;
}
async function check(name, task) {
  await task();
  report.checks.push(name);
  console.log(`PASS ${name}`);
}
const configs = [
  ["claude-code", "Home/.claude.json"],
  ["claude-desktop", "Roaming/Claude/claude_desktop_config.json"],
  [
    "claude-desktop-store",
    "Local/Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude/claude_desktop_config.json",
  ],
  ["antigravity", "Home/.gemini/config/mcp_config.json"],
  ["antigravity-legacy", "Home/.gemini/antigravity/mcp_config.json"],
  ["copilot", "Home/.copilot/mcp-config.json"],
  ["cursor", "Home/.cursor/mcp.json"],
  ["windsurf", "Home/.codeium/windsurf/mcp_config.json"],
  ["windsurf-next", "Home/.codeium/windsurf-next/mcp_config.json"],
  ["windsurf-insiders", "Home/.codeium/windsurf-insiders/mcp_config.json"],
  ["cline-cli", "Home/.cline/data/settings/cline_mcp_settings.json"],
  [
    "cline-vscode",
    "Roaming/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
  ],
  [
    "cline-cursor",
    "Roaming/Cursor/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
  ],
  [
    "roo-vscode",
    "Roaming/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json",
  ],
  ["devin", "Roaming/devin/mcp_config.json"],
];
const originals = new Map();
const plain =
  '{\r\n  "personal": {"theme":"custom", "token":"private-fixture-do-not-log"},\r\n  "mcpServers": {"my-own-server":{"command":"preserve-original"}}\r\n}\r\n';
try {
  await check(
    "empty isolated home does not discover personal clients or create client folders",
    async () => {
      const scan = await run("clients");
      assert.equal(scan.installedCount, 5);
      assert.ok(
        scan.clients.every(
          (client) => !client.detected && client.configPath.startsWith(root),
        ),
      );
    },
  );
  for (const [id, relative] of configs) {
    const file = await put(relative, plain);
    originals.set(id, { file, bytes: Buffer.from(plain) });
  }
  const special = [
    [
      "codex",
      "Home/.codex/config.toml",
      "# exact personal layout\r\nmodel = 'my-model' # preserved\r\n[projects.'C:\\private']\r\ntrust_level = 'trusted'\r\n[mcp_servers.original]\r\ncommand = 'my-wrapper'\r\n",
    ],
    [
      "vscode-legacy",
      "Roaming/Code/User/mcp.json",
      '{\r\n // keep this editor comment\r\n "inputs": [], "servers": {"original":{"command":"my-wrapper",},},\r\n}\r\n',
    ],
    [
      "vscode-insiders-legacy",
      "Roaming/Code - Insiders/User/mcp.json",
      '{"servers":{}, "editorSpecific":"keep",}',
    ],
    [
      "gemini-cli",
      "Home/.gemini/settings.json",
      '{\n // keep Gemini comment\n "model":{"name":"my-model"}, "mcpServers":{"original":{"command":"mine"}}\n}\n',
    ],
    [
      "zed",
      "Roaming/Zed/settings.json",
      '{\n // keep Zed theme\n "theme":"my-theme", "context_servers":{"original":{"command":"mine"}},\n}\n',
    ],
  ];
  for (const [id, relative, text] of special) {
    originals.set(id, {
      file: await put(relative, text),
      bytes: Buffer.from(text),
    });
  }
  report.clientDestinations = originals.size;
  await check(
    "all documented fixture destinations detected with correct schemas",
    async () => {
      const scan = await run("clients");
      for (const id of originals.keys()) {
        const client = scan.clients.find((client) => client.id === id);
        assert.ok(client?.detected, id);
        assert.equal(client.canConnect, true, `${id}: ${client?.problem}`);
        assert.equal(client.added.length, 5, id);
      }
    },
  );
  for (const [id, { file, bytes }] of originals) {
    await check(
      `${id}: additive connect, encrypted backup, idempotence, exact Undo`,
      async () => {
        const result = await run("connect-client", id);
        assert.equal(result.added.length, 5, id);
        const after = await readFile(file);
        assert.ok(
          after.includes("my-") ||
            after.includes("custom") ||
            after.includes("editorSpecific"),
        );
        const backup = await readFile(result.backupPath);
        if (process.platform === "win32")
          assert.ok(!backup.includes("private-fixture-do-not-log"));
        const second = await run("connect-client", id);
        assert.equal(second.added.length, 0);
        assert.deepEqual(await readFile(file), after);
        const client = (await run("clients")).clients.find(
          (client) => client.id === id,
        );
        assert.equal(client.connected.length, 5);
        assert.equal(client.undoAvailable, true);
        if (id === "copilot") {
          const servers = JSON.parse(after).mcpServers;
          assert.equal(servers["xim3k-reddit"].type, "stdio");
          assert.deepEqual(servers["xim3k-reddit"].tools, ["*"]);
        }
        await run("undo-client", id);
        assert.deepEqual(await readFile(file), bytes);
      },
    );
    await check(
      `${id}: full disconnect removes successive additions and preserves peers`,
      async () => {
        const peers = new Map(await Promise.all([...originals].filter(([peer]) => peer !== id)
          .map(async ([peer, target]) => [peer, await readFile(target.file)])));
        await run("connect-client", id, "reddit");
        await run("connect-client", id, "elhacker");
        const connected = (await run("clients")).clients.find((entry) => entry.id === id);
        assert.equal(connected.disconnectAvailable, true);
        const trailing = "\r\n \r\n";
        await writeFile(file, Buffer.concat([await readFile(file), Buffer.from(trailing)]));
        const result = await run("disconnect-client", id);
        assert.deepEqual(result.removed.sort(), ["xim3k-elhacker", "xim3k-reddit"]);
        assert.deepEqual(result.retained, []);
        const disconnected = await readFile(file);
        assert.ok(disconnected.toString().endsWith(trailing));
        assert.doesNotMatch(disconnected.toString(), /xim3k-(?:reddit|elhacker)/);
        for (const [peer, prior] of peers) assert.deepEqual(await readFile(originals.get(peer).file), prior, `${id} changed ${peer}`);
        const again = await run("disconnect-client", id);
        assert.deepEqual(again.removed, []);
        assert.deepEqual(await readFile(file), disconnected);
        // Restore just this disposable fixture's original bytes for later cases.
        await writeFile(file, bytes);
      },
    );
  }
  await check("full disconnect preserves an edited managed server and external user preferences", async () => {
    const file = originals.get("claude-code").file;
    await run("connect-client", "claude-code", "reddit");
    await run("connect-client", "claude-code", "elhacker");
    const value = JSON.parse(await readFile(file, "utf8"));
    value.mcpServers["xim3k-reddit"].args.push("manually-retained-argument");
    value.personal.extra = "keep-the-new-user-preference";
    const edited = structuredClone(value.mcpServers["xim3k-reddit"]);
    await writeFile(file, JSON.stringify(value, null, 2));
    const result = await run("disconnect-client", "claude-code");
    assert.deepEqual(result.removed, ["xim3k-elhacker"]);
    assert.deepEqual(result.retained, ["xim3k-reddit"]);
    const after = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(after.mcpServers["xim3k-reddit"], edited);
    assert.equal(after.personal.extra, "keep-the-new-user-preference");
    assert.equal(after.mcpServers["my-own-server"].command, "preserve-original");
    const bytes = await readFile(file);
    await run("disconnect-client", "claude-code");
    assert.deepEqual(await readFile(file), bytes);
    await writeFile(file, originals.get("claude-code").bytes);
  });
  await check(
    "scoped MCP adds exactly one server and Undo keeps unrelated fields",
    async () => {
      const result = await run("connect-client", "claude-code", "reddit");
      assert.deepEqual(result.added, ["xim3k-reddit"]);
      const json = JSON.parse(
        await readFile(originals.get("claude-code").file),
      );
      assert.deepEqual(Object.keys(json.mcpServers).sort(), [
        "my-own-server",
        "xim3k-reddit",
      ]);
      await run("undo-client", "claude-code");
    },
  );
  await check(
    "same-name collision is preserved while missing servers connect",
    async () => {
      const file = originals.get("cursor").file;
      const original =
        '{"mcpServers":{"xim3k-reddit":{"command":"my-wrapper","disabled":true}},"other":"keep"}';
      await writeFile(file, original);
      const result = await run("connect-client", "cursor");
      assert.deepEqual(result.conflicts, ["xim3k-reddit"]);
      assert.equal(result.added.length, 4);
      const value = JSON.parse(await readFile(file));
      assert.equal(value.mcpServers["xim3k-reddit"].command, "my-wrapper");
      assert.equal(value.mcpServers["xim3k-reddit"].disabled, true);
      await run("undo-client", "cursor");
      assert.equal(await readFile(file, "utf8"), original);
    },
  );
  await check(
    "Undo refuses external edits and preserves the new bytes",
    async () => {
      const file = originals.get("claude-desktop").file;
      await run("connect-client", "claude-desktop");
      const edited = `${await readFile(file, "utf8")}\n `;
      await writeFile(file, edited);
      await assert.rejects(
        run("undo-client", "claude-desktop"),
        /Configuration changed/,
      );
      assert.equal(await readFile(file, "utf8"), edited);
      const status = (await run("clients")).clients.find(
        (client) => client.id === "claude-desktop",
      );
      assert.equal(status.undoAvailable, false);
      assert.match(status.undoProblem, /changed/);
    },
  );
  await check(
    "malformed, empty, duplicate-key and wrong-type JSON configs are refused unchanged",
    async () => {
      const file = originals.get("claude-code").file;
      for (const content of [
        "",
        "{broken",
        '{"same":1,"same":2}',
        '{"mcpServers":null}',
      ]) {
        await writeFile(file, content);
        await assert.rejects(run("connect-client", "claude-code"));
        assert.equal(await readFile(file, "utf8"), content);
      }
      await writeFile(file, originals.get("claude-code").bytes);
    },
  );
  await check(
    "Gemini trailing commas are rejected instead of falsely configured",
    async () => {
      const file = originals.get("gemini-cli").file;
      await writeFile(file, '{"mcpServers":{},}');
      await assert.rejects(
        run("connect-client", "gemini-cli"),
        /Trailing commas/,
      );
      assert.equal(await readFile(file, "utf8"), '{"mcpServers":{},}');
      await writeFile(file, originals.get("gemini-cli").bytes);
    },
  );
  await check(
    "Continue global YAML stays untouched and is explicitly manual",
    async () => {
      const file = await put(
        "Home/.continue/config.yaml",
        "name: Personal\nmodels: []\n",
      );
      await assert.rejects(run("connect-client", "continue"), /YAML/);
      assert.equal(
        await readFile(file, "utf8"),
        "name: Personal\nmodels: []\n",
      );
    },
  );
  await check(
    "unknown client and uninstalled MCP IDs cannot redirect writes",
    async () => {
      await assert.rejects(
        run("connect-client", "../../outside"),
        /Unknown AI client/,
      );
      await assert.rejects(run("connect-client", "claude-code", "outside"));
    },
  );
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = String(error);
  process.exitCode = 1;
  console.error(String(error));
} finally {
  await mkdir("artifacts", { recursive: true });
  await writeFile(
    "artifacts/client-connections-smoke.json",
    JSON.stringify(publicReport(report), null, 2) + "\n",
  );
}
