/** Real built UI, synthetic IPC. Never discovers or changes personal clients. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
assert.ok(executablePath);
const checks = [];
const errors = [];
const measurements = {};
let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem("xim3k-hub:app-updates", "off");
    localStorage.setItem("xim3k-hub:appearance", JSON.stringify({ theme: "dark", motion: "full" }));
    window.isTauri = true;
    const state = JSON.parse(sessionStorage.getItem("workspace-fixture") || "null") || {
      excluded: [], clients: ["codex", "claude"], installed: ["unknowncheats", "reddit", "stackoverflow"], calls: [], activeMcp: null, unknownMcp: null, failNext: false, delay: 150, reads: 0,
    };
    const persist = () => sessionStorage.setItem("workspace-fixture", JSON.stringify(state));
    const repos = { unknowncheats: "unknowcheats-mcp", reddit: "reddit-hacking-mcp", stackoverflow: "stackoverflow-mcp", "bugbounty-forum": "bugbounty-forum-mcp", underc0de: "underc0de-mcp", elhacker: "elhacker-mcp" };
    const names = { unknowncheats: "UnknownCheats", reddit: "Reddit", stackoverflow: "Stack Overflow", "bugbounty-forum": "bugbounty.forum", underc0de: "Underc0de", elhacker: "elhacker.net", codex: "Codex", claude: "Claude", cursor: "Cursor" };
    const runtime = { running: false, restartRequired: false, canRestart: false, message: "No restart required.", hosts: [] };
    const dashboard = () => ({ catalog: Object.entries(repos).map(([id, repo]) => ({ id, name: names[id], repository: `https://github.com/Ximeeek/${repo}`, description: "A research source, connected to your workspace.", tags: ["Research"], category: "hacking-mcp", transport: "stdio", installed: state.installed.includes(id), updateAvailable: false, configFields: [], maturity: id === "stackoverflow" ? "development" : undefined })),
      preferences: { autoUpdate: false }, runtime: { ready: true, nodeVersion: "v22" }, activity: [], busy: [] });
    const edge = (clientId, mcpId) => ({ mcpId, enabled: !state.excluded.includes(`${clientId}:${mcpId}`), connected: !state.excluded.includes(`${clientId}:${mcpId}`), removable: true, conflict: false, problem: null });
    const graph = () => ({ clients: state.clients.map((id) => ({ id, name: names[id], running: id === "codex", restartRequired: false, problem: null, edges: state.installed.map((mcpId) => edge(id, mcpId)) })) });
    window.__workspaceFixture = { state: () => structuredClone(state), delay(ms) { state.delay = ms; persist(); }, active(id) { state.activeMcp = id; persist(); }, unknown(id) { state.unknownMcp = id; persist(); }, six() { state.installed = Object.keys(repos); persist(); }, failNext() { state.failNext = true; persist(); }, many() { state.clients = Array.from({ length: 18 }, (_, i) => `test-${i}`); for (const id of state.clients) names[id] = `Client ${id}`; persist(); }, clear() { state.clients = []; persist(); } };
    let sequence = 0;
    const callbacks = new Map(), listeners = new Map();
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback(callback) { const id = ++sequence; callbacks.set(id, callback); return id; }, unregisterCallback(id) { callbacks.delete(id); },
      async invoke(command, args = {}) {
        if (command === "get_dashboard") return dashboard();
        if (command === "get_mcp_usage") return Object.keys(repos).map((id) => ({ id, sessions: id === state.activeMcp ? [{ sessionId: "fixture-session", clientId: "codex", clientName: "Codex", activeRequests: 1, phase: "working" }] : [], untrackedSession: id === state.unknownMcp }));
        if (command === "restore_app_update") return null;
        if (command === "get_workspace_graph") { ++state.reads; persist(); return graph(); }
        if (command === "get_client_config") return '{"mcpServers":{}}';
        if (command === "detect_ai_clients") return { installedCount: state.installed.length, clients: ["codex", "claude", "cursor"].map((id) => ({ id, name: names[id], description: "Synthetic AI client", surfaces: ["CLI", "IDE"], detected: true, evidence: [], configPath: "C:/fixture/client.json", format: "JSON", docsUrl: "", restartHint: "Restart to reload configuration.", added: [], connected: state.clients.includes(id) ? state.installed.filter((mcpId) => edge(id, mcpId).connected).map((mcpId) => `xim3k-${mcpId}`) : [], conflicts: [], problem: null, canConnect: !state.clients.includes(id), autoSyncEnabled: state.clients.includes(id), undoAvailable: false, disconnectAvailable: state.clients.includes(id), lastConnectedAt: null, runtime })) };
        if (command === "set_workspace_connection") {
          state.calls.push(structuredClone(args)); persist();
          await new Promise((resolve) => setTimeout(resolve, state.delay));
          if (state.failNext) { state.failNext = false; persist(); throw new Error("Fixture write refused. No settings changed."); }
          const key = `${args.clientId}:${args.mcpId}`;
          state.excluded = state.excluded.filter((item) => item !== key);
          if (!args.enabled) state.excluded.push(key);
          persist(); return { ...args, changed: true, message: "Connection saved.", runtime: { ...runtime, running: args.clientId === "codex", restartRequired: args.clientId === "codex" } };
        }
        if (command === "connect_ai_client") { if (!state.clients.includes(args.clientId)) state.clients.push(args.clientId); persist(); return { clientId: args.clientId, added: [], unchanged: [], conflicts: [], backupPath: null, operationId: null, message: "Client connected.", runtime }; }
        if (command === "open_external") { window.__openedExternal = args.url; return; }
        if (command === "plugin:window|is_focused") return true;
        if (command === "plugin:window|close") {
          state.closeRequests = (state.closeRequests || 0) + 1; persist();
          for (const [id, listener] of listeners) if (listener.event === "tauri://close-requested") {
            const callback = callbacks.get(listener.handler);
            if (callback) await callback({ event: listener.event, id, payload: null });
          }
          return;
        }
        if (command === "plugin:window|destroy") { state.destroyed = (state.destroyed || 0) + 1; persist(); return; }
        if (command === "plugin:event|listen") { const id = ++sequence; listeners.set(id, args); return id; }
        if (command === "plugin:event|unlisten") { listeners.delete(args.eventId); return; }
        if (command.startsWith("plugin:event|")) return ++sequence;
        if (command.startsWith("plugin:window|")) return false;
        throw new Error(`Unexpected fixture command: ${command}`);
      },
    };
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  await page.goto(url);
  const check = async (name, work) => { await work(); checks.push(name); console.log(`PASS ${name}`); };
  const openGraph = () => page.getByRole("button", { name: "Open personal workspace", exact: true }).click();
  const route = (source, client) => page.getByRole("switch", { name: `${source} to ${client}`, exact: true });
  const idle = () => page.waitForFunction(() => document.querySelector(".workspace-graph-shell")?.getAttribute("aria-busy") === "false");
  const dragBy = async (locator, dx, dy) => {
    const rect = await locator.boundingBox(); assert.ok(rect);
    const start = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    await page.mouse.move(start.x, start.y); await page.mouse.down(); await page.mouse.move(start.x + dx, start.y + dy, { steps: 12 }); await page.mouse.up();
  };
  await check("project link, development badge and first-install introduction", async () => {
    await page.locator(".mcp-card").first().waitFor();
    await page.locator(".github-link").click();
    assert.equal(await page.evaluate(() => window.__openedExternal), "https://github.com/Ximeeek/xim3k-hub");
    assert.equal(await page.locator(".development-badge").count(), 1);
    await page.getByRole("button", { name: "View Stack Overflow details", exact: true }).click();
    assert.match(await page.locator(".development-note").innerText(), /may not work as expected/);
    await page.getByRole("button", { name: "Close dialog", exact: true }).click();
    await page.getByRole("complementary", { name: "Your connection map is ready" }).waitFor();
    await page.getByRole("button", { name: "Explore your map", exact: true }).click();
    assert.equal(await page.locator(".workspace-introduction").count(), 0);
  });
  await check("only explicitly connected clients appear; saved links never claim active calls", async () => {
    await page.locator(".workspace-node.client").first().waitFor();
    assert.equal(await page.locator(".workspace-node.source").count(), 3);
    assert.equal(await page.locator(".workspace-node.client").count(), 2);
    assert.equal(await page.locator(".workspace-wire:not(.preview)").count(), 6);
    assert.match(await page.locator(".workspace-inspector-foot").innerText(), /do not indicate active MCP calls/);
    await page.mouse.move(1000, 70); await page.waitForTimeout(300);
    await privateScreenshot(page, { path: "artifacts/private/workspace-dark.png", fullPage: true });
  });
  await check("live MCP work locks disconnection and animates the active route", async () => {
    await page.getByRole("button", { name: "Select Reddit", exact: true }).click();
    const before = (await page.evaluate(() => window.__workspaceFixture.state())).calls.length;
    await page.evaluate(() => window.__workspaceFixture.active("reddit"));
    await page.waitForFunction(() => document.querySelector(".workspace-wire.working") && document.querySelector(".workspace-node.source.is-working"));
    const toggle = route("Reddit", "Codex");
    await page.getByText("Active call · Codex", { exact: true }).waitFor();
    assert.equal(await toggle.isDisabled(), true);
    assert.equal((await page.evaluate(() => window.__workspaceFixture.state())).calls.length, before);
    await page.evaluate(() => window.__workspaceFixture.active(null));
    await page.waitForFunction(() => !document.querySelector(".workspace-wire.working") && !document.querySelector('[aria-label="Reddit to Codex"]').disabled);
    assert.equal((await page.evaluate(() => window.__workspaceFixture.state())).calls.length, before);
    await page.evaluate(() => window.__workspaceFixture.unknown("reddit"));
    await page.locator(".workspace-active-note.is-unknown").waitFor();
    assert.equal(await toggle.isDisabled(), true);
    await page.evaluate(() => window.__workspaceFixture.unknown(null));
    await page.waitForFunction(() => !document.querySelector('[aria-label="Reddit to Codex"]').disabled);
    assert.equal((await page.evaluate(() => window.__workspaceFixture.state())).calls.length, before);
  });
  await check("selective disconnection persists through navigation and reload without repeated writes", async () => {
    await page.getByRole("button", { name: "Select UnknownCheats", exact: true }).click();
    const toggle = route("UnknownCheats", "Codex");
    assert.equal(await toggle.getAttribute("aria-checked"), "true");
    await toggle.click();
    await page.waitForFunction(() => document.querySelector('[aria-label="UnknownCheats to Codex"]').getAttribute("aria-checked") === "false");
    assert.equal(await page.locator(".workspace-wire:not(.preview)").count(), 5);
    await page.waitForFunction(() => document.querySelector(".workspace-graph-shell").getAttribute("aria-busy") === "false");
    await page.reload(); await openGraph();
    await page.getByRole("button", { name: "Select UnknownCheats", exact: true }).click();
    assert.equal(await route("UnknownCheats", "Codex").getAttribute("aria-checked"), "false");
    assert.equal((await page.evaluate(() => window.__workspaceFixture.state())).calls.length, 1);
    assert.equal(await page.locator(".workspace-introduction").count(), 0);
  });
  await check("pointer drag and keyboard ports both create a real saved connection", async () => {
    const from = await page.getByRole("button", { name: "Link UnknownCheats to a client", exact: true }).boundingBox();
    const to = await page.locator('[data-workspace-client="codex"]').boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await page.mouse.down();
    await page.mouse.move(to.x + 30, to.y + to.height / 2, { steps: 12 }); await page.mouse.up();
    await page.waitForFunction(() => !window.__workspaceFixture.state().excluded.includes("codex:unknowncheats"));
    await page.waitForFunction(() => document.querySelectorAll(".workspace-wire:not(.preview)").length === 6);
    assert.equal(await page.locator(".workspace-link-hint").count(), 0, "a completed pointer drag must not leave keyboard link mode armed");
    await route("UnknownCheats", "Codex").click();
    await page.waitForFunction(() => window.__workspaceFixture.state().excluded.includes("codex:unknowncheats"));
    await page.getByRole("button", { name: "Link UnknownCheats to a client", exact: true }).focus(); await page.keyboard.press("Enter");
    const input = page.getByRole("button", { name: "Connect selected MCP to Codex", exact: true });
    await input.focus(); await page.keyboard.press("Enter");
    await page.waitForFunction(() => !window.__workspaceFixture.state().excluded.includes("codex:unknowncheats"));
  });
  await check("failed writes retain authoritative edges; connect-all only repairs missing links", async () => {
    await page.waitForFunction(() => !document.querySelector(".workspace-graph-shell").getAttribute("aria-busy") || document.querySelector(".workspace-graph-shell").getAttribute("aria-busy") === "false");
    await page.evaluate(() => window.__workspaceFixture.failNext());
    await route("UnknownCheats", "Codex").click();
    await page.waitForFunction(() => document.querySelector(".workspace-feedback").textContent.includes("refused"));
    assert.equal(await route("UnknownCheats", "Codex").getAttribute("aria-checked"), "true");
    await route("UnknownCheats", "Codex").click();
    await page.waitForFunction(() => document.querySelector('[aria-label="UnknownCheats to Codex"]').getAttribute("aria-checked") === "false");
    await page.waitForFunction(() => document.querySelector(".workspace-graph-shell").getAttribute("aria-busy") === "false");
    const before = (await page.evaluate(() => window.__workspaceFixture.state())).calls.length;
    await page.getByRole("button", { name: "Connect to all clients", exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[aria-label="UnknownCheats to Codex"]').getAttribute("aria-checked") === "true");
    await page.waitForFunction(() => document.querySelector(".workspace-graph-shell").getAttribute("aria-busy") === "false");
    assert.equal((await page.evaluate(() => window.__workspaceFixture.state())).calls.length, before + 1);
  });
  await check("AI clients Connect adds a graph destination with all installed MCPs", async () => {
    await page.getByRole("button", { name: "Manage AI clients", exact: true }).click();
    await page.locator('[data-client-id="cursor"]').getByRole("button", { name: "Connect to Cursor", exact: true }).click();
    await page.locator('[data-client-id="cursor"]').getByRole("button", { name: "Cursor configured", exact: true }).waitFor();
    await openGraph();
    await page.waitForFunction(() => document.querySelectorAll(".workspace-node.client").length === 3);
    assert.equal(await page.locator(".workspace-wire:not(.preview)").count(), 9);
    await page.mouse.move(1000, 70); await page.waitForTimeout(300);
    await privateScreenshot(page, { path: "artifacts/private/workspace-connections.png", fullPage: true });
  });
  await check("fit/zoom and minimum-window layout stay contained in both themes", async () => {
    await page.getByRole("button", { name: "Zoom in", exact: true }).click();
    await page.getByRole("button", { name: "Fit graph", exact: true }).click();
    for (const [width, height] of [[1160, 760], [1440, 960]]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(250);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await page.locator(".workspace-canvas").evaluate((node) => node.clientHeight >= 400), true);
      await page.locator(".theme-toggle").click();
      await page.getByRole("button", { name: "Select Stack Overflow", exact: true }).click();
    }
  });
  await check("MCP and client nodes drag freely, track their wires, persist, cancel and reset", async () => {
    await idle(); await page.getByRole("button", { name: "Reset graph layout", exact: true }).click();
    const source = page.locator('[data-workspace-source="unknowncheats"]');
    const before = await source.boundingBox();
    const pathBefore = await page.locator(".workspace-wire").first().getAttribute("d");
    await dragBy(source.locator(".workspace-node-main"), 64, -35);
    const after = await source.boundingBox();
    assert.ok(Math.abs(after.x - before.x - 64) < 2); assert.ok(Math.abs(after.y - before.y + 35) < 2);
    assert.notEqual(await page.locator(".workspace-wire").first().getAttribute("d"), pathBefore);
    const client = page.locator('[data-workspace-client="codex"]');
    const clientBefore = await client.boundingBox();
    await dragBy(client.locator(".workspace-node-main"), -60, 40);
    assert.ok(Math.abs((await client.boundingBox()).x - clientBefore.x + 60) < 2);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("xim3k-hub:graph-positions:v1")));
    assert.ok(saved["mcp:unknowncheats"]); assert.ok(saved["client:codex"]);
    await page.getByRole("button", { name: "AI clients", exact: true }).click(); await openGraph();
    assert.ok(Math.abs(await source.evaluate((node) => parseFloat(node.style.left)) - saved["mcp:unknowncheats"].x) < .01);
    const rect = await source.boundingBox();
    await page.mouse.move(rect.x + 50, rect.y + 25); await page.mouse.down(); await page.mouse.move(rect.x + 100, rect.y + 75);
    await page.keyboard.press("Escape"); await page.mouse.up();
    assert.ok(Math.abs(await source.evaluate((node) => parseFloat(node.style.left)) - saved["mcp:unknowncheats"].x) < .01);
    await page.reload(); await openGraph();
    assert.ok(Math.abs(await source.evaluate((node) => parseFloat(node.style.left)) - saved["mcp:unknowncheats"].x) < .01);
    await source.locator("button.workspace-node-main").focus(); await page.keyboard.press("ArrowRight");
    assert.ok(Math.abs(await source.evaluate((node) => parseFloat(node.style.left)) - saved["mcp:unknowncheats"].x - 16) < .01);
    await page.getByRole("button", { name: "Reset graph layout", exact: true }).click();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("xim3k-hub:graph-positions:v1"))), {});
  });
  await check("client endpoint dragging disconnects only the selected MCP; return and Escape cancel", async () => {
    await page.getByRole("button", { name: "Select UnknownCheats", exact: true }).click();
    const port = page.getByRole("button", { name: "Drag to disconnect UnknownCheats from Codex", exact: true });
    const before = await page.evaluate(() => window.__workspaceFixture.state().calls.length);
    const rect = await port.boundingBox(), x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x - 50, y + 25); await page.mouse.move(x, y); await page.mouse.up();
    assert.equal(await page.evaluate(() => window.__workspaceFixture.state().calls.length), before);
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x - 50, y + 25); await page.keyboard.press("Escape"); await page.mouse.up();
    assert.equal(await page.evaluate(() => window.__workspaceFixture.state().calls.length), before);
    await dragBy(port, -65, 35); await idle();
    assert.equal(await route("UnknownCheats", "Codex").getAttribute("aria-checked"), "false");
    assert.equal((await page.evaluate(() => window.__workspaceFixture.state())).calls.length, before + 1);
    assert.equal((await page.evaluate(() => window.__workspaceFixture.state())).calls.at(-1).mcpId, "unknowncheats");
    await route("UnknownCheats", "Codex").click(); await idle();
  });
  await check("plain wheel zoom anchors the pointer and does not scroll the page or reset on refresh", async () => {
    const canvas = page.locator(".workspace-canvas");
    const rect = await canvas.boundingBox();
    const transform = () => page.locator(".workspace-stage").evaluate((node) => {
      const matrix = new DOMMatrix(getComputedStyle(node).transform); return { scale: matrix.a, x: matrix.e, y: matrix.f };
    });
    const before = await transform();
    const anchor = { x: rect.width * .55, y: rect.height * .4 };
    const scroll = await page.evaluate(() => Array.from(document.querySelectorAll("*")).filter((el) => el.scrollTop).map((el) => el.scrollTop));
    await canvas.evaluate((node) => node.addEventListener("wheel", (event) => {
      const rect = node.getBoundingClientRect(); window.__lastGraphWheel = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }, { once: true }));
    await page.mouse.move(rect.x + anchor.x, rect.y + anchor.y); await page.mouse.wheel(0, -170); await page.waitForTimeout(100);
    const after = await transform();
    const actualAnchor = await page.evaluate(() => window.__lastGraphWheel);
    assert.ok(after.scale > before.scale);
    assert.ok(Math.abs((actualAnchor.x - after.x) / after.scale - (actualAnchor.x - before.x) / before.scale) < .01, JSON.stringify({ before, after, actualAnchor }));
    assert.ok(Math.abs((actualAnchor.y - after.y) / after.scale - (actualAnchor.y - before.y) / before.scale) < .01, JSON.stringify({ before, after, actualAnchor }));
    assert.deepEqual(await page.evaluate(() => Array.from(document.querySelectorAll("*")).filter((el) => el.scrollTop).map((el) => el.scrollTop)), scroll);
    await page.mouse.wheel(0, 170); await page.waitForTimeout(100);
    assert.ok(Math.abs((await transform()).scale - before.scale) < .001);
    const afterRoundTrip = await transform();
    const reads = await page.evaluate(() => window.__workspaceFixture.state().reads);
    await page.waitForFunction((count) => window.__workspaceFixture.state().reads > count, reads, { timeout: 8000 });
    assert.deepEqual(await transform(), afterRoundTrip);
    await page.getByRole("button", { name: "Fit graph", exact: true }).click();
  });
  await check("six slow connection writes never block switches and finish after tab navigation", async () => {
    await page.evaluate(() => { window.__workspaceFixture.six(); window.__workspaceFixture.delay(600); });
    await page.reload(); await openGraph();
    await page.getByRole("button", { name: "Select Codex", exact: true }).click();
    const toggleBefore = await route("Reddit", "Codex").boundingBox();
    const names = ["UnknownCheats", "Reddit", "Stack Overflow", "bugbounty.forum", "Underc0de", "elhacker.net"];
    const before = await page.evaluate(() => window.__workspaceFixture.state().calls.length);
    const start = Date.now();
    for (const source of names) {
      const toggle = route(source, "Codex"); await toggle.click();
      assert.equal(await toggle.getAttribute("aria-checked"), "false");
      assert.equal(await toggle.isEnabled(), true);
    }
    measurements.sixEdits = { uiInteractionMs: Date.now() - start, simulatedWriteDelayMs: 600, edges: 6 };
    assert.ok(measurements.sixEdits.uiInteractionMs < 2000, "six clicks must not wait for six 600ms writes");
    assert.equal(await page.locator(".workspace-graph-shell").getAttribute("aria-busy"), "true");
    await page.getByRole("button", { name: "AI clients", exact: true }).click(); await openGraph();
    await page.getByRole("button", { name: "Select Codex", exact: true }).click();
    for (const source of names) assert.equal(await route(source, "Codex").getAttribute("aria-checked"), "false");
    await idle();
    const toggleAfter = await route("Reddit", "Codex").boundingBox();
    assert.ok(Math.abs(toggleAfter.y - toggleBefore.y) < 1, "restart feedback must not move the connection switches");
    assert.equal(await page.evaluate(() => window.__workspaceFixture.state().calls.length), before + 6);
    await page.evaluate(() => window.__workspaceFixture.delay(150));
    for (const source of names) await route(source, "Codex").click();
    await idle();
    await page.reload(); await openGraph();
    assert.equal(await page.locator(".workspace-wire:not(.preview)").count(), 18);
  });
  await check("normal window closing waits until queued connection writes have finished", async () => {
    await page.getByRole("button", { name: "Select Codex", exact: true }).click();
    await page.evaluate(() => window.__workspaceFixture.delay(800));
    await route("Reddit", "Codex").click();
    await page.getByRole("button", { name: "Close window", exact: true }).click();
    assert.equal((await page.evaluate(() => window.__workspaceFixture.state())).destroyed || 0, 0);
    await page.waitForFunction(() => window.__workspaceFixture.state().destroyed === 1);
    const state = await page.evaluate(() => window.__workspaceFixture.state());
    assert.equal(state.closeRequests, 2);
    assert.ok(state.excluded.includes("codex:reddit"));
    await page.evaluate(() => window.__workspaceFixture.delay(150));
    await route("Reddit", "Codex").click(); await idle();
  });
  await check("large client collections fit and completely disconnected workspaces explain enrollment", async () => {
    await page.evaluate(() => window.__workspaceFixture.many());
    await page.getByRole("button", { name: "AI clients", exact: true }).click(); await openGraph();
    await page.waitForFunction(() => document.querySelectorAll(".workspace-node.client").length === 18);
    assert.equal(await page.locator(".workspace-wire:not(.preview)").count(), 108);
    await page.getByRole("button", { name: "Fit graph", exact: true }).click();
    await page.evaluate(() => window.__workspaceFixture.clear());
    await page.getByRole("button", { name: "AI clients", exact: true }).click(); await openGraph();
    await page.getByRole("button", { name: "Open AI clients", exact: true }).waitFor();
    assert.equal(await page.locator(".workspace-node.client").count(), 0);
  });
  assert.deepEqual(errors, []);
  await mkdir("artifacts", { recursive: true });
  await writeFile("artifacts/workspace-ui-smoke.json", JSON.stringify({ testedAt: new Date().toISOString(), boundary: "Built frontend + synthetic IPC; no personal configs or production process", checks, measurements, pageErrors: errors }, null, 2) + "\n");
} finally { await browser?.close(); await new Promise((resolve) => server.close(resolve)); }
