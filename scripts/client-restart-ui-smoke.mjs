/** Source/debug WebView + native config writes. All process identities are fixtures.
 * Never closes, relaunches or modifies the user's installed applications/configs. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { createUsageFixture, until } from "./mcp-usage-smoke.mjs";
import { privateScreenshot, publicReport } from "./privacy.mjs";

const fixture = await createUsageFixture(process.argv[2]);
const runtimeFile = path.join(fixture.clients, "runtime-processes.json");
const production = path.resolve("../realse/xim3k-hub/App/xim3k-hub.exe");
const hash = async (file) => createHash("sha256").update(await readFile(file)).digest("hex");
const originalProduction = await hash(production).catch(() => null);
const personalConfig = path.join(process.env.USERPROFILE, ".codex/config.toml");
const originalConfig = await hash(personalConfig).catch(() => null);
const writeProcesses = (processes) => writeFile(runtimeFile, JSON.stringify(processes));
const standalone = { pid: 40001, parentPid: 0, birth: 100, exe: "C:/Program Files/WindowsApps/OpenAI.Codex_fixture/app/Codex.exe", window: true };
const host = { pid: 40002, parentPid: 0, birth: 90, exe: "C:/fixture/T3 Code (Beta).exe", window: true };
const sidecar = { pid: 40003, parentPid: host.pid, birth: 110, exe: "C:/fixture/codex.exe", window: false };
await writeProcesses([standalone]);
const listener = createServer();
await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
let vite, app, browser, catalogLease, page;
const report = { testedAt: new Date().toISOString(), sourceDebugBuild: true, mockedIpc: false, processDetectionFixtures: true, realClientRestartAttempted: false, checks: [], pageErrors: [] };
const screenshots = path.resolve("artifacts/screenshots-client-restart");
await mkdir(screenshots, { recursive: true });
const check = async (name, work) => { await work(); report.checks.push(name); console.log(`PASS ${name}`); };
try {
  let running = false;
  try { running = (await fetch("http://127.0.0.1:1420", { signal: AbortSignal.timeout(1000) })).ok; } catch {}
  if (!running) vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", "1420", "--strictPort"], { windowsHide: true, stdio: "ignore" });
  await until(async () => { try { return (await fetch("http://127.0.0.1:1420", { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; } }, "source dev server");
  const catalogLock = path.join(fixture.hub, "locks/operations/catalog.lock");
  await mkdir(path.dirname(catalogLock), { recursive: true });
  catalogLease = spawn("powershell.exe", ["-NoProfile", "-Command", "$lease=[IO.File]::Open($env:XIM3K_RESTART_CATALOG_LEASE,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::ReadWrite);try{$lease.Lock(0,1);[Console]::Out.WriteLine('ready');[Console]::In.ReadLine()|Out-Null}finally{$lease.Dispose()}"], { env: { ...fixture.env, XIM3K_RESTART_CATALOG_LEASE: catalogLock }, windowsHide: true });
  let ready = false;
  catalogLease.stdout.on("data", (chunk) => { if (String(chunk).includes("ready")) ready = true; });
  await until(() => ready, "isolated catalog lease");
  app = spawn(fixture.executable, [], { env: { ...fixture.env, WEBVIEW2_USER_DATA_FOLDER: path.join(fixture.root, "WebView"), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1` }, windowsHide: true, stdio: "ignore" });
  await until(async () => { try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 400 }); return true; } catch { return false; } }, "source WebView", 15000);
  await until(() => { page = browser.contexts().flatMap((context) => context.pages()).find((page) => /^(?:https?:\/\/127\.0\.0\.1:1420|https?:\/\/tauri\.localhost\/|tauri:\/\/localhost\/)/.test(page.url())); return Boolean(page); }, "source frontend page");
  page.setDefaultTimeout(10000);
  await page.evaluate(() => localStorage.setItem("xim3k-hub:app-updates", "off"));
  await page.reload();
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  const codex = page.locator('[data-client-id="codex"]');
  const prompt = page.getByRole("dialog", { name: "Refresh MCP servers", exact: true });
  const rescan = async () => {
    await page.getByRole("button", { name: "Scan again", exact: true }).click();
    await page.getByRole("button", { name: "Scan again", exact: true }).waitFor();
  };
  await check("Connect detects the running native app and offers its session refresh guidance after safe additive writes", async () => {
    await page.getByRole("button", { name: "AI clients", exact: true }).click();
    await codex.getByRole("button", { name: "Connect to Codex", exact: true }).click();
    await prompt.waitFor();
    await prompt.getByRole("button", { name: "Done", exact: true }).waitFor();
    assert.equal(await prompt.getByRole("button", { name: "Restart app (last resort)", exact: true }).count(), 1);
    assert.match(await prompt.innerText(), /application restart is a last resort/i);
    assert.match(await readFile(fixture.config, "utf8"), /byte-for-byte personal fixture/);
    assert.match(await readFile(fixture.config, "utf8"), /mcp_servers.personal/);
    assert.equal(await prompt.getByRole("button", { name: "Done", exact: true }).evaluate((element) => element === document.activeElement), true);
    await privateScreenshot(page, { path: path.join(screenshots, "01-refresh-guidance-dev.png") });
  });
  await check("Done preserves New session needed without falsely claiming a whole-app restart", async () => {
    await prompt.getByRole("button", { name: "Done", exact: true }).click();
    await codex.getByRole("button", { name: "Codex new session needed", exact: true }).waitFor();
    assert.match(await codex.locator(".ai-status").innerText(), /New session needed/);
    await page.getByRole("button", { name: "Discover", exact: true }).click();
    await page.getByRole("button", { name: "AI clients", exact: true }).click();
    await codex.getByRole("button", { name: "Codex new session needed", exact: true }).waitFor();
    const runtime = (await fixture.cli("clients")).clients.find((client) => client.id === "codex").runtime;
    assert.equal(runtime.restartRequired, false);
    assert.equal(runtime.refreshRequired, true);
    await privateScreenshot(page, { path: path.join(screenshots, "02-session-refresh-needed-dev.png") });
  });
  await check("refresh guidance never offers to restart Codex as a routine config update", async () => {
    await codex.getByRole("button", { name: "Codex new session needed", exact: true }).click();
    await prompt.getByRole("button", { name: "Done", exact: true }).waitFor();
    assert.equal(await prompt.getByRole("button", { name: "Restart app (last resort)", exact: true }).count(), 1);
    await page.keyboard.press("Escape");
    await prompt.waitFor({ state: "hidden" });
    await codex.getByRole("button", { name: "Codex new session needed", exact: true }).waitFor();
  });
  await check("an observed process generation change clears pending state without reconnecting", async () => {
    await writeProcesses([{ ...standalone, birth: 200 }]);
    await rescan();
    await codex.getByRole("button", { name: "Codex configured", exact: true }).waitFor();
    assert.equal((await fixture.cli("clients")).clients.find((client) => client.id === "codex").runtime.restartRequired, false);
  });
  await check("T3-hosted Codex identifies its host and never offers to close its sidecar", async () => {
    await fixture.cli("disconnect-client", "codex");
    await writeProcesses([host, sidecar]);
    await rescan();
    await codex.getByRole("button", { name: "Connect to Codex", exact: true }).click();
    await prompt.waitFor();
    await prompt.getByText("T3 Code", { exact: true }).waitFor();
    assert.equal(await prompt.getByRole("button", { name: "Restart app (last resort)", exact: true }).count(), 0);
    await prompt.getByRole("button", { name: "Done", exact: true }).click();
    await codex.getByRole("button", { name: "Codex new session needed", exact: true }).waitFor();
    await writeProcesses([]);
    await rescan();
    await codex.getByRole("button", { name: "Codex configured", exact: true }).waitFor();
  });
  await check("a stopped client connects without an unnecessary restart dialog", async () => {
    await fixture.cli("disconnect-client", "codex");
    await rescan();
    await codex.getByRole("button", { name: "Connect to Codex", exact: true }).click();
    await codex.getByRole("button", { name: "Codex configured", exact: true }).waitFor();
    assert.equal(await prompt.count(), 0);
  });
  await check("Escape dismisses only the refresh prompt inside Connect and restores keyboard focus", async () => {
    await fixture.cli("disconnect-client", "codex");
    await writeProcesses([{ ...standalone, birth: 300 }]);
    await page.getByRole("button", { name: "Discover", exact: true }).click();
    await page.locator('.mcp-card[data-mcp-id="reddit"]').getByRole("button", { name: "Connect", exact: true }).click();
    const outer = page.locator("dialog.modal:has(.ai-connections)");
    await outer.locator('[data-client-id="codex"]').getByRole("button", { name: "Connect to Codex", exact: true }).click();
    await prompt.waitFor();
    await page.keyboard.press("Escape");
    await prompt.waitFor({ state: "hidden" });
    assert.equal(await outer.isVisible(), true);
    const restart = outer.getByRole("button", { name: "Codex new session needed", exact: true });
    assert.equal(await restart.evaluate((element) => element === document.activeElement), true);
    await outer.getByRole("button", { name: "Close dialog", exact: true }).click();
  });
  await check("the custom motion menu animates in the real source WebView without a native select", async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const combo = page.getByRole("combobox", { name: "Animations", exact: true });
    await combo.click();
    const menu = page.getByRole("listbox", { name: "Animations", exact: true });
    await menu.waitFor();
    assert.equal(await page.locator("select").count(), 0);
    assert.equal(await menu.evaluate((element) => element.matches(":popover-open")), true);
    await combo.press("ArrowDown");
    assert.notEqual(await page.locator(".hub-select-highlight").evaluate((element) => getComputedStyle(element).transitionDuration), "0s");
    await privateScreenshot(page, { path: path.join(screenshots, "03-custom-motion-menu-dev.png") });
    await combo.press("Escape");
  });
  assert.deepEqual(report.pageErrors, []);
  if (originalProduction) assert.equal(await hash(production), originalProduction);
  if (originalConfig) assert.equal(await hash(personalConfig), originalConfig);
  report.productionExecutableUnchanged = Boolean(originalProduction);
  report.personalCodexConfigUnchanged = Boolean(originalConfig);
  report.passed = true;
} catch (error) {
  report.passed = false; report.error = String(error); console.error(error);
  if (page) {
    console.error(await page.locator(".ai-connections").innerText().catch(() => "Connection panel unavailable"));
    await privateScreenshot(page, { path: path.join(screenshots, "failure-dev.png") }).catch(() => {});
  }
  process.exitCode = 1;
}
finally {
  await browser?.close();
  app?.kill(); vite?.kill(); catalogLease?.stdin.end();
  await fixture.cleanup();
  await writeFile("artifacts/client-restart-ui-smoke.json", JSON.stringify(publicReport(report), null, 2) + "\n");
}
