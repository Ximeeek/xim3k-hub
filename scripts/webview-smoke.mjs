/** Attach only to a deliberately launched test instance's WebView2 CDP port. */
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { publicReport, privateScreenshot } from "./privacy.mjs";
import assert from "node:assert/strict";
const { chromium } = createRequire(import.meta.url)("playwright-core");
const browser = await chromium.connectOverCDP(
  `http://127.0.0.1:${process.argv[2] || "9332"}`,
);
const pages = browser.contexts().flatMap((context) => context.pages());
const page = pages.find((candidate) =>
  candidate.url().startsWith("http://tauri.localhost/"),
);
assert.ok(
  page,
  "Expected the actual packaged Tauri WebView, not a browser preview.",
);
page.setDefaultTimeout(6000);
const report = {
  testedAt: new Date().toISOString(),
  url: page.url(),
  checks: [],
  pageErrors: [],
};
const catalogCount = 9;
let installedCount = 0;
page.on("pageerror", (error) => report.pageErrors.push(error.message));
await mkdir("artifacts", { recursive: true });
async function check(name, task) {
  await task();
  report.checks.push(name);
  console.log(`PASS ${name}`);
}
try {
  for (const button of await page
    .getByRole("button", { name: "Close dialog", exact: true })
    .all())
    await button.click();
  await page.getByRole("button", { name: "Discover", exact: true }).click();
  await check("nine real native catalog sources", async () => {
    await page.waitForFunction(
      (expected) => document.querySelectorAll("article").length === expected,
      catalogCount,
    );
    assert.equal(await page.locator("article").count(), catalogCount);
    assert.ok(
      (await page.locator("body").innerText()).includes("Local workspace"),
    );
  });
  await check("Roblox Studio appears in its own library", async () => {
    await page.getByRole("button", { name: /^Roblox MCPs/ }).click();
    assert.equal(await page.locator("article").count(), 1);
    await page.getByRole("button", { name: "View Roblox Studio details" }).waitFor();
    await page.getByRole("button", { name: "Discover", exact: true }).click();
  });
  await check("search and empty-state recovery", async () => {
    const search = page.getByRole("textbox", { name: "Search MCPs" });
    await search.fill("reddit");
    assert.equal(await page.locator("article").count(), 1);
    await search.fill("this source does not exist");
    assert.equal(await page.locator("article").count(), 0);
    await page.getByRole("button", { name: "Clear search" }).first().click();
    assert.equal(await page.locator("article").count(), catalogCount);
  });
  await check("research filters", async () => {
    await page.getByRole("button", { name: "Hacking", exact: true }).click();
    assert.equal(await page.locator("article").count(), 2);
    await page.getByRole("button", { name: "Bug bounty", exact: true }).click();
    assert.equal(await page.locator("article").count(), 7);
    await page.getByRole("button", { name: "All MCPs", exact: true }).click();
  });
  await check("native installed details and server configuration", async () => {
    await page.getByRole("button", { name: /^Installed/ }).click();
    installedCount = await page.locator("article").count();
    assert.ok(installedCount > 0 && installedCount <= catalogCount + 1); // plus Roblox Studio
    await page
      .getByRole("button", { name: "View UnknownCheats details" })
      .click();
    const dialog = page.getByRole("dialog");
    assert.match(await dialog.innerText(), /23 tools/);
    await dialog
      .getByRole("button", { name: "Configuration", exact: true })
      .click();
    await dialog.getByPlaceholder("chromium", { exact: true }).waitFor();
    assert.ok(
      await dialog
        .getByRole("button", { name: "Save configuration", exact: true })
        .isEnabled(),
    );
    await privateScreenshot(page, { path: "artifacts/desktop-configuration.png" });
    await dialog.getByRole("button", { name: "Close dialog" }).click();
  });
  await check("stable JSON and Codex TOML connection exports", async () => {
    await page.getByRole("button", { name: "Discover", exact: true }).click();
    await page
      .getByRole("button", { name: "Connect to your AI", exact: true })
      .click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("tab", { name: "Manual setup" }).click();
    await page.waitForFunction(() =>
      document.querySelector("dialog pre")?.textContent?.includes("mcpServers"),
    );
    const json = JSON.parse(await dialog.locator("pre").innerText());
    assert.equal(Object.keys(json.mcpServers).length, installedCount);
    assert.ok(
      Object.values(json.mcpServers).every(
        (server) => server.args[0] === "--mcp",
      ),
    );
    await dialog.getByRole("button", { name: /Codex/ }).click();
    assert.match(await dialog.locator("pre").innerText(), /\[mcp_servers\./);
    assert.match(await dialog.locator("pre").innerText(), /--mcp/);
    await privateScreenshot(page, { path: "artifacts/desktop-connect.png" });
    await dialog.getByRole("button", { name: "Close dialog" }).click();
  });
  await check("native settings IPC and diagnostics", async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const toggle = page.getByRole("switch", { name: "Automatic MCP updates" });
    const initial = await toggle.getAttribute("aria-checked");
    await toggle.click();
    await page.waitForFunction(
      (before) =>
        document
          .querySelector("[role=switch]")
          ?.getAttribute("aria-checked") !== before,
      initial,
    );
    await toggle.click();
    await page.waitForFunction(
      (before) =>
        document
          .querySelector("[role=switch]")
          ?.getAttribute("aria-checked") === before,
      initial,
    );
    await page.getByRole("button", { name: /View diagnostics/ }).click();
    const dialog = page.getByRole("dialog");
    const diagnostics = JSON.parse(await dialog.locator("pre").innerText());
    assert.equal(diagnostics.installedCount, installedCount);
    assert.equal(diagnostics.secretsIncluded, false);
    await dialog.getByRole("button", { name: "Close dialog" }).click();
  });
  await check("real activity and up-to-date state", async () => {
    await page.getByRole("button", { name: "Activity", exact: true }).click();
    assert.match(
      await page.locator("body").innerText(),
      /activated after verifying/,
    );
    await page.getByRole("button", { name: "Updates", exact: true }).click();
    assert.match(await page.locator("body").innerText(), /all caught up/);
  });
  await page.getByRole("button", { name: "Discover", exact: true }).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  await privateScreenshot(page, { path: "artifacts/desktop-catalog.png" });
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = String(error);
  console.error(String(error));
  process.exitCode = 1;
} finally {
  await writeFile(
    "artifacts/webview-smoke.json",
    JSON.stringify(publicReport(report), null, 2) + "\n",
  );
  await browser.close();
}
