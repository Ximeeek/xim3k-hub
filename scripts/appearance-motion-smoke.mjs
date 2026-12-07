/** Real packaged WebView and live installation, with disposable hub/client state. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { chromium } from "playwright-core";
import { privateScreenshot, publicReport } from "./privacy.mjs";

const executable = path.resolve(process.argv[2] || "artifacts/current-test/xim3k-hub.exe");
const operationsOnly = process.argv.includes("--operations-only");
const version = JSON.parse(await readFile("package.json", "utf8")).version;
const screenshots = path.resolve(`artifacts/screenshots-v${version}`);
await mkdir(screenshots, { recursive: true });
await mkdir(".test-data", { recursive: true });
const candidates = [];
for (const entry of await readdir(".test-data", { withFileTypes: true })) {
  if (!entry.isDirectory() || !entry.name.startsWith("ux-polish-")) continue;
  const hub = path.resolve(".test-data", entry.name, "hub");
  try {
    const state = JSON.parse(await readFile(path.join(hub, "state.json"), "utf8"));
    if (state.installed["bugbounty-forum"] && state.installed.elhacker)
      candidates.push({ hub, time: (await stat(hub)).mtimeMs });
  } catch { /* Only complete prior test installations are useful seeds. */ }
}
const seed = candidates.sort((a, b) => b.time - a.time)[0];
assert.ok(seed, "Complete test:ux once to provide isolated verified source installations.");
const root = await mkdtemp(path.resolve(".test-data/appearance-motion-"));
const dataRoot = path.join(root, "hub");
await cp(seed.hub, dataRoot, {
  recursive: true,
  filter: (source) => path.relative(seed.hub, source).split(path.sep)[0] !== "client-connections",
});
const clientsRoot = path.join(root, "clients");
const codexConfig = path.join(clientsRoot, "Home/.codex/config.toml");
const untouchedConfig = path.join(clientsRoot, "Home/.claude.json");
await mkdir(path.dirname(codexConfig), { recursive: true });
const unrelated = "# isolated automatic-sync fixture\nmodel = 'keep-model'\n[mcp_servers.personal]\ncommand = 'keep-existing'\n";
await writeFile(codexConfig, unrelated);
await writeFile(untouchedConfig, '{"unrelatedSetting":"keep-this","mcpServers":{}}\n');
const untouchedBytes = await readFile(untouchedConfig);
const env = { ...process.env, XIM3K_HUB_DATA_DIR: dataRoot, XIM3K_HUB_CLIENTS_ROOT: clientsRoot };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const report = {
  testedAt: new Date().toISOString(), version, isolated: true,
  seedInstallationsCopied: true, realNetworkInstallation: "elhacker", operationsOnly,
  checks: [], pageErrors: [],
};
function cli(args, timeout = 60_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--hub-cli", ...args], { env, windowsHide: true });
    let output = "", errorOutput = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`CLI timeout: ${args[0]}`)); }, timeout);
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { errorOutput = (errorOutput + chunk).slice(-3000); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`${args[0]}: ${errorOutput}`));
      try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
    });
  });
}
await cli(["preferences", '{"autoUpdate":false}']);
await cli(["uninstall", "elhacker"]);
await cli(["connect-client", "codex", "bugbounty-forum"]);
const initial = await readFile(codexConfig, "utf8");
assert.match(initial, /xim3k-bugbounty-forum/);
assert.doesNotMatch(initial, /xim3k-elhacker/);
const listener = createServer();
await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const child = spawn(executable, [], {
  env: { ...env, WEBVIEW2_USER_DATA_FOLDER: path.join(root, "WebView"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1` },
  windowsHide: false, stdio: "ignore",
});
let browser;
async function check(name, run) {
  await run(); report.checks.push(name); console.log(`PASS ${name}`);
}
try {
  for (let attempt = 0; attempt < 60; attempt++) {
    try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 700 }); break; }
    catch (error) { if (attempt === 59) throw error; await pause(250); }
  }
  let page;
  for (let attempt = 0; attempt < 50; attempt++) {
    page = browser.contexts().flatMap((context) => context.pages())
      .find((entry) => entry.url().startsWith("http://tauri.localhost/"));
    if (page) break;
    await pause(200);
  }
  assert.ok(page, "The real packaged app must expose a WebView");
  await page.bringToFront();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  const source = (id) => page.locator(`.mcp-card[data-mcp-id="${id}"]`);
  const settings = () => page.getByRole("button", { name: "Settings", exact: true }).click();
  const discover = () => page.getByRole("button", { name: "Discover", exact: true }).click();
  const capture = async (name) => {
    await page.evaluate(() => window.scrollTo(0, 0));
    await pause(260); // Capture the resting state, not a halfway navigation fade.
    await privateScreenshot(page, { path: path.join(screenshots, name), fullPage: true });
  };
  await page.locator(".mcp-card").first().waitFor();

  if (!operationsOnly) {
  await check("black/light theme switches immediately and survives reload", async () => {
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
    const dark = await page.locator("body").evaluate((entry) => getComputedStyle(entry).backgroundColor);
    assert.ok(/^rgb\((?:[0-2]?\d), (?:[0-2]?\d), (?:[0-2]?\d)\)$/.test(dark), dark);
    await capture("01-black-collection.png");
    await page.getByRole("button", { name: "Switch to light theme", exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    await page.reload();
    await page.locator(".mcp-card").first().waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
    await capture("02-light-collection.png");
    await page.getByRole("button", { name: "Switch to black theme", exact: true }).click();
  });

  await check("section navigation animates under full motion even when the OS requests reduction", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await settings();
    const entry = await page.locator("main").evaluate((element) => ({
      motion: document.documentElement.dataset.motion,
      animation: getComputedStyle(element).animationName,
      duration: getComputedStyle(element).animationDuration,
    }));
    assert.equal(entry.motion, "full");
    assert.equal(entry.animation, "section-enter");
    assert.equal(entry.duration, "0.22s");
    await page.getByRole("combobox", { name: "Animations", exact: true }).click();
    await page.getByRole("option", { name: "Follow system", exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.motion === "reduced");
    assert.equal(await page.locator("main").evaluate((e) => getComputedStyle(e).animationName), "none");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.waitForFunction(() => document.documentElement.dataset.motion === "full");
    await page.getByRole("combobox", { name: "Animations", exact: true }).click();
    await page.getByRole("option", { name: "Reduced motion", exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.motion === "reduced");
    await page.getByRole("combobox", { name: "Animations", exact: true }).click();
    await page.getByRole("option", { name: "Full motion", exact: true }).click();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await capture("03-appearance-settings.png");
    await discover();
  });
  } else {
    // Resume only the failed operation checks on the unchanged binary. The two
    // completed appearance checks remain in the preserved first-session report.
    await page.emulateMedia({ reducedMotion: "reduce" });
  }

  await check("a real install rotates its spinner and keeps its progress highlight moving between reports", async () => {
    await source("elhacker").getByRole("button", { name: "Install", exact: true }).click();
    const glyph = source("elhacker").locator(".busy-glyph");
    const sheen = source("elhacker").locator(".progress-sheen");
    await glyph.waitFor();
    await page.bringToFront();
    await pause(250);
    const a = await glyph.evaluate((e) => getComputedStyle(e).transform);
    const c = await sheen.evaluate((e) => getComputedStyle(e).transform);
    await pause(250);
    assert.notEqual(await glyph.evaluate((e) => getComputedStyle(e).transform), a);
    assert.notEqual(await sheen.evaluate((e) => getComputedStyle(e).transform), c);
    const bar = source("elhacker").getByRole("progressbar");
    const now = await bar.getAttribute("aria-valuenow");
    if (now !== null) assert.ok(Number(now) < 100);
    await capture("04-live-install-motion.png");
    await source("elhacker").getByRole("button", { name: "Connect", exact: true }).waitFor({ timeout: 600_000 });
  });

  await check("new MCP reaches the previously connected Codex automatically with unrelated settings intact", async () => {
    const text = await readFile(codexConfig, "utf8");
    for (const retained of ["keep-model", "keep-existing", "xim3k-bugbounty-forum", "xim3k-elhacker"])
      assert.ok(text.includes(retained), retained);
    assert.deepEqual(await readFile(untouchedConfig), untouchedBytes);
    await cli(["connect-client", "codex"]);
    const allInstalled = await readFile(codexConfig, "utf8");
    await cli(["connect-client", "codex"]);
    assert.equal(await readFile(codexConfig, "utf8"), allInstalled);
    await page.getByRole("button", { name: "AI clients", exact: true }).click();
    await page.locator('[data-client-id="codex"]').waitFor();
    await capture("05-automatic-client-sync.png");
  });

  await check("all local source-logo image assets decode without browser errors", async () => {
    await discover();
    assert.equal(await page.locator(".source-logo img").count(), 2);
    const failures = await page.locator(".source-logo img").evaluateAll(async (images) => {
      const failed = [];
      for (const image of images) {
        try { await image.decode(); } catch { failed.push(image.getAttribute("src")); }
        if (!image.naturalWidth) failed.push(image.getAttribute("src"));
      }
      return failed;
    });
    assert.deepEqual(failures, []);
    assert.ok(await source("unknowncheats").locator(".source-logo").count());
    assert.ok(await source("reddit").locator(".source-logo").count());
    assert.deepEqual(report.pageErrors, []);
  });
  report.passed = true;
} catch (error) {
  report.passed = false; report.error = String(error);
  console.error(error); process.exitCode = 1;
} finally {
  await writeFile(`artifacts/appearance-motion-v${version}.json`, JSON.stringify(publicReport(report), null, 2) + "\n");
  if (browser) await browser.close().catch(() => {});
  if (child.exitCode === null) child.kill();
}
