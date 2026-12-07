/** Controlled frontend IPC fixture. No native clients or personal configs touched. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { privateScreenshot } from "./privacy.mjs";

const directory = path.resolve("dist");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png" };
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    const file = path.resolve(directory, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!file.startsWith(directory + path.sep)) { response.writeHead(403).end(); return; }
    response.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" }).end(await readFile(file));
  } catch { response.writeHead(404).end(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const executablePath = [
  path.join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
  path.join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
].find(existsSync);
assert.ok(executablePath, "A local Chromium browser is needed.");
let browser;
const checks = [];
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem("xim3k-hub:app-updates", "off");
    window.isTauri = true;
    const storageKey = "enrollment-ui-fixture";
    const state = JSON.parse(sessionStorage.getItem(storageKey) || "null") || {
      enrolled: false, running: false, pendingRestart: false, installed: [], connectCalls: 0,
      configWrites: 0, scans: 0, foreignConfig: "# fixture user settings\nmodel = 'existing'\n[mcp_servers.personal]\ncommand = 'personal'\n",
    };
    const save = () => sessionStorage.setItem(storageKey, JSON.stringify(state));
    const runtime = () => ({ running: state.running, restartRequired: state.pendingRestart, canRestart: false,
      message: state.pendingRestart ? "Restart Codex manually to load your new MCP configuration." : "No restart required.", hosts: state.running ? ["Codex"] : [] });
    const catalog = [
      ["unknowncheats", "UnknownCheats"], ["reddit", "Reddit"], ["bugbounty-forum", "bugbounty.forum"],
      ["underc0de", "Underc0de"], ["elhacker", "elhacker.net"],
    ].map(([id, name]) => ({ id, name, repository: `https://github.com/example/${id}`, description: "Controlled fixture.",
      category: "hacking-mcp", tags: ["Research"], transport: "stdio", installed: state.installed.includes(id), updateAvailable: false, configFields: [] }));
    const dashboard = () => structuredClone({ catalog, preferences: { autoUpdate: false }, runtime: { ready: true }, activity: [], busy: [] });
    const client = () => ({ id: "codex", name: "Codex", description: "CLI and desktop", detected: true,
      evidence: ["Fixture config"], surfaces: ["CLI", "Desktop"], configPath: "C:/fixture/.codex/config.toml", format: "TOML", docsUrl: "",
      restartHint: "Restart to load configuration changes.", added: state.enrolled ? [] : state.installed.map((id) => `xim3k-${id}`),
      connected: state.enrolled ? state.installed.map((id) => `xim3k-${id}`) : [], conflicts: [], problem: null,
      canConnect: !state.enrolled, autoSyncEnabled: state.enrolled, undoAvailable: false, disconnectAvailable: state.enrolled,
      lastConnectedAt: null, runtime: runtime() });
    window.__enrollmentFixture = {
      state: () => structuredClone(state),
      running(value) { state.running = value; save(); },
      finishRestart() { state.pendingRestart = false; save(); },
    };
    let sequence = 0;
    const callbacks = new Map();
    const listeners = new Map();
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_, id) => listeners.delete(id) };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback(callback) { const id = ++sequence; callbacks.set(id, callback); return id; },
      unregisterCallback(id) { callbacks.delete(id); },
      async invoke(command, args = {}) {
        if (command === "get_dashboard") return dashboard();
        if (command === "get_mcp_usage") return [];
        if (command === "get_client_config") return JSON.stringify({ mcpServers: Object.fromEntries(
          state.installed.map((id) => [`xim3k-${id}`, { command: "fixture-hub", args: ["--mcp", id] }]),
        ) });
        if (command === "plugin:event|listen") { const id = ++sequence; listeners.set(id, args); return id; }
        if (command === "plugin:event|unlisten") { listeners.delete(args.eventId); return; }
        if (command === "plugin:window|is_maximized") return false;
        if (command === "plugin:window|is_focused") return true;
        if (command === "detect_ai_clients") { ++state.scans; save(); return { installedCount: state.installed.length, clients: [client()] }; }
        if (command === "connect_ai_client") {
          ++state.connectCalls; state.enrolled = true; save();
          return { clientId: "codex", added: [], unchanged: [], conflicts: [], backupPath: null, operationId: null,
            message: "Future MCP installations will be added automatically.", runtime: runtime() };
        }
        if (command === "disconnect_ai_client") {
          state.enrolled = false; state.pendingRestart = false; save();
          return { clientId: "codex", removed: [], retained: [], message: "Automatic additions stopped." };
        }
        if (command === "install_mcp") {
          state.installed.push(args.id);
          catalog.find((item) => item.id === args.id).installed = true;
          if (state.enrolled) { ++state.configWrites; state.pendingRestart = state.running; }
          save(); return dashboard();
        }
        throw new Error(`Unexpected fixture IPC: ${command}`);
      },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const codex = page.locator('[data-client-id="codex"]');
  const check = async (name, work) => { await work(); checks.push(name); console.log(`PASS ${name}`); };
  const refreshOnFocus = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await check("Connect is available before any MCP is installed", async () => {
    await page.getByRole("button", { name: "AI clients", exact: true }).click();
    const connect = codex.getByRole("button", { name: "Connect to Codex", exact: true });
    await connect.waitFor();
    assert.equal(await connect.isEnabled(), true);
    assert.match(await page.locator(".ai-first-tool").innerText(), /Connect your AI now/);
    await connect.click();
    await codex.getByRole("button", { name: "Codex connected", exact: true }).waitFor();
    assert.match(await codex.locator(".ai-status").innerText(), /Auto-connect on/);
    assert.equal(await page.getByRole("dialog", { name: "Restart to load your MCPs" }).count(), 0);
    assert.equal((await page.evaluate(() => window.__enrollmentFixture.state())).configWrites, 0);
  });
  await check("empty enrollment survives reopening and disconnect opts out without a config rewrite", async () => {
    await page.reload();
    await page.getByRole("button", { name: "AI clients", exact: true }).click();
    await codex.getByRole("button", { name: "Codex connected", exact: true }).waitFor();
    await codex.getByRole("button", { name: "Disconnect hub MCPs from Codex", exact: true }).click();
    await codex.getByRole("button", { name: "Disconnect hub MCPs", exact: true }).click();
    await codex.getByRole("button", { name: "Connect to Codex", exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.__enrollmentFixture.state())).enrolled, false);
    assert.equal((await page.evaluate(() => window.__enrollmentFixture.state())).configWrites, 0);
    await codex.getByRole("button", { name: "Connect to Codex", exact: true }).click();
    await codex.getByRole("button", { name: "Codex connected", exact: true }).waitFor();
  });
  await check("the green activity indicator updates through quiet polling without reconnecting or stealing focus", async () => {
    assert.equal(await codex.locator(".ai-client-running-dot").count(), 0);
    await codex.getByRole("button", { name: "Details", exact: true }).click();
    const initialFocus = await codex.getByRole("button", { name: "Details", exact: true }).evaluate((element) => element === document.activeElement);
    assert.equal(initialFocus, true);
    await page.evaluate(() => window.__enrollmentFixture.running(true));
    await codex.getByRole("img", { name: "Codex is running", exact: true }).waitFor({ timeout: 7000 });
    assert.equal(await codex.locator(".ai-client-running-dot").count(), 1);
    assert.equal(await codex.getByRole("button", { name: "Details", exact: true }).evaluate((element) => element === document.activeElement), true);
    assert.match(await codex.locator(".ai-client-mark").getAttribute("title"), /does not indicate an active MCP call/);
    await page.evaluate(() => window.__enrollmentFixture.running(false));
    await refreshOnFocus();
    await page.waitForFunction(() => !document.querySelector(".ai-client-running-dot"));
  });
  await check("first and later installs update an enrolled client automatically and preserve restart-required status", async () => {
    const before = await page.evaluate(() => window.__enrollmentFixture.state());
    await page.evaluate(() => window.__enrollmentFixture.running(true));
    await page.getByRole("button", { name: "Discover", exact: true }).click();
    await page.locator('[data-mcp-id="reddit"]').getByRole("button", { name: "Install", exact: true }).click();
    await page.locator('[data-mcp-id="reddit"]').getByRole("button", { name: "Connect", exact: true }).waitFor();
    await page.getByRole("button", { name: "AI clients", exact: true }).click();
    await codex.getByRole("button", { name: "Codex restart required", exact: true }).waitFor();
    await page.getByRole("button", { name: "Discover", exact: true }).click();
    await page.locator('[data-mcp-id="unknowncheats"]').getByRole("button", { name: "Install", exact: true }).click();
    await page.locator('[data-mcp-id="unknowncheats"]').getByRole("button", { name: "Connect", exact: true }).waitFor();
    await page.getByRole("button", { name: "AI clients", exact: true }).click();
    await codex.getByRole("button", { name: "Codex restart required", exact: true }).waitFor();
    const after = await page.evaluate(() => window.__enrollmentFixture.state());
    assert.equal(after.connectCalls, before.connectCalls);
    assert.equal(after.configWrites, 2);
    assert.equal(after.foreignConfig, before.foreignConfig);
    await codex.getByRole("button", { name: "Details", exact: true }).click();
    assert.match(await codex.innerText(), /2 already configured/);
    await mkdir("artifacts/screenshots-client-enrollment", { recursive: true });
    await privateScreenshot(page, { path: "artifacts/screenshots-client-enrollment/01-auto-enrollment-fixture.png" });
  });
  await check("observed restart clears readiness while running marker remains and navigation stays stable", async () => {
    await page.evaluate(() => window.__enrollmentFixture.finishRestart());
    await refreshOnFocus();
    await codex.getByRole("button", { name: "Codex configured", exact: true }).waitFor();
    assert.equal(await codex.locator(".ai-client-running-dot").count(), 1);
    await page.getByRole("tab", { name: "Manual setup", exact: true }).click();
    await page.getByRole("tab", { name: /Automatic setup/ }).click();
    await codex.getByRole("button", { name: "Codex configured", exact: true }).waitFor();
  });
  assert.deepEqual(errors, []);
  await mkdir("artifacts", { recursive: true });
  await writeFile("artifacts/client-enrollment-ui-smoke.json", JSON.stringify({ testedAt: new Date().toISOString(), nativeIpc: false,
    ipcMocked: true, realDownloads: false, personalConfigsTouched: false, checks, pageErrors: errors }, null, 2) + "\n");
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
