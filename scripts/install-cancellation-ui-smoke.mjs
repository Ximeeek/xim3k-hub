/** Controlled frontend IPC fixture. No native processes, downloads, or personal configs. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { privateScreenshot } from "./privacy.mjs";

const directory = path.resolve("dist");
const contentTypes = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png" };
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    const file = path.resolve(directory, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!file.startsWith(directory + path.sep)) { response.writeHead(403).end(); return; }
    response.writeHead(200, { "Content-Type": contentTypes[path.extname(file)] || "application/octet-stream" }).end(await readFile(file));
  } catch { response.writeHead(404).end(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const executablePath = [
  path.join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
  path.join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
].find(existsSync);
assert.ok(executablePath, "A local Chromium browser is needed.");
const catalog = [
  ["unknowncheats", "UnknownCheats"], ["reddit", "Reddit"], ["bugbounty-forum", "bugbounty.forum"],
  ["underc0de", "Underc0de"], ["elhacker", "elhacker.net"],
].map(([id, name]) => ({ id, name, repository: `https://github.com/example/${id}`, description: "Controlled install fixture.", category: "hacking-mcp", tags: ["Research"], transport: "stdio", installed: false, updateAvailable: false, configFields: [] }));
let browser;
const checks = [];
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(({ catalog }) => {
    localStorage.setItem("xim3k-hub:app-updates", "off");
    window.isTauri = true;
    let sequence = 0;
    const callbacks = new Map();
    const listeners = new Map();
    const jobs = new Map();
    const dashboard = { catalog, preferences: { autoUpdate: false }, runtime: { ready: true, nodeVersion: "22.0.0" }, activity: [], busy: [] };
    const copyDashboard = () => structuredClone({ ...dashboard, busy: [...jobs.values()].map(({ resolve, reject, ...job }) => job) });
    const emit = (event, payload) => {
      for (const [id, listener] of listeners) if (listener.event === event) callbacks.get(listener.handler)?.({ event, id, payload });
    };
    const stage = (id, stage, extra = {}) => {
      const job = jobs.get(id);
      if (!job) throw new Error(`Missing fixture job ${id}`);
      Object.assign(job, { stage, ...extra });
      emit("hub:progress", { id, stage, message: `${stage} fixture`, operationId: job.operationId, cancellable: job.cancellable, cancelRequested: job.cancelRequested, percent: 35 });
    };
    window.__installFixture = {
      cancelCalls: [], rejectNextCancel: false, ipc: [],
      jobs: () => [...jobs.values()].map(({ resolve, reject, ...job }) => job),
      stage,
      finish(id, cancelled = false) {
        const job = jobs.get(id);
        if (!job) throw new Error(`Missing fixture job ${id}`);
        jobs.delete(id);
        if (cancelled) {
          emit("hub:progress", { id, stage: "cancelled", message: "Installation cancelled.", operationId: job.operationId, cancellable: false });
          job.reject("Installation cancelled. Your previous version and settings are unchanged.");
        } else {
          dashboard.catalog.find((item) => item.id === id).installed = true;
          emit("hub:progress", { id, stage: "complete", message: "Ready", operationId: job.operationId, cancellable: false, percent: 100 });
          job.resolve(copyDashboard());
        }
      },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_, id) => listeners.delete(id) };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback(callback) { const id = ++sequence; callbacks.set(id, callback); return id; },
      unregisterCallback(id) { callbacks.delete(id); },
      async invoke(command, args = {}) {
        window.__installFixture.ipc.push(command);
        if (command === "get_dashboard") return copyDashboard();
        if (command === "get_mcp_usage") return [];
        if (command === "plugin:event|listen") { const id = ++sequence; listeners.set(id, args); return id; }
        if (command === "plugin:event|unlisten") { listeners.delete(args.eventId); return; }
        if (command === "plugin:window|is_maximized") return false;
        if (command === "plugin:window|is_focused") return true;
        if (command === "install_mcp") {
          return new Promise((resolve, reject) => {
            jobs.set(args.id, { id: args.id, operationId: `generation-${++sequence}`, stage: "downloading", cancellable: true, cancelRequested: false, resolve, reject });
            stage(args.id, "downloading");
          });
        }
        if (command === "cancel_mcp_install") {
          window.__installFixture.cancelCalls.push(structuredClone(args));
          const job = jobs.get(args.id);
          if (window.__installFixture.rejectNextCancel) {
            window.__installFixture.rejectNextCancel = false;
            stage(args.id, "activating", { cancellable: false });
            return { accepted: false, message: "This installation is finishing activation and can no longer be cancelled." };
          }
          if (!job || job.operationId !== args.operationId) return { accepted: false, message: "This installation has already finished or was replaced." };
          job.cancelRequested = true;
          return { accepted: true, message: "Cancelling this installation…" };
        }
        throw new Error(`Unexpected fixture IPC: ${command}`);
      },
    };
  }, { catalog });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const card = (id) => page.locator(`[data-mcp-id="${id}"]`);
  const cancel = (id) => card(id).getByRole("button", { name: `Cancel ${catalog.find((item) => item.id === id).name} installation`, exact: true });
  const check = async (name, run) => { await run(); checks.push(name); console.log(`PASS ${name}`); };
  await check("all five Install actions remain concurrent", async () => {
    await page.getByRole("button", { name: /Install all/ }).click();
    await page.waitForFunction(() => window.__installFixture.jobs().length === 5);
    for (const { id } of catalog) await cancel(id).waitFor();
    assert.equal(await page.locator(".card-busy").count(), 5);
  });
  let oldGeneration;
  await check("cancel targets only one generation and keeps Cancelling until native termination", async () => {
    oldGeneration = await page.evaluate(() => window.__installFixture.jobs().find((job) => job.id === "reddit").operationId);
    await cancel("reddit").click();
    await card("reddit").getByRole("button", { name: "Cancelling…", exact: true }).waitFor();
    assert.equal(await cancel("reddit").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__installFixture.cancelCalls), [{ id: "reddit", operationId: oldGeneration }]);
    assert.equal(await page.evaluate(() => window.__installFixture.jobs().length), 5);
    await page.evaluate(() => window.__installFixture.stage("unknowncheats", "dependencies"));
    await card("unknowncheats").getByRole("button", { name: "Installing dependencies…", exact: true }).waitFor();
    assert.equal(await page.locator(".card-busy").count(), 5);
    await mkdir("artifacts/screenshots-install-cancellation", { recursive: true });
    await privateScreenshot(page, { path: "artifacts/screenshots-install-cancellation/01-parallel-cancel-dev.png" });
  });
  await check("cancelled job resets to Install while the other four continue", async () => {
    await page.evaluate(() => window.__installFixture.finish("reddit", true));
    await card("reddit").getByRole("button", { name: "Install", exact: true }).waitFor();
    assert.equal(await page.locator(".card-busy").count(), 4);
    assert.equal(await page.locator(".toast.error").count(), 0);
    assert.equal(await page.evaluate(() => window.__installFixture.jobs().length), 4);
  });
  await check("retry receives a fresh cancellation generation", async () => {
    await card("reddit").getByRole("button", { name: "Install", exact: true }).click();
    await cancel("reddit").waitFor();
    const nextGeneration = await page.evaluate(() => window.__installFixture.jobs().find((job) => job.id === "reddit").operationId);
    assert.notEqual(nextGeneration, oldGeneration);
    await cancel("reddit").click();
    const calls = await page.evaluate(() => window.__installFixture.cancelCalls);
    assert.deepEqual(calls.at(-1), { id: "reddit", operationId: nextGeneration });
    await page.evaluate(() => window.__installFixture.finish("reddit", true));
    await card("reddit").getByRole("button", { name: "Install", exact: true }).waitFor();
  });
  await check("activation removes card and transfer cancellation controls", async () => {
    await page.evaluate(() => window.__installFixture.stage("unknowncheats", "activating", { cancellable: false }));
    await card("unknowncheats").getByRole("button", { name: "Activating…", exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Cancel UnknownCheats installation", exact: true }).count(), 0);
    await page.evaluate(() => window.__installFixture.finish("unknowncheats"));
    await card("unknowncheats").getByRole("button", { name: "Connect", exact: true }).waitFor();
  });
  await check("late native rejection recovers from Cancelling to activation", async () => {
    await page.evaluate(() => { window.__installFixture.rejectNextCancel = true; });
    await cancel("underc0de").click();
    await card("underc0de").getByRole("button", { name: "Activating…", exact: true }).waitFor();
    assert.equal(await card("underc0de").getByRole("button", { name: "Cancelling…", exact: true }).count(), 0);
    assert.equal(await cancel("underc0de").count(), 0);
    await page.evaluate(() => window.__installFixture.finish("underc0de"));
    await card("underc0de").getByRole("button", { name: "Connect", exact: true }).waitFor();
  });
  await check("remaining peers finish independently and all transfer controls clear", async () => {
    await page.evaluate(() => {
      window.__installFixture.finish("bugbounty-forum");
      window.__installFixture.finish("elhacker");
    });
    await card("bugbounty-forum").getByRole("button", { name: "Connect", exact: true }).waitFor();
    await card("elhacker").getByRole("button", { name: "Connect", exact: true }).waitFor();
    assert.equal(await page.locator(".card-busy").count(), 0);
    assert.equal(await page.getByRole("region", { name: "Tool operations", exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => window.__installFixture.jobs().length), 0);
  });
  assert.deepEqual(errors, []);
  await mkdir("artifacts", { recursive: true });
  await writeFile("artifacts/install-cancellation-ui-smoke.json", JSON.stringify({ testedAt: new Date().toISOString(), nativeIpc: false, ipcMocked: true, realDownloads: false, personalConfigsTouched: false, checks, pageErrors: errors }, null, 2) + "\n");
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
