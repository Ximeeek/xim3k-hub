/** Built frontend with controlled IPC; no personal configuration or credentials. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const root = path.resolve("dist");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png" };
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    const file = path.resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!file.startsWith(root + path.sep)) return void response.writeHead(403).end();
    response.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" }).end(await readFile(file));
  } catch { response.writeHead(404).end(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
  const executablePath = [
    path.join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
    path.join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
  ].find(existsSync);
  assert.ok(executablePath, "A local Chromium browser is required.");
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  const spec = JSON.parse(await readFile("src-tauri/resources/reddit.setup.json", "utf8"));
  const errors = [];
  const checks = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(({ spec }) => {
    localStorage.setItem("xim3k-hub:app-updates", "off");
    window.isTauri = true;
    let sequence = 0;
    let installed = false;
    let env = {};
    const saved = [];
    const urls = [];
    window.__setupFixture = { snapshot: () => structuredClone({ saved, urls, env }) };
    const dashboard = () => ({ catalog: [{ id: "reddit", name: "Reddit", repository: "https://github.com/Ximeeek/reddit-hacking-mcp",
      description: "Controlled Reddit setup fixture.", category: "hacking-mcp", tags: ["Research"], transport: "stdio",
      installed, installedVersion: installed ? "1.0.0" : null, updateAvailable: false, configFields: spec.fields, setup: spec }],
      preferences: { autoUpdate: false }, runtime: { ready: true }, activity: [], busy: [] });
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback() { return ++sequence; }, unregisterCallback() {},
      async invoke(command, args = {}) {
        if (command === "get_dashboard") return structuredClone(dashboard());
        if (command === "get_mcp_usage") return [];
        if (command === "plugin:event|listen") return ++sequence;
        if (command === "plugin:event|unlisten") return;
        if (command === "plugin:window|is_maximized") return false;
        if (command === "plugin:window|is_focused") return true;
        if (command === "install_mcp") { installed = true; return structuredClone(dashboard()); }
        if (command === "get_mcp_config") return structuredClone(env);
        if (command === "save_mcp_setup" || command === "save_mcp_config") {
          env = structuredClone(args.env); saved.push({ command, profileId: args.profileId });
          return structuredClone(dashboard());
        }
        if (command === "open_external") { urls.push(args.url); return; }
        throw new Error(`Unexpected fixture IPC: ${command}`);
      },
    };
  }, { spec });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.locator(".github-link").click();
  assert.deepEqual((await page.evaluate(() => window.__setupFixture.snapshot())).urls, ["https://github.com/Ximeeek/xim3k-hub"]);
  checks.push("top-bar GitHub opens the project repository");
  await page.locator('[data-mcp-id="reddit"]').getByRole("button", { name: "Install", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Choose how Reddit connects", { exact: true }).waitFor();
  const mode = dialog.getByRole("combobox", { name: "Connection mode" });
  await mode.waitFor();
  assert.match(await mode.innerText(), /Archive research/);
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await page.waitForFunction(() => window.__setupFixture.snapshot().saved.length === 1);
  assert.equal((await page.evaluate(() => window.__setupFixture.snapshot())).env.REDDIT_SEARCH_BACKEND, "arctic");
  checks.push("first install automatically opens setup and saves credential-free archive mode");
  const choose = async (id) => {
    await mode.click();
    await page.getByRole("option", { name: spec.profiles.find((profile) => profile.id === id).label, exact: true }).click();
  };
  await choose("oauth-token");
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  assert.match(await dialog.getByRole("alert").innerText(), /OAuth access token is required/);
  assert.equal((await page.evaluate(() => window.__setupFixture.snapshot())).saved.length, 1);
  const token = dialog.getByPlaceholder("Your Reddit OAuth token", { exact: true });
  assert.equal(await token.getAttribute("type"), "password");
  await token.fill("synthetic-fixture-value");
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await page.waitForFunction(() => window.__setupFixture.snapshot().saved.length === 2);
  assert.equal((await page.evaluate(() => window.__setupFixture.snapshot())).saved[1].profileId, "oauth-token");
  checks.push("live token mode blocks empty input before IPC and masks synthetic credentials");
  await choose("oauth-app");
  await dialog.getByPlaceholder("Approved application client ID", { exact: true }).fill("fixture-app");
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  assert.match(await dialog.getByRole("alert").innerText(), /client secret is required/);
  await dialog.getByPlaceholder("Approved application client secret", { exact: true }).fill("fixture-app-secret");
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await page.waitForFunction(() => window.__setupFixture.snapshot().saved.length === 3);
  assert.equal((await page.evaluate(() => window.__setupFixture.snapshot())).env.REDDIT_ACCESS_TOKEN, undefined);
  checks.push("application mode requires both credentials and clears the incompatible token");
  await dialog.getByRole("button", { name: "Close dialog", exact: true }).click();
  await page.getByRole("button", { name: "View Reddit details", exact: true }).click();
  await dialog.getByRole("button", { name: "Configuration", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.mcp-setup-intro [role="combobox"]')?.textContent.includes("approved application"));
  await choose("archive");
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  await page.waitForFunction(() => window.__setupFixture.snapshot().saved.length === 4);
  const final = await page.evaluate(() => window.__setupFixture.snapshot());
  assert.deepEqual(final.env, { REDDIT_AUTH_MODE: "auto", REDDIT_SEARCH_BACKEND: "arctic" });
  assert.equal(final.saved.every((item) => item.command === "save_mcp_setup"), true);
  checks.push("reopening restores the saved profile and archive mode clears both credential alternatives");
  assert.deepEqual(errors, []);
  await writeFile("artifacts/mcp-setup-ui-smoke.json", JSON.stringify({ testedAt: new Date().toISOString(), mockedIpc: true,
    personalConfigsTouched: false, checks, pageErrors: errors }, null, 2) + "\n");
  for (const check of checks) console.log(`PASS ${check}`);
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
