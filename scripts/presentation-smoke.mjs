/** Targeted final-CSS/window check; reuses completed isolated installs without reinstalling. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdir, stat, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { chromium } from "playwright-core";
import { privateScreenshot, publicReport } from "./privacy.mjs";

const executable = path.resolve(
  process.argv[2] || "artifacts/test-v0.3.0-final/xim3k-hub.exe",
);
const candidates = await Promise.all(
  (await readdir(".test-data", { withFileTypes: true }))
    .filter(
      (entry) => entry.isDirectory() && entry.name.startsWith("ux-polish-"),
    )
    .map(async (entry) => {
      const root = path.resolve(".test-data", entry.name);
      try {
        const state = JSON.parse(
          await readFile(path.join(root, "hub/state.json"), "utf8"),
        );
        return Object.keys(state.installed).length >= 3
          ? { root, time: (await stat(root)).mtimeMs }
          : null;
      } catch {
        return null;
      }
    }),
);
const fixture = candidates.filter(Boolean).sort((a, b) => b.time - a.time)[0];
assert.ok(fixture, "Complete the real installation smoke first");
const root = fixture.root;
const listener = createServer();
await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const child = spawn(executable, [], {
  env: {
    ...process.env,
    XIM3K_HUB_DATA_DIR: path.join(root, "hub"),
    XIM3K_HUB_CLIENTS_ROOT: path.join(root, "clients"),
    WEBVIEW2_USER_DATA_FOLDER: path.join(root, "FinalPresentationWebView"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
  },
  windowsHide: true,
  stdio: "ignore",
});
const report = {
  testedAt: new Date().toISOString(),
  realNetworkInstalls: false,
  reusedIsolatedInstallations: true,
  cssTransferFixture: true,
  checks: [],
  pageErrors: [],
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let browser;
try {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
        timeout: 700,
      });
      break;
    } catch (error) {
      if (attempt === 59) throw error;
      await pause(250);
    }
  }
  let page;
  for (let attempt = 0; attempt < 50; attempt++) {
    page = browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((entry) => entry.url().startsWith("http://tauri.localhost/"));
    if (page) break;
    await pause(200);
  }
  assert.ok(page);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  await page.locator(".mcp-card").first().waitFor();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("combobox", { name: "Animations", exact: true }).click();
  await page.getByRole("option", { name: "Follow system", exact: true }).click();
  await page.getByRole("button", { name: "Discover", exact: true }).click();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  // Only the CSS overlay is synthetic; it starts no MCP job or config write.
  await page.evaluate(() => {
    const tray = document.createElement("section");
    tray.id = "presentation-transfer-fixture";
    tray.className = "transfer-panel";
    tray.innerHTML =
      '<div class="transfer-heading"><span class="busy-glyph"><svg width="15" height="15"><path d="M7 1a6 6 0 1 1-6 6" fill="none" stroke="currentColor"/></svg></span><strong>Presentation fixture</strong></div><div class="transfer-list"><div class="transfer-item">Testing overlay separation</div></div>';
    document.body.append(tray);
  });
  await page
    .getByRole("button", { name: "Check for updates", exact: true })
    .click();
  await page.locator(".toast").waitFor({ timeout: 60_000 });
  const layout = await page.evaluate(() => ({
    toast: document.querySelector(".toast").getBoundingClientRect().toJSON(),
    tray: document
      .querySelector(".transfer-panel")
      .getBoundingClientRect()
      .toJSON(),
    title: document
      .querySelector(".window-titlebar")
      .getBoundingClientRect()
      .toJSON(),
  }));
  assert.ok(layout.toast.top >= layout.title.bottom);
  assert.ok(layout.toast.bottom <= layout.tray.top);
  report.checks.push(
    "notification remains below native controls and above transfer panel without overlap",
  );
  const glyph = page.locator("#presentation-transfer-fixture .busy-glyph");
  const before = await glyph.evaluate(
    (entry) => getComputedStyle(entry).transform,
  );
  await pause(130);
  assert.notEqual(
    await glyph.evaluate((entry) => getComputedStyle(entry).transform),
    before,
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(
    await glyph.evaluate((entry) => getComputedStyle(entry).animationName),
    "none",
  );
  report.checks.push(
    "final busy CSS rotates normally and respects reduced-motion preference",
  );
  await page.evaluate(() =>
    document.querySelector("#presentation-transfer-fixture").remove(),
  );
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.locator(".toast").waitFor({ state: "hidden", timeout: 10_000 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await privateScreenshot(page, {
    path: "artifacts/screenshots-v0.3.0/01-custom-titlebar-collection.png",
  });
  await page.getByRole("button", { name: "AI clients", exact: true }).click();
  await page.locator('[data-client-id="codex"]').waitFor();
  await page.evaluate(() => window.scrollTo(0, 0));
  await privateScreenshot(page, {
    path: "artifacts/screenshots-v0.3.0/07-stable-automatic-setup.png",
    fullPage: true,
  });
  report.checks.push(
    "final collection and automatic setup captured from real isolated installed state",
  );
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Close did not exit the application")),
      5000,
    );
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  await page.getByRole("button", { name: "Close window", exact: true }).click();
  assert.equal(await exited, 0);
  report.checks.push("native close control exits successfully");
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = String(error);
  console.error(error);
  process.exitCode = 1;
} finally {
  await writeFile(
    "artifacts/presentation-smoke.json",
    JSON.stringify(publicReport(report), null, 2) + "\n",
  );
  if (browser) await browser.close().catch(() => {});
  if (child.exitCode === null) child.kill();
}
for (const check of report.checks) console.log(`PASS ${check}`);
