/** Frontend-only checks with an explicit mock IPC boundary; never edits a client config. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { chromium } from "playwright-core";
import { publicReport } from "./privacy.mjs";

const chrome = process.env.XIM3K_TEST_BROWSER || [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
assert.ok(chrome, "Set XIM3K_TEST_BROWSER to a local Chromium browser.");
const listener = createServer();
await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const server = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
  windowsHide: true, stdio: "ignore",
});
let browser;
const report = { testedAt: new Date().toISOString(), boundary: "Built production frontend in Chromium with mocked Tauri IPC; no real client configs", checks: [], pageErrors: [] };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const names = ["UnknownCheats", "Reddit", "bugbounty.forum", "Underc0de", "elhacker.net"];
const ids = ["unknowncheats", "reddit", "bugbounty-forum", "underc0de", "elhacker"];
try {
  for (let attempt = 0; attempt < 80; attempt++) {
    try { if ((await fetch(`http://127.0.0.1:${port}`)).ok) break; } catch { /* Server startup. */ }
    if (attempt === 79) throw new Error("The isolated frontend server did not start.");
    await pause(100);
  }
  browser = await chromium.launch({ executablePath: chrome, headless: true });
  const page = await browser.newPage({ viewport: { width: 1420, height: 920 } });
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  await page.addInitScript(({ ids, names }) => {
    let callback = 0;
    const calls = [];
    const clients = Array.from({ length: 12 }, (_, index) => ({
      id: index === 0 ? "codex" : `fixture-${index}`,
      name: index === 0 ? "Codex" : `Fixture client ${String(index).padStart(2, "0")}`,
      description: "A local agent configuration. Unrelated settings are preserved.",
      surfaces: ["CLI", "IDE", "Desktop"], detected: true,
      evidence: ["Isolated frontend fixture"], configPath: "C:/fixture/config.json",
      format: "JSON", docsUrl: "", restartHint: "Restart the client to reload its configuration.",
      added: [], connected: ids.map((id) => `xim3k-${id}`), conflicts: [], problem: null,
      canConnect: true, undoAvailable: false, disconnectAvailable: true, lastConnectedAt: 1,
    }));
    window.__clientLayoutCalls = calls;
    window.isTauri = true;
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: () => ++callback, unregisterCallback: () => {},
      invoke: async (command, args) => {
        calls.push({ command, args });
        if (command === "get_dashboard") return {
          catalog: ids.map((id, index) => ({ id, name: names[index], repository: "", description: "An isolated MCP fixture for layout verification.", category: "hacking-mcp", tags: ["Research", "Forums"], transport: "stdio", installed: true, updateAvailable: false, configFields: [] })),
          preferences: { autoUpdate: false }, runtime: { ready: true }, activity: [], busy: [],
        };
        if (command === "detect_ai_clients") return { clients: structuredClone(clients), installedCount: ids.length };
        if (command === "get_client_config") return JSON.stringify({ mcpServers: { "xim3k-fixture": { command: "fixture-launcher", args: ["run", "fixture"] } } }, null, 2);
        if (command === "disconnect_ai_client") {
          const client = clients.find((item) => item.id === args.clientId);
          if (client.id === "fixture-2") throw "This configuration changed during the operation. No entries were removed.";
          client.disconnectAvailable = false;
          client.connected = [];
          client.added = ids.map((id) => `xim3k-${id}`);
          if (client.id === "fixture-1") return { clientId: client.id, removed: [], retained: ["xim3k-edited"], message: "Automatic additions paused. An entry you edited was kept." };
          return { clientId: client.id, removed: ["xim3k-fixture"], retained: [], message: "Hub MCPs disconnected. Other settings preserved; automatic additions paused." };
        }
        if (command === "plugin:window|is_focused") return true;
        if (command.startsWith("plugin:event|")) return ++callback;
        if (command.startsWith("plugin:window|")) return false;
        if (command === "plugin:updater|check") return null;
        return null;
      },
    };
  }, { ids, names });
  await page.goto(`http://127.0.0.1:${port}`, { waitUntil: "domcontentloaded" });
  await page.locator(".mcp-card").first().waitFor();
  async function check(name, run) { await run(); report.checks.push(name); console.log(`PASS ${name}`); }

  await check("bounded page shell hides scrollbar chrome at supported minimum and default sizes", async () => {
    for (const [width, height] of [[1420, 920], [1100, 760], [1000, 700]]) {
      await page.setViewportSize({ width, height });
      await pause(250);
      const geometry = await page.evaluate(() => {
        const main = document.querySelector("main");
        const root = document.documentElement;
        return {
          rootWidth: root.scrollWidth, rootHeight: root.scrollHeight,
          width: innerWidth, height: innerHeight,
          mainWidth: main.clientWidth, mainContentWidth: main.scrollWidth,
          rootScrollbar: getComputedStyle(root).scrollbarWidth,
          mainScrollbar: getComputedStyle(main).scrollbarWidth,
          pseudoScrollbar: getComputedStyle(main, "::-webkit-scrollbar").display,
          topbarTop: document.querySelector(".topbar").getBoundingClientRect().top,
        };
      });
      assert.equal(geometry.rootWidth, geometry.width);
      assert.equal(geometry.rootHeight, geometry.height);
      assert.ok(geometry.mainContentWidth <= geometry.mainWidth, JSON.stringify(geometry));
      assert.equal(geometry.rootScrollbar, "none");
      assert.equal(geometry.mainScrollbar, "none");
      assert.equal(geometry.pseudoScrollbar, "none");
      assert.equal(geometry.topbarTop, 40);
    }
    await page.setViewportSize({ width: 1100, height: 760 });
  });

  await check("mouse-wheel page scrolling works while the titlebar and topbar stay fixed", async () => {
    const main = page.locator("main");
    await main.hover();
    await page.mouse.wheel(0, 700);
    await page.waitForFunction(() => document.querySelector("main").scrollTop > 0);
    assert.equal(await page.locator(".topbar").evaluate((element) => element.getBoundingClientRect().top), 40);
    assert.equal(await page.evaluate(() => scrollY), 0);
  });

  await page.getByRole("button", { name: "AI clients", exact: true }).click();
  const automatic = page.getByRole("tab", { name: /^Automatic setup/ });
  const manual = page.getByRole("tab", { name: "Manual setup", exact: true });
  const activePanel = () => page.locator('.ai-setup-panels > [data-active="true"]');
  const codex = page.locator('[data-client-id="codex"]');
  await codex.waitFor();
  await check("ADP badges expand accessibly without changing CLI or Desktop badges", async () => {
    assert.equal(await codex.locator(".ai-surface").allTextContents().then((items) => items.map((item) => item.trim()).join(",")), "CLI,ADP,Desktop");
    assert.equal(await codex.locator('.ai-surface[title="Agentic Development Platform integration"]').count(), 1);
  });

  await check("automatic/manual switches preserve shell height, panel scroll, focus, and export state", async () => {
    const panels = page.locator(".ai-setup-panels");
    const before = await panels.boundingBox();
    await activePanel().evaluate((element) => { element.scrollTop = 170; });
    await manual.click();
    await page.getByRole("button", { name: /Codex.*TOML/ }).click();
    const manualHeight = await panels.boundingBox();
    assert.equal(manualHeight.height, before.height);
    assert.equal(manualHeight.y, before.y);
    assert.equal(await page.locator('[role="tabpanel"][aria-hidden="true"]').getAttribute("inert"), "");
    await automatic.click();
    assert.equal(await activePanel().evaluate((element) => element.scrollTop), 170);
    await manual.focus();
    await page.keyboard.press("Home");
    assert.equal(await automatic.getAttribute("aria-selected"), "true");
    await page.keyboard.press("End");
    assert.equal(await manual.getAttribute("aria-selected"), "true");
    assert.equal(await manual.evaluate((element) => document.activeElement === element), true);
    assert.match(await page.locator(".config-code").innerText(), /\[mcp_servers\./);
    await pause(260);
    assert.equal(await activePanel().evaluate((element) => element.getAnimations().length), 0);
    await page.evaluate(() => { document.documentElement.dataset.motion = "reduced"; });
    await automatic.click();
    assert.equal(await activePanel().evaluate((element) => getComputedStyle(element).animationName), "none");
    await page.evaluate(() => { document.documentElement.dataset.motion = "full"; });
  });

  await check("Disconnect requires confirmation, Cancel/Escape preserve state, and confirmation calls only its client", async () => {
    await activePanel().evaluate((element) => { element.scrollTop = 0; });
    const trigger = codex.getByRole("button", { name: "Disconnect hub MCPs from Codex", exact: true });
    await trigger.click();
    const confirm = codex.getByRole("button", { name: "Disconnect hub MCPs", exact: true });
    assert.equal(await confirm.evaluate((element) => document.activeElement === element), true);
    assert.match(await codex.locator(".ai-disconnect-confirm").innerText(), /Only unchanged entries/);
    await page.keyboard.press("Escape");
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true);
    await trigger.click();
    await codex.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await page.evaluate(() => window.__clientLayoutCalls.filter((item) => item.command === "disconnect_ai_client").length), 0);
    const otherTop = await page.locator('[data-client-id="fixture-1"]').evaluate((element) => element.offsetTop);
    await trigger.click();
    await confirm.click();
    await trigger.waitFor({ state: "detached" });
    const writes = await page.evaluate(() => window.__clientLayoutCalls.filter((item) => item.command === "disconnect_ai_client"));
    assert.deepEqual(writes.map((item) => item.args), [{ clientId: "codex" }]);
    assert.equal(await page.locator('[data-client-id="fixture-1"]').evaluate((element) => element.offsetTop), otherTop);
    assert.equal(await codex.locator(".ai-details-toggle").evaluate((element) => document.activeElement === element), true);
  });

  await check("resting text uses native rasterization and navigation releases opacity compositor effects", async () => {
    await page.getByRole("button", { name: "Discover", exact: true }).click();
    await pause(270);
    const rendering = await page.locator("main").evaluate((element) => ({
      animations: element.getAnimations().length,
      transform: getComputedStyle(element).transform,
      rendering: getComputedStyle(element).textRendering,
      smoothing: getComputedStyle(document.body).webkitFontSmoothing,
    }));
    assert.deepEqual(rendering, { animations: 0, transform: "none", rendering: "auto", smoothing: "auto" });
  });

  await check("retained edits show attention feedback and refused writes preserve the disconnect action", async () => {
    await page.getByRole("button", { name: "AI clients", exact: true }).click();
    const retained = page.locator('[data-client-id="fixture-1"]');
    await retained.getByRole("button", { name: "Disconnect hub MCPs from Fixture client 01", exact: true }).click();
    await retained.getByRole("button", { name: "Disconnect hub MCPs", exact: true }).click();
    await page.locator(".ai-feedback.error").waitFor();
    assert.match(await page.locator(".ai-feedback.error").innerText(), /entry you edited was kept/);
    const refused = page.locator('[data-client-id="fixture-2"]');
    const trigger = refused.getByRole("button", { name: "Disconnect hub MCPs from Fixture client 02", exact: true });
    await trigger.click();
    await refused.getByRole("button", { name: "Disconnect hub MCPs", exact: true }).click();
    await activePanel().getByRole("alert").filter({ hasText: "This configuration changed during the operation" }).waitFor();
    assert.equal(await trigger.count(), 1);
    assert.equal(await trigger.isEnabled(), true);
  });
  assert.deepEqual(report.pageErrors, []);
} finally {
  await browser?.close();
  server.kill();
  await mkdir("artifacts", { recursive: true });
  await writeFile(path.resolve("artifacts/client-layout-smoke.json"), `${JSON.stringify(publicReport(report), null, 2)}\n`);
}
