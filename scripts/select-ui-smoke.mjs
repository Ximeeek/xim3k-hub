/** Built frontend only. Ephemeral loopback server; no native IPC or personal configuration. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const directory = path.resolve("dist");
const contentTypes = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png" };
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    const file = path.resolve(directory, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!file.startsWith(directory + path.sep)) { response.writeHead(403).end(); return; }
    const bytes = await readFile(file);
    response.writeHead(200, { "Content-Type": contentTypes[path.extname(file)] || "application/octet-stream" }).end(bytes);
  } catch { response.writeHead(404).end(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const executablePath = [
  path.join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
  path.join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
].find(existsSync);
assert.ok(executablePath, "A local Chromium browser is needed for frontend smoke tests.");
let browser;
const checks = [];
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "no-preference" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const combo = page.getByRole("combobox", { name: "Animations", exact: true });
  await combo.focus();
  await combo.press("ArrowDown");
  await page.getByRole("listbox", { name: "Animations", exact: true }).waitFor();
  assert.equal(await page.getByRole("listbox").evaluate((element) => element.matches(":popover-open")), true);
  assert.equal(await combo.getAttribute("aria-expanded"), "true");
  const firstActive = await combo.getAttribute("aria-activedescendant");
  await combo.press("ArrowDown");
  assert.notEqual(await combo.getAttribute("aria-activedescendant"), firstActive);
  const transition = await page.locator(".hub-select-highlight").evaluate((element) => getComputedStyle(element).transitionDuration);
  assert.notEqual(transition, "0s");
  await combo.press("Enter");
  await page.waitForFunction(() => document.querySelector('[role="combobox"]').textContent.includes("Follow system"));
  assert.equal(await combo.evaluate((element) => element === document.activeElement), true);
  checks.push("keyboard selection, active descendant, animated highlight, and retained focus");

  await combo.press("ArrowDown");
  await combo.press("r");
  await combo.press("Enter");
  await page.waitForFunction(() => document.documentElement.dataset.motion === "reduced");
  await combo.click();
  assert.equal(await page.getByRole("listbox").evaluate((element) => getComputedStyle(element).animationName), "none");
  await combo.press("Escape");
  assert.equal(await combo.getAttribute("aria-expanded"), "false");
  checks.push("typeahead selection, reduced motion, and Escape dismissal");

  await combo.click();
  await combo.press("Home");
  await combo.press("Enter");
  await page.waitForFunction(() => document.documentElement.dataset.motion === "full");
  await combo.click();
  await page.getByRole("heading", { name: "Your workspace. Your atmosphere.", exact: true }).click();
  assert.equal(await combo.getAttribute("aria-expanded"), "false");
  await combo.click();
  await page.getByRole("option", { name: "Follow system", exact: true }).click();
  await page.reload();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  assert.equal(await combo.textContent(), "Follow system");
  checks.push("pointer selection, outside dismissal, Home navigation, and saved preference after reload");

  await combo.click();
  const rect = await page.getByRole("listbox").boundingBox();
  assert.ok(rect && rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= 1280 && rect.y + rect.height <= 900);
  await combo.press("Tab");
  assert.equal(await combo.getAttribute("aria-expanded"), "false");
  checks.push("menu remains in viewport and Tab dismisses without trapping focus");

  await page.getByRole("button", { name: "Discover", exact: true }).click();
  const shortcut = page.getByRole("button", { name: "Focus search (Ctrl K)", exact: true });
  await shortcut.click();
  const search = page.getByRole("textbox", { name: "Search MCPs", exact: true });
  assert.equal(await search.evaluate((element) => element === document.activeElement), true);
  await page.getByRole("heading").first().click();
  await page.keyboard.press("Control+k");
  assert.equal(await search.evaluate((element) => element === document.activeElement), true);
  checks.push("Windows shortcut label explains focus search and both click and Ctrl K work");
  assert.deepEqual(errors, []);
  await mkdir("artifacts", { recursive: true });
  await writeFile("artifacts/select-ui-smoke.json", JSON.stringify({ testedAt: new Date().toISOString(), nativeIpc: false, personalConfigsTouched: false, checks, pageErrors: errors }, null, 2) + "\n");
  for (const check of checks) console.log(`PASS ${check}`);
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
