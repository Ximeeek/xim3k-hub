/** Isolated components and synthetic drafts. No native IPC or GitHub submission. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import { chromium } from "playwright-core";

const fixture = path.resolve(".test-data/hints-report-ui");
await mkdir(fixture, { recursive: true });
await writeFile(path.join(fixture, "index.html"), '<div id="root"></div><script type="module" src="./main.tsx"></script>');
await writeFile(path.join(fixture, "main.tsx"), `
import React from "react";
import { createRoot } from "react-dom/client";
import { Tooltip } from "../../src/Tooltip";
import { ReportBug } from "../../src/ReportBug";
import "../../src/tokens.css";
import "../../src/theme.css";
document.documentElement.dataset.motion = "full";
document.documentElement.dataset.theme = "dark";
window.__drafts = [];
createRoot(document.getElementById("root")).render(<main style={{padding: 24, color: "var(--ink)", background: "var(--paper)", fontFamily: "sans-serif"}}>
  <Tooltip title="Agentic Development Platform" content="This is the client's app integration."><span data-testid="badge">ADP</span></Tooltip>
  <div style={{position: "fixed", right: 4, bottom: 4}}><Tooltip title="Viewport edge" content="This tooltip stays inside the viewport."><span data-testid="edge">EDGE</span></Tooltip></div>
  <div style={{maxWidth: 440, marginTop: 28}}><ReportBug catalog={[{id: "reddit", name: "Reddit", repository: "https://github.com/Ximeeek/reddit-hacking-mcp"}]} onOpen={url => {window.__drafts.push(url)}} /></div>
</main>);
`);
const browserPath = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
assert.ok(browserPath);
const server = await createServer({ configFile: false, plugins: [react()], server: {
  host: "127.0.0.1", port: 0, strictPort: false,
  watch: { ignored: ["**/src-tauri/**", "**/artifacts/**"] },
}, logLevel: "error" });
await server.listen();
const port = server.httpServer.address().port;
let browser;
const checks = [];
const errors = [];
try {
  browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage({ viewport: { width: 950, height: 850 } });
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${port}/.test-data/hints-report-ui/index.html`);
  const badge = page.getByTestId("badge");
  await badge.waitFor();
  const badgeBox = await badge.boundingBox();
  await page.mouse.move(badgeBox.x - 10, badgeBox.y + 5);
  await page.mouse.move(badgeBox.x + 4, badgeBox.y + 5);
  await page.waitForTimeout(120);
  await page.mouse.move(badgeBox.x + badgeBox.width + 15, badgeBox.y + 5);
  await page.waitForTimeout(600);
  assert.equal(await page.getByRole("tooltip").count(), 0);
  checks.push("crossing a badge does not flash a hint");

  await badge.hover();
  await page.waitForTimeout(250);
  assert.equal(await page.getByRole("tooltip").count(), 0);
  await page.getByRole("tooltip").waitFor();
  assert.equal(await badge.evaluate(element => getComputedStyle(element.parentElement).cursor), "default");
  const hint = page.getByRole("tooltip");
  assert.equal(await hint.evaluate(element => element.matches(":popover-open")), true);
  await hint.hover();
  await page.waitForTimeout(180);
  assert.equal(await hint.count(), 1);
  await page.keyboard.press("Escape");
  assert.equal(await hint.count(), 0);
  checks.push("resting pointer opens a themed, hoverable hint without changing cursor; Escape dismisses");

  await badge.locator("..").focus();
  await page.getByRole("tooltip").waitFor();
  assert.ok(await badge.locator("..").getAttribute("aria-describedby"));
  await page.keyboard.press("Escape");
  await page.getByTestId("edge").locator("..").focus();
  await page.getByRole("tooltip").waitFor();
  await page.waitForTimeout(200);
  const box = await page.getByRole("tooltip").boundingBox();
  assert.ok(box.x >= 10 && box.y >= 10 && box.x + box.width <= 940 && box.y + box.height <= 840);
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.documentElement.dataset.motion = "reduced");
  await badge.locator("..").focus();
  await page.getByRole("tooltip").waitFor();
  assert.equal(await page.getByRole("tooltip").evaluate(element => getComputedStyle(element).animationName), "none");
  await page.keyboard.press("Escape");
  checks.push("keyboard focus describes the badge; viewport clamping and reduced motion work");

  const submit = page.getByRole("button", { name: "Report a bug", exact: true });
  assert.equal(await submit.isDisabled(), true);
  await page.getByRole("textbox", { name: "Short title", exact: true }).fill("Łączenie & labels=admin");
  await page.getByRole("textbox", { name: "What happened?", exact: true }).fill("First line\nSecond & assignee=someone");
  await submit.click();
  const hubDraft = new URL(await page.evaluate(() => window.__drafts[0]));
  assert.equal(hubDraft.pathname, "/Ximeeek/xim3k-hub/issues/new");
  assert.equal(hubDraft.searchParams.get("title"), "Łączenie & labels=admin");
  assert.deepEqual([...hubDraft.searchParams.keys()], ["title", "body"]);
  const project = page.getByRole("combobox", { name: "Report a bug in", exact: true });
  await project.click();
  await page.getByRole("option", { name: "Reddit MCP", exact: true }).click();
  await submit.click();
  const mcpDraft = new URL(await page.evaluate(() => window.__drafts[1]));
  assert.equal(mcpDraft.pathname, "/Ximeeek/reddit-hacking-mcp/issues/new");
  assert.ok(mcpDraft.searchParams.get("body").includes("First line\nSecond & assignee=someone"));
  assert.equal(await page.getByRole("textbox", { name: "Short title", exact: true }).inputValue(), "Łączenie & labels=admin");
  checks.push("custom target picker routes unchanged user drafts to hub and MCP issue forms without submitting");

  assert.deepEqual(errors, []);
  await mkdir("artifacts", { recursive: true });
  await writeFile("artifacts/hints-report-ui-smoke.json", JSON.stringify({ testedAt: new Date().toISOString(), personalConfigsTouched: false, githubSubmitted: false, checks, pageErrors: errors }, null, 2) + "\n");
  for (const check of checks) console.log(`PASS ${check}`);
} finally {
  await browser?.close();
  await server.close();
}
