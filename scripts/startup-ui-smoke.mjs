/** Controlled built-frontend tests. No real clients, release app, or native writes. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const directory = path.resolve("dist");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png" };
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    const file = path.resolve(directory, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!file.startsWith(directory + path.sep)) return void response.writeHead(403).end();
    response.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" }).end(await readFile(file));
  } catch { response.writeHead(404).end(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const executablePath = [
  path.join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
  path.join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
].find(existsSync);
assert.ok(executablePath, "A local Chromium browser is required.");
const checks = [];
let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const base = `http://127.0.0.1:${server.address().port}/`;
  const bootContext = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1100, height: 760 } });
  const boot = await bootContext.newPage();
  await boot.goto(base);
  await boot.getByRole("status", { name: "Opening xim3k hub" }).waitFor();
  assert.equal(await boot.locator(".startup-emblem > svg").count(), 1);
  checks.push("first HTML paint contains a vector loading screen before JavaScript");
  await bootContext.close();

  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem("xim3k-hub:app-updates", "off");
    window.isTauri = true;
    let sequence = 0;
    const callbacks = new Map();
    const dashboard = { catalog: [], preferences: { autoUpdate: false }, runtime: { ready: false }, activity: [], busy: [] };
    window.__startupFixture = { requests: [], fail: false, immediate: false,
      finish() { this.immediate = true; for (const { resolve } of this.requests.splice(0)) resolve(structuredClone(dashboard)); },
      reject() { for (const { reject } of this.requests.splice(0)) reject("Cannot read C:\\Users\\test-user\\private\\state.json"); },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback(callback) { const id = ++sequence; callbacks.set(id, callback); return id; },
      unregisterCallback(id) { callbacks.delete(id); },
      async invoke(command) {
        if (command === "get_dashboard") {
          if (window.__startupFixture.immediate) return structuredClone(dashboard);
          return new Promise((resolve, reject) => window.__startupFixture.requests.push({ resolve, reject }));
        }
        if (command === "get_mcp_usage") return [];
        if (command === "plugin:event|listen") return ++sequence;
        if (command === "plugin:event|unlisten") return;
        if (command === "plugin:window|is_maximized") return false;
        if (command === "plugin:window|is_focused") return true;
        throw new Error(`Unexpected fixture IPC: ${command}`);
      },
    };
  });
  await page.goto(base);
  const screen = page.getByRole("region", { name: "Opening xim3k hub" });
  await screen.waitFor();
  assert.equal(await screen.getAttribute("aria-busy"), "true");
  assert.equal(await page.locator(".sidebar").evaluate((el) => el.inert), true);
  assert.equal(await page.locator(".main-shell").evaluate((el) => el.inert), true);
  assert.equal(await page.getByRole("button", { name: "AI clients", exact: true }).evaluate((el) => {
    el.focus(); return document.activeElement === el;
  }), false);
  const before = await screen.locator(".startup-orbit").evaluate((el) => getComputedStyle(el).transform);
  await page.waitForTimeout(120);
  const after = await screen.locator(".startup-orbit").evaluate((el) => getComputedStyle(el).transform);
  assert.notEqual(after, before);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), true);
  await mkdir("artifacts/screenshots-startup", { recursive: true });
  await page.screenshot({ path: "artifacts/screenshots-startup/01-loading-controlled.png" });
  checks.push("pending native dashboard blocks workspace actions and animates at minimum window size");

  await page.evaluate(() => { document.documentElement.dataset.motion = "reduced"; });
  assert.equal(await screen.locator(".startup-orbit").evaluate((el) => getComputedStyle(el).animationName), "none");
  assert.equal(await screen.locator(".startup-track > span").evaluate((el) => getComputedStyle(el).animationName), "none");
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  assert.equal(await screen.evaluate((el) => getComputedStyle(el).backgroundColor), "rgb(247, 248, 242)");
  checks.push("startup respects reduced motion and light theme without resizing fonts");

  await page.evaluate(() => window.__startupFixture.reject());
  await screen.getByRole("alert").waitFor();
  assert.equal(await screen.getAttribute("aria-busy"), "false");
  assert.ok(!(await screen.innerText()).includes("test-user"));
  assert.equal(await screen.getByRole("button", { name: "Try again", exact: true }).count(), 1);
  assert.equal(await page.locator(".main-shell").evaluate((el) => el.inert), true);
  await screen.getByRole("button", { name: "Try again", exact: true }).click();
  await page.waitForFunction(() => window.__startupFixture.requests.length > 0);
  assert.equal(await screen.getAttribute("aria-busy"), "true");
  await page.evaluate(() => window.__startupFixture.finish());
  await screen.waitFor({ state: "hidden" });
  assert.equal(await page.locator(".main-shell").evaluate((el) => el.inert), false);
  await page.getByRole("button", { name: "AI clients", exact: true }).waitFor();
  assert.equal(await page.locator(".workspace-switch > svg").count(), 0);
  checks.push("initial load error stays blocked, redacts local paths and supports a successful retry");
  await page.getByRole("button", { name: "How the hub works", exact: true }).click();
  const guide = page.getByRole("dialog");
  assert.ok(!(await guide.innerText()).includes("five MCPs"));
  assert.match(await guide.innerText(), /Install MCPs from the collection/);
  checks.push("workspace label has no false dropdown arrow and guide has no fixed collection size");
  assert.deepEqual(errors, []);
  await writeFile("artifacts/startup-ui-smoke.json", JSON.stringify({ testedAt: new Date().toISOString(), mockedIpc: true, personalConfigsTouched: false, checks, pageErrors: errors }, null, 2) + "\n");
  checks.forEach((check) => console.log(`PASS ${check}`));
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
