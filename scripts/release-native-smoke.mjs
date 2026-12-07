/** Packaged WebView + real native IPC. Only disposable hub/client homes are used. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { chromium } from "playwright-core";
import { privateScreenshot, publicReport } from "./privacy.mjs";

const executable = path.resolve(process.argv[2]);
const expectUpdate = process.argv.includes("--expect-update");
const skipUpdate = process.argv.includes("--skip-update");
const updaterOnly = process.argv.includes("--updater-only");
assert.ok(!(skipUpdate && updaterOnly));
const version = JSON.parse(await readFile("package.json", "utf8")).version;
const seed = path.resolve(".test-data/desktop smoke managed");
await mkdir(".test-data", { recursive: true });
const root = await mkdtemp(path.resolve(".test-data/release-native-"));
const hub = path.join(root, "hub");
const clients = path.join(root, "clients");
// These checks exercise config/update IPC, not MCP execution. Reuse only verified
// installation metadata, avoiding needless copies of full browser runtimes.
await mkdir(hub, { recursive: true });
await writeFile(path.join(hub, "state.json"), await readFile(path.join(seed, "state.json")));
const config = path.join(clients, "Home/.codex/config.toml");
const peer = path.join(clients, "Home/.claude.json");
await mkdir(path.dirname(config), { recursive: true });
await writeFile(config, "# preserve native-fixture preferences\nmodel = 'keep-model'\n[mcp_servers.personal]\ncommand = 'keep-command'\n");
await writeFile(peer, '{"userPreference":"keep-peer","mcpServers":{}}\n');
const peerBytes = await readFile(peer);
const env = { ...process.env, XIM3K_HUB_DATA_DIR: hub, XIM3K_HUB_CLIENTS_ROOT: clients };
function cli(...args) {
  return new Promise((resolve, reject) => {
    const process = spawn(executable, ["--hub-cli", ...args], { env, windowsHide: true });
    let output = "", errors = "";
    const timer = setTimeout(() => { process.kill(); reject(new Error("Isolated native CLI timeout.")); }, 30_000);
    process.stdout.on("data", (data) => { output += data; });
    process.stderr.on("data", (data) => { errors += data; });
    process.once("error", (error) => { clearTimeout(timer); reject(error); });
    process.once("close", (code) => { clearTimeout(timer); if (code !== 0) reject(new Error(errors)); else { try { resolve(JSON.parse(output)); } catch (error) { reject(error); } } });
  });
}
await cli("preferences", '{"autoUpdate":false}');
await cli("connect-client", "codex", "reddit");
await cli("connect-client", "codex", "elhacker");
const listener = createServer();
await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const child = spawn(executable, [], { env: { ...env, WEBVIEW2_USER_DATA_FOLDER: path.join(root, "WebView"),
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1` },
  windowsHide: false, stdio: "ignore" });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const report = { version, testedAt: new Date().toISOString(), isolated: true, mockedIpc: false,
  reusedInstallationMetadata: true, mcpPackagesLaunched: false,
  productionUpdaterEndpoint: true, expectUpdate, skipUpdate, updaterOnly, installationApplied: false, checks: [], pageErrors: [] };
const screenshots = path.resolve(`artifacts/screenshots-v${version}`);
await mkdir(screenshots, { recursive: true });
let browser;
async function check(name, work) { await work(); report.checks.push(name); console.log(`PASS ${name}`); }
try {
  for (let attempt = 0; attempt < 80; attempt++) {
    try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 700 }); break; }
    catch (error) { if (attempt === 79) throw error; await pause(150); }
  }
  let page;
  for (let attempt = 0; attempt < 60; attempt++) {
    page = browser.contexts().flatMap((context) => context.pages()).find((item) => item.url().startsWith("http://tauri.localhost/"));
    if (page) break;
    await pause(150);
  }
  assert.ok(page, "A real packaged WebView must be available.");
  await page.bringToFront();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  await page.locator(".mcp-card").first().waitFor();

  if (!updaterOnly) {
  await check("native window procedure enforces minimum 1100 by 760 logical pixels", async () => {
    const code = `Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class HubMinProbe {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct MinMax { public Point Reserved; public Point MaxSize; public Point MaxPosition; public Point MinTrack; public Point MaxTrack; }
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, ref MinMax l);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect rect);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rect rect);
  public static double[] Read(int processId) {
    var previous=SetThreadDpiAwarenessContext(new IntPtr(-4));
    try {
      var h=Process.GetProcessById(processId).MainWindowHandle; var info=new MinMax();
      SendMessage(h,0x24,IntPtr.Zero,ref info); var scale=GetDpiForWindow(h)/96.0;
      Rect outer,inner; GetWindowRect(h,out outer); GetClientRect(h,out inner);
      var frameWidth=(outer.Right-outer.Left)-(inner.Right-inner.Left);
      var frameHeight=(outer.Bottom-outer.Top)-(inner.Bottom-inner.Top);
      return new double[]{(info.MinTrack.X-frameWidth)/scale,(info.MinTrack.Y-frameHeight)/scale};
    } finally { SetThreadDpiAwarenessContext(previous); }
  }
}
'@
[HubMinProbe]::Read(${child.pid}) | ConvertTo-Json -Compress`;
    const minimum = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-Command", code], { encoding: "utf8", windowsHide: true }));
    assert.ok(minimum[0] >= 1099 && minimum[0] <= 1102, JSON.stringify(minimum));
    assert.ok(minimum[1] >= 759 && minimum[1] <= 762, JSON.stringify(minimum));
    report.nativeMinimumLogicalPixels = minimum;
  });
  await check("packaged layout has hidden scrollbar chrome and no document overflow", async () => {
    const layout = await page.evaluate(() => ({ overflow: document.documentElement.scrollHeight > innerHeight,
      horizontal: document.documentElement.scrollWidth > innerWidth,
      main: getComputedStyle(document.querySelector("main")).overflowY,
      bars: [...document.querySelectorAll("*")].filter((item) => getComputedStyle(item).overflowY === "auto").every((item) => getComputedStyle(item).scrollbarWidth === "none"),
      label: document.querySelector(".top-actions").textContent,
      leftWorkspace: document.querySelector(".workspace-switch").textContent }));
    assert.equal(layout.overflow, false); assert.equal(layout.horizontal, false); assert.equal(layout.main, "auto"); assert.equal(layout.bars, true);
    assert.doesNotMatch(layout.label, /Local workspace/); assert.match(layout.leftWorkspace, /workspace/i);
    if (!expectUpdate) {
      await pause(300);
      await privateScreenshot(page, { path: path.join(screenshots, "01-black-production.png"), fullPage: false });
    }
  });
  await page.getByRole("button", { name: "AI clients", exact: true }).click();
  const codex = page.locator('[data-client-id="codex"]');
  await codex.getByRole("button", { name: "Disconnect hub MCPs from Codex", exact: true }).waitFor();
  await check("native automatic/manual setup keeps its panel geometry and ADP labels", async () => {
    const before = await page.locator(".ai-setup-panels").boundingBox();
    assert.ok(await codex.getByLabel("Agentic Development Platform integration", { exact: true }).count());
    await page.getByRole("tab", { name: "Manual setup", exact: true }).click();
    await page.locator(".config-code").waitFor();
    const manual = await page.locator(".ai-setup-panels").boundingBox();
    assert.ok(Math.abs(before.height - manual.height) < 1);
    await page.getByRole("tab", { name: /Automatic setup/ }).click();
    const after = await page.locator(".ai-setup-panels").boundingBox();
    assert.ok(Math.abs(before.height - after.height) < 1);
    if (!expectUpdate) {
      await pause(300);
      await privateScreenshot(page, { path: path.join(screenshots, "02-client-disconnect.png"), fullPage: false });
    }
  });
  await check("real UI Disconnect removes all native-owned MCPs and preserves other configuration", async () => {
    await codex.getByRole("button", { name: "Disconnect hub MCPs from Codex", exact: true }).click();
    await codex.getByRole("button", { name: "Disconnect hub MCPs", exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('[data-client-id="codex"] .ai-disconnect-button'));
    const after = await readFile(config, "utf8");
    assert.doesNotMatch(after, /xim3k-(?:reddit|elhacker)/);
    assert.match(after, /model = 'keep-model'/); assert.match(after, /command = 'keep-command'/);
    assert.deepEqual(await readFile(peer), peerBytes);
  });
  const dismiss = page.getByRole("button", { name: "Dismiss notification", exact: true });
  if (await dismiss.count()) await dismiss.click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await check("native app-update guard blocks new work until cancellation", async () => {
    const result = await page.evaluate(async () => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      // A startup MCP catalog refresh can still be completing; do not race it.
      let prepared = false;
      for (let attempt = 0; attempt < 40; attempt++) {
        try { await invoke("prepare_app_update"); prepared = true; break; }
        catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
      }
      if (!prepared) return { prepared: false };
      let refused = false;
      try { await invoke("get_dashboard"); } catch { refused = true; }
      finally { await invoke("cancel_app_update"); }
      const dashboard = await invoke("get_dashboard");
      return { prepared: true, refused, restored: Array.isArray(dashboard.catalog) };
    });
    assert.deepEqual(result, { prepared: true, refused: true, restored: true });
  });
  } else {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
  }
  if (!skipUpdate) {
  await check(expectUpdate ? "older native baseline downloads and verifies the real published signed update" : "production native updater reads the public manifest and reports no newer version", async () => {
    // The older baseline must discover/download automatically, without a click.
    if (!expectUpdate) await page.getByRole("button", { name: "Check app updates", exact: true }).click();
    const text = expectUpdate ? `v${version} is verified and ready.` : "You have the latest published version.";
    await page.getByText(text, { exact: true }).waitFor({ timeout: 120_000 });
    if (expectUpdate) {
      assert.equal(await page.getByRole("button", { name: "Restart and update", exact: true }).count(), 1);
      const metadata = await page.evaluate(async () => {
        const update = await window.__TAURI_INTERNALS__.invoke("plugin:updater|check", { timeout: 30_000 });
        if (!update) return null;
        const result = { currentVersion: update.currentVersion, version: update.version };
        await window.__TAURI_INTERNALS__.invoke("plugin:resources|close", { rid: update.rid });
        return result;
      });
      assert.equal(metadata.currentVersion, "0.4.99"); assert.equal(metadata.version, version);
      report.nativeUpdaterMetadata = metadata;
    }
    if (!expectUpdate) {
      await page.locator("main").evaluate((item) => item.scrollTo(0, 220));
      await pause(300);
      await privateScreenshot(page, { path: path.join(screenshots, "03-signed-app-updates.png"), fullPage: false });
    }
  });
  }
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.passed = false; report.error = String(error); process.exitCode = 1; console.error(error);
} finally {
  await browser?.close().catch(() => {}); child.kill();
  const reportName = expectUpdate ? "updater-baseline" : skipUpdate ? "release-native-layout" : updaterOnly ? "release-native-updater" : "release-native";
  await writeFile(`artifacts/${reportName}-smoke.json`, `${JSON.stringify(publicReport(report), null, 2)}\n`);
}
