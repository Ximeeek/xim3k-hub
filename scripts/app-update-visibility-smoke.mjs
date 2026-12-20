/** Production frontend with controlled native updater IPC. Never installs or restarts. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { chromium } from "playwright-core";
import { publicReport } from "./privacy.mjs";

const version = JSON.parse(await readFile("package.json", "utf8")).version;
const chrome = process.env.XIM3K_TEST_BROWSER || ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
assert.ok(chrome);
const listener = createServer();
await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const server = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1", "--port", String(port), "--strictPort"], { windowsHide: true, stdio: "ignore" });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = { version, testedAt: new Date().toISOString(), mockedUpdaterIpc: true, installationApplied: false, checks: [], pageErrors: [], layoutSamples: [] };
let browser;
async function check(name, work) { await work(); report.checks.push(name); console.log(`PASS ${name}`); }
async function geometry(panel) {
  return panel.evaluate(element => {
    const box = target => {
      const { x, y, width, height } = target.getBoundingClientRect();
      return { x, y, width, height };
    };
    return { panel: box(element), actions: box(element.querySelector(".app-update-actions")), button: box(element.querySelector(".app-update-actions > button")), hint: box(element.querySelector(".app-update-hint")) };
  });
}
function sameGeometry(expected, actual, label) {
  for (const item of Object.keys(expected)) for (const dimension of Object.keys(expected[item])) {
    assert.ok(Math.abs(expected[item][dimension] - actual[item][dimension]) < 1, `${label}: ${item}.${dimension} moved from ${expected[item][dimension]} to ${actual[item][dimension]}`);
  }
}
try {
  for (let n = 0; n < 80; n++) {
    try { if ((await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(1000) })).ok) break; } catch {}
    if (n === 79) throw new Error("Frontend did not start");
    await pause(100);
  }
  browser = await chromium.launch({ executablePath: chrome, headless: true });
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  page.on("pageerror", error => report.pageErrors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem("xim3k-hub:app-updates", "off");
    localStorage.setItem("xim3k-hub:theme", "dark");
    const calls = []; let callback = 0;
    window.__updateCalls = calls;
    window.isTauri = true;
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: () => ++callback, unregisterCallback: () => {},
      invoke: async (command, args) => {
        calls.push(command);
        if (command === "get_dashboard") return { catalog: [], preferences: { autoUpdate: false }, runtime: { ready: true }, activity: [], busy: [] };
        if (command === "get_mcp_usage") return [];
        if (command === "restore_app_update") return localStorage.getItem("test:verified-update") === "yes" ? { rid: 10, version: "9.9.9", cached: true } : null;
        if (command === "check_app_update") return { rid: 10, version: "9.9.9", cached: false };
        if (command === "download_app_update") {
          args.onEvent.onmessage({ event: "Started", data: { contentLength: 100 } });
          args.onEvent.onmessage({ event: "Progress", data: { chunkLength: 40 } });
          window.__finishUpdateDownload = () => args.onEvent.onmessage({ event: "Finished" });
          return new Promise(resolve => { window.__verifyUpdateDownload = () => { localStorage.setItem("test:verified-update", "yes"); resolve(null); }; });
        }
        if (command === "prepare_app_update") return new Promise((resolve, reject) => {
          window.__finishUpdatePrepare = allowed => allowed ? resolve(null) : reject("Controlled unfinished MCP session");
        });
        if (command === "plugin:window|is_focused") return true;
        if (command.startsWith("plugin:event|")) return ++callback;
        return null;
      },
    };
  });
  await page.goto(`http://127.0.0.1:${port}`, { waitUntil: "load" });
  await check("Updates exposes application updates separately from MCP updates", async () => {
    await page.getByRole("button", { name: "Updates", exact: true }).click();
    const panel = page.getByRole("region", { name: "Application updates", exact: true });
    await panel.getByRole("button", { name: "Check for updates", exact: true }).waitFor();
    assert.match(await panel.innerText(), new RegExp(`Installed v${version.replaceAll(".", "\\.")}`));
    assert.ok(await page.getByRole("button", { name: "Check MCP updates", exact: true }).count());
    assert.equal(await panel.getByRole("switch").count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });
  await check("download remains discoverable across navigation without duplication", async () => {
    await page.getByRole("button", { name: "Check for updates", exact: true }).click();
    await page.getByRole("region", { name: "Application update", exact: true }).getByRole("button", { name: "Update", exact: true }).click();
    await page.getByText("Downloading v9.9.9 · 40%", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Discover", exact: true }).click();
    const notice = page.getByRole("button", { name: "Review application update", exact: true });
    assert.match(await notice.innerText(), /Downloading app update/);
    await notice.click();
    await page.getByRole("region", { name: "Application updates", exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.__updateCalls)).filter(c => c === "download_app_update").length, 1);
  });
  await check("download completion waits for native signature verification and cache persistence", async () => {
    await page.evaluate(() => window.__finishUpdateDownload());
    await page.getByText("Verifying the update signature…", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Restart and update", exact: true }).count(), 0);
    await page.evaluate(() => window.__verifyUpdateDownload());
    await page.getByRole("region", { name: "Application updates", exact: true }).getByRole("button", { name: "Restart and update", exact: true }).waitFor();
    assert.match(await page.getByRole("button", { name: "Review application update", exact: true }).innerText(), /App v9.9.9 ready/);
    assert.match(await page.locator(".nav-item").filter({ hasText: "Updates" }).innerText(), /1/);
  });
  for (const section of ["Settings", "Updates"]) {
    await check(`${section} keeps panel and button positions stable across five refused retries`, async () => {
      await page.getByRole("button", { name: new RegExp(`^${section}(?:\\s|$)`) }).click();
      const panel = page.getByRole("region", { name: "Application updates", exact: true });
      const action = panel.getByRole("button", { name: "Restart and update", exact: true });
      await action.waitFor();
      await page.waitForTimeout(500);
      await action.scrollIntoViewIfNeeded();
      await page.waitForTimeout(100);
      const initial = await geometry(panel);
      for (let retry = 0; retry < 5; retry++) {
        const beforeCalls = (await page.evaluate(() => window.__updateCalls)).filter(c => c === "prepare_app_update").length;
        await action.evaluate(button => { button.click(); button.click(); button.click(); });
        await page.getByText("Checking unfinished MCP requests before restarting…", { exact: true }).waitFor();
        assert.ok(await action.isDisabled());
        sameGeometry(initial, await geometry(panel), `${section} pending retry ${retry}`);
        const pendingCalls = await page.evaluate(() => window.__updateCalls);
        assert.equal(pendingCalls.filter(c => c === "prepare_app_update").length, beforeCalls + 1);
        assert.ok(!pendingCalls.includes("install_app_update"));
        assert.ok(!pendingCalls.includes("plugin:process|restart"));
        assert.equal(await page.getByText("Opening the installer. The hub will restart…", { exact: true }).count(), 0);
        await page.evaluate(() => window.__finishUpdatePrepare(false));
        await panel.getByRole("alert").waitFor();
        await page.waitForFunction(() => !document.querySelector(".app-update-actions > button").disabled);
        const failed = await geometry(panel);
        sameGeometry(initial, failed, `${section} refused retry ${retry}`);
        report.layoutSamples.push({ section, retry, geometry: failed });
      }
    });
  }
  await check("a new frontend session restores a ready candidate without checking or downloading", async () => {
    await page.reload({ waitUntil: "load" });
    await page.getByRole("button", { name: /^Updates(?:\s|$)/ }).click();
    await page.getByRole("region", { name: "Application updates", exact: true }).getByRole("button", { name: "Restart and update", exact: true }).waitFor();
    const calls = await page.evaluate(() => window.__updateCalls);
    assert.equal(calls.filter(c => c === "restore_app_update").length, 1);
    assert.ok(!calls.includes("check_app_update"));
    assert.ok(!calls.includes("download_app_update"));
  });
  await check("the installer runs once only after native preparation succeeds", async () => {
    const action = page.getByRole("region", { name: "Application updates", exact: true }).getByRole("button", { name: "Restart and update", exact: true });
    await action.evaluate(button => { button.click(); button.click(); });
    await page.getByText("Checking unfinished MCP requests before restarting…", { exact: true }).waitFor();
    assert.ok(!(await page.evaluate(() => window.__updateCalls)).includes("install_app_update"));
    await page.evaluate(() => window.__finishUpdatePrepare(true));
    await page.waitForFunction(() => window.__updateCalls.includes("plugin:process|restart"));
    const calls = await page.evaluate(() => window.__updateCalls);
    assert.equal(calls.filter(c => c === "install_app_update").length, 1);
    assert.equal(calls.filter(c => c === "prepare_app_update").length, 1);
    assert.ok(calls.indexOf("prepare_app_update") < calls.indexOf("install_app_update"));
  });
  assert.deepEqual(report.pageErrors, []); report.passed = true;
} catch (error) {
  report.passed = false; report.error = String(error); console.error(error); process.exitCode = 1;
} finally {
  await browser?.close(); server.kill(); await mkdir("artifacts", { recursive: true });
  await writeFile("artifacts/app-update-visibility-smoke.json", JSON.stringify(publicReport(report), null, 2) + "\n");
}
