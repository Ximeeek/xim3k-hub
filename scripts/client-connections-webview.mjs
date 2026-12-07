/** Native Tauri UI checks. All writable client configs live in an isolated fixture home. */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import path from "node:path";
import { publicReport, privateScreenshot } from "./privacy.mjs";
import { chromium } from "playwright-core";

const executable = path.resolve(
  process.argv[2] ||
    "src-tauri/target/x86_64-pc-windows-msvc/release/xim3k-hub.exe",
);
const dataRoot = path.resolve(
  process.argv[3] || ".test-data/desktop smoke managed",
);
await mkdir(".test-data", { recursive: true });
const root = await mkdtemp(path.resolve(".test-data/client-ui-"));
const appVersion = JSON.parse(await readFile("package.json", "utf8")).version;
const screenshots = path.resolve(`artifacts/screenshots-v${appVersion}`);
await mkdir(screenshots, { recursive: true });
const fixtureFiles = [
  [
    "Home/.claude.json",
    '{\n  "personalTheme":"keep", "mcpServers":{"existing":{"command":"keep-my-server"}}\n}\n',
  ],
  [
    "Home/.codex/config.toml",
    "# keep user preferences\nmodel = 'my-custom-model'\n",
  ],
  ["Home/.gemini/config/mcp_config.json", '{"mcpServers":{}}\n'],
];
for (const [relative, text] of fixtureFiles) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}
const report = {
  testedAt: new Date().toISOString(),
  url: "",
  isolatedClientRoot: root,
  checks: [],
  pageErrors: [],
};
const listener = createServer();
await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
const debuggingPort = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const child = spawn(executable, [], {
  env: {
    ...process.env,
    XIM3K_HUB_DATA_DIR: dataRoot,
    XIM3K_HUB_CLIENTS_ROOT: root,
    WEBVIEW2_USER_DATA_FOLDER: path.join(root, "WebViewProfile"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      `--remote-debugging-port=${debuggingPort} --remote-debugging-address=127.0.0.1`,
  },
  windowsHide: true,
  stdio: "ignore",
});
let browser;
const pause = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));
async function check(name, task) {
  await task();
  report.checks.push(name);
  console.log(`PASS ${name}`);
}
try {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${debuggingPort}`, {
        timeout: 800,
      });
      break;
    } catch (error) {
      if (attempt === 39) throw error;
      await pause(250);
    }
  }
  let page;
  for (let attempt = 0; attempt < 40; attempt++) {
    page = browser.contexts().flatMap((context) => context.pages())
      .find((candidate) => candidate.url().startsWith("http://tauri.localhost/"));
    if (page) break;
    await pause(200);
  }
  assert.ok(page, "Expected the real packaged Tauri WebView");
  report.url = page.url();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  const card = (name) =>
    page
      .locator(".ai-client-card")
      .filter({ has: page.getByRole("heading", { name, exact: true }) });
  await page.getByRole("button", { name: "AI clients", exact: true }).click();
  await check(
    "native discovery renders only the three isolated clients",
    async () => {
      await page
        .getByRole("button", { name: "Connect to Codex", exact: true })
        .waitFor();
      assert.equal(
        await page.locator(".ai-client-card.is-detected").count(),
        3,
      );
      assert.deepEqual(
        await page.locator(".ai-client-name h3").allTextContents(),
        ["Antigravity", "Claude Code", "Codex"],
      );
    },
  );
  await check(
    "one click connects all installed MCPs without moving or expanding cards",
    async () => {
      const codex = card("Codex");
      await codex.scrollIntoViewIfNeeded();
      const cardElement = await codex.elementHandle();
      const before = await codex.boundingBox();
      await page
        .getByRole("button", { name: "Connect to Codex", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Codex configured", exact: true })
        .waitFor();
      await page.waitForFunction(() =>
        document.querySelector('[data-client-id="codex"]')?.getAttribute("aria-busy") === "false",
      );
      assert.equal(await cardElement.evaluate((element) => element.isConnected), true);
      const after = await codex.boundingBox();
      assert.ok(Math.abs(after.y - before.y) <= 1, "Connect must not move its card");
      assert.ok(Math.abs(after.height - before.height) <= 1, "Connect must not expand its card");
      assert.equal(
        await codex.getByRole("button", { name: "Details", exact: true }).getAttribute("aria-expanded"),
        "false",
      );
      assert.equal(
        await codex.getByRole("button", { name: "Codex configured", exact: true }).evaluate((element) => element === document.activeElement),
        true,
        "The action retains keyboard focus after its state changes",
      );
      assert.match(
        await readFile(path.join(root, "Home/.codex/config.toml"), "utf8"),
        /my-custom-model/,
      );
      await codex.getByRole("button", { name: "Details", exact: true }).click();
      await codex
        .getByRole("button", { name: "Undo last connection" })
        .waitFor();
      assert.ok(!(await codex.innerText()).includes(root));
      assert.match(await codex.locator(".ai-config-location code").innerText(), /%USERPROFILE%/);
      await codex.scrollIntoViewIfNeeded();
      await page.locator(".toast").waitFor({ state: "hidden", timeout: 9000 });
      await privateScreenshot(page, {
        path: path.join(screenshots, "02-connected-with-undo-test-config.png"),
        fullPage: true,
      });
      await codex.getByRole("button", { name: "Undo last connection" }).click();
      await page
        .getByRole("button", { name: "Connect to Codex", exact: true })
        .waitFor();
      assert.equal(
        await readFile(path.join(root, "Home/.codex/config.toml"), "utf8"),
        fixtureFiles[1][1],
      );
    },
  );
  await check(
    "external edit blocks Undo in UI and preserves bytes",
    async () => {
      const file = path.join(root, "Home/.codex/config.toml");
      await page
        .getByRole("button", { name: "Connect to Codex", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Codex configured", exact: true })
        .waitFor();
      const changed = `${await readFile(file, "utf8")}\n# saved by another editor\n`;
      await writeFile(file, changed);
      await page
        .getByRole("button", { name: "Scan again", exact: true })
        .click();
      await card("Codex")
        .getByText(
          "Configuration changed after connection. Undo is blocked to preserve those edits.",
        )
        .waitFor();
      assert.equal(
        await card("Codex")
          .getByRole("button", { name: "Undo last connection" })
          .count(),
        0,
      );
      assert.equal(await readFile(file, "utf8"), changed);
    },
  );
  await check(
    "malformed config blocks Connect and preserves its exact bytes",
    async () => {
      const file = path.join(root, "Home/.claude.json");
      await writeFile(file, "{broken: keep this}");
      await page
        .getByRole("button", { name: "Scan again", exact: true })
        .click();
      await card("Claude Code")
        .getByText("Needs attention", { exact: true })
        .waitFor();
      assert.equal(
        await page
          .getByRole("button", { name: "Connect to Claude Code", exact: true })
          .isDisabled(),
        true,
      );
      assert.equal(await readFile(file, "utf8"), "{broken: keep this}");
      await writeFile(file, fixtureFiles[0][1]);
      await page
        .getByRole("button", { name: "Scan again", exact: true })
        .click();
      await card("Claude Code")
        .getByText("Ready to connect", { exact: true })
        .waitFor();
    },
  );
  await check(
    "single-MCP connection modal mounts exactly its selected source",
    async () => {
      await page.getByRole("button", { name: /^Installed/ }).click();
      const source = page.locator("article").filter({
        has: page.getByRole("button", {
          name: "View Reddit Research details",
          exact: true,
        }),
      });
      await source.getByRole("button", { name: /Connect/ }).click();
      const dialog = page.getByRole("dialog");
      await dialog
        .getByRole("button", { name: "Connect to Claude Code", exact: true })
        .waitFor();
      await dialog
        .getByRole("button", { name: "Connect to Claude Code", exact: true })
        .click();
      await dialog
        .getByRole("button", { name: "Claude Code configured", exact: true })
        .waitFor();
      await dialog.locator('[data-client-id="claude-code"]')
        .getByRole("button", { name: "Details", exact: true }).click();
      const config = JSON.parse(
        await readFile(path.join(root, "Home/.claude.json"), "utf8"),
      );
      assert.deepEqual(Object.keys(config.mcpServers).sort(), [
        "existing",
        "xim3k-reddit",
      ]);
      await page.locator(".toast").waitFor({ state: "hidden", timeout: 9000 });
      await privateScreenshot(page, {
        path: path.join(screenshots, "03-single-mcp-connect-test-config.png"),
      });
      await dialog
        .getByRole("button", { name: "Undo last connection" })
        .click();
      await dialog
        .getByRole("button", { name: "Connect to Claude Code", exact: true })
        .waitFor();
      assert.equal(
        await readFile(path.join(root, "Home/.claude.json"), "utf8"),
        fixtureFiles[0][1],
      );
      await dialog
        .getByRole("button", { name: "Close dialog", exact: true })
        .click();
    },
  );
  await check(
    "manual exports remain available for JSON, Codex and VS Code compatibility",
    async () => {
      await page
        .getByRole("button", { name: "AI clients", exact: true })
        .click();
      await page
        .getByRole("tab", { name: "Manual setup", exact: true })
        .click();
      await page.waitForFunction(() =>
        document.querySelector("pre")?.textContent?.includes("mcpServers"),
      );
      assert.equal(
        Object.keys(
          JSON.parse(await page.locator("pre").innerText()).mcpServers,
        ).length,
        5,
      );
      assert.ok(!(await page.locator("pre").innerText()).includes(process.cwd()));
      await page.getByRole("button", { name: "Show local paths", exact: true }).click();
      const original = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("get_client_config", {}));
      assert.equal(await page.locator("pre").innerText(), original);
      await page.getByRole("button", { name: "Hide local paths", exact: true }).click();
      assert.ok(!(await page.locator("pre").innerText()).includes(process.cwd()));
      await page.getByRole("button", { name: /Codex.*TOML/ }).click();
      assert.match(await page.locator("pre").innerText(), /\[mcp_servers\./);
      await page.locator(".toast").waitFor({ state: "hidden", timeout: 9000 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await privateScreenshot(page, {
        path: path.join(screenshots, "04-manual-codex-setup.png"),
      });
      await page.getByRole("button", { name: /VS Code \(legacy\)/ }).click();
      const value = JSON.parse(await page.locator("pre").innerText());
      assert.equal(Object.keys(value.servers).length, 5);
      assert.equal(value.servers["xim3k-reddit"].type, "stdio");
    },
  );
  await check(
    "minimum desktop viewport has no horizontal overflow",
    async () => {
      const context = browser.contexts()[0];
      const session = await context.newCDPSession(page);
      await session.send("Emulation.setDeviceMetricsOverride", {
        width: 1000,
        height: 700,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await page
        .getByRole("tab", { name: "Automatic setup", exact: false })
        .click();
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
        true,
      );
      await session.send("Emulation.clearDeviceMetricsOverride");
      await session.detach();
    },
  );
  await check("copyable diagnostics exclude local filesystem locations", async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: /View diagnostics/ }).click();
    const dialog = page.getByRole("dialog");
    const text = await dialog.locator("pre").innerText();
    const diagnostics = JSON.parse(text);
    assert.equal(diagnostics.pathsRedacted, true);
    assert.equal(diagnostics.secretsIncluded, false);
    assert.ok(!("dataDirectory" in diagnostics));
    assert.ok(!("path" in diagnostics.runtime));
    assert.ok(!text.includes(root));
    assert.ok(!text.includes(dataRoot));
    await dialog.getByRole("button", { name: "Close dialog", exact: true }).click();
  });
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = String(error);
  process.exitCode = 1;
  console.error(String(error));
} finally {
  await browser?.close();
  child.kill();
  await writeFile(
    "artifacts/client-connections-webview.json",
    JSON.stringify(publicReport(report), null, 2) + "\n",
  );
}
