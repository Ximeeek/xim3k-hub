/** Real packaged UX and parallel GitHub/npm installs, isolated from personal data/configs. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { chromium } from "playwright-core";
import { privateScreenshot, publicReport } from "./privacy.mjs";

const executable = path.resolve(
  process.argv[2] ||
    "src-tauri/target/x86_64-pc-windows-msvc/release/xim3k-hub.exe",
);
await mkdir(".test-data", { recursive: true });
const root = await mkdtemp(path.resolve(".test-data/ux-polish-"));
const version = JSON.parse(await readFile("package.json", "utf8")).version;
const screenshots = path.resolve(`artifacts/screenshots-v${version}`);
await mkdir(screenshots, { recursive: true });
const dataRoot = path.join(root, "hub");
const clientsRoot = path.join(root, "clients");
const codexConfig = path.join(clientsRoot, "Home/.codex/config.toml");
await mkdir(path.dirname(codexConfig), { recursive: true });
await writeFile(
  codexConfig,
  "# isolated UX fixture\nmodel = 'fixture-model'\n[mcp_servers.personal]\ncommand = 'keep-existing'\n",
);
const env = {
  ...process.env,
  XIM3K_HUB_DATA_DIR: dataRoot,
  XIM3K_HUB_CLIENTS_ROOT: clientsRoot,
};
const report = {
  testedAt: new Date().toISOString(),
  version,
  realNetworkInstalls: true,
  isolated: true,
  checks: [],
  pageErrors: [],
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cli(args, timeout = 90_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--hub-cli", ...args], {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "",
      err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timeout: ${args[0]}`));
    }, timeout);
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err = (err + chunk).slice(-3000);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`${args[0]} failed: ${err}`));
      try {
        resolve(JSON.parse(out));
      } catch (error) {
        reject(error);
      }
    });
  });
}
await cli(["preferences", JSON.stringify({ autoUpdate: false })]);
const listener = createServer();
await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const child = spawn(executable, [], {
  env: {
    ...env,
    WEBVIEW2_USER_DATA_FOLDER: path.join(root, "WebView"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
  },
  windowsHide: true,
  stdio: "ignore",
});
let browser;
async function check(name, run) {
  const start = Date.now();
  await run();
  report.checks.push({ name, durationMs: Date.now() - start });
  console.log(`PASS ${name}`);
}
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
  assert.ok(page, "The packaged Tauri WebView must be present");
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  const source = (id) => page.locator(`.mcp-card[data-mcp-id="${id}"]`);
  // This legacy regression explicitly follows the OS. Full motion is now a saved
  // app override, and is covered separately by appearance-motion-smoke.mjs.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("combobox", { name: "Animations", exact: true }).click();
  await page.getByRole("option", { name: "Follow system", exact: true }).click();
  await page.getByRole("button", { name: "Discover", exact: true }).click();
  const client = () => page.locator('[data-client-id="codex"]');
  const waitInstalled = async (id) => {
    await source(id)
      .getByRole("button", { name: "Connect", exact: true })
      .waitFor({ timeout: 600_000 });
    assert.equal(
      (await cli(["dashboard"])).catalog.find((entry) => entry.id === id)
        .installed,
      true,
    );
  };
  const connect = async () => {
    await page.getByRole("button", { name: "AI clients", exact: true }).click();
    const action = client().getByRole("button", {
      name: "Connect to Codex",
      exact: true,
    });
    await action.waitFor();
    await action.scrollIntoViewIfNeeded();
    const element = await client().elementHandle();
    const before = await client().boundingBox();
    await action.click();
    await client()
      .getByRole("button", { name: "Codex configured", exact: true })
      .waitFor();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-client-id="codex"]')
          ?.getAttribute("aria-busy") === "false",
    );
    const after = await client().boundingBox();
    assert.ok(
      Math.abs(after.y - before.y) <= 1,
      "Connection must not move the card",
    );
    assert.ok(
      Math.abs(after.height - before.height) <= 1,
      "Connection must not expand the card",
    );
    assert.equal(await element.evaluate((entry) => entry.isConnected), true);
    assert.equal(
      await client()
        .getByRole("button", { name: "Codex configured", exact: true })
        .evaluate((entry) => entry === document.activeElement),
      true,
    );
  };
  await check(
    "custom native titlebar fits content and maximize/restore works",
    async () => {
      await page.locator(".mcp-card").first().waitFor();
      const geometry = await page.evaluate(() => ({
        title: document
          .querySelector(".window-titlebar")
          .getBoundingClientRect()
          .toJSON(),
        sidebar: document
          .querySelector(".sidebar")
          .getBoundingClientRect()
          .toJSON(),
      }));
      assert.equal(geometry.title.top, 0);
      assert.equal(geometry.title.height, 40);
      assert.equal(geometry.sidebar.top, 40);
      await page
        .getByRole("button", { name: "Maximize window", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Restore window", exact: true })
        .waitFor();
      await page
        .getByRole("button", { name: "Restore window", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Maximize window", exact: true })
        .waitFor();
      await page.locator(".window-titlebar-drag").dblclick();
      await page
        .getByRole("button", { name: "Restore window", exact: true })
        .waitFor();
      await page.locator(".window-titlebar-drag").dblclick();
      await page
        .getByRole("button", { name: "Maximize window", exact: true })
        .waitFor();
      await page.getByRole("button", { name: "Hacking", exact: true }).click();
      assert.equal(await page.locator(".mcp-card").count(), 2);
      await page.getByRole("button", { name: "All MCPs", exact: true }).click();
    },
  );
  await check(
    "first live source installs and connects without replacing unrelated Codex settings",
    async () => {
      await source("bugbounty-forum")
        .getByRole("button", { name: "Install", exact: true })
        .click();
      await waitInstalled("bugbounty-forum");
      await connect();
      const text = await readFile(codexConfig, "utf8");
      assert.match(text, /fixture-model/);
      assert.match(text, /keep-existing/);
      assert.match(text, /xim3k-bugbounty-forum/);
    },
  );
  await check(
    "two live GitHub/npm installs run together while cards and spinners stay responsive",
    async () => {
      await page.getByRole("button", { name: "Discover", exact: true }).click();
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await source("elhacker")
        .getByRole("button", { name: "Install", exact: true })
        .click();
      await source("underc0de")
        .getByRole("button", { name: "Install", exact: true })
        .click();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('.mcp-card[aria-busy="true"]').length === 2,
      );
      assert.equal(
        await source("reddit")
          .getByRole("button", { name: "Install", exact: true })
          .isEnabled(),
        true,
      );
      const spinner = source("elhacker").locator(".busy-glyph");
      const first = await spinner.evaluate(
        (entry) => getComputedStyle(entry).transform,
      );
      await pause(130);
      const second = await spinner.evaluate(
        (entry) => getComputedStyle(entry).transform,
      );
      assert.notEqual(
        first,
        second,
        "The normal-motion spinner must visibly rotate",
      );
      assert.equal(
        await source("elhacker").getByRole("progressbar").count(),
        1,
      );
      const overlayBoxes = await page.evaluate(() => ({
        toast: document
          .querySelector(".toast")
          ?.getBoundingClientRect()
          .toJSON(),
        transfers: document
          .querySelector(".transfer-panel")
          .getBoundingClientRect()
          .toJSON(),
      }));
      if (overlayBoxes.toast)
        assert.ok(
          overlayBoxes.toast.bottom <= overlayBoxes.transfers.top,
          "Notifications must not cover the transfer panel",
        );
      await privateScreenshot(page, {
        path: path.join(screenshots, "06-parallel-downloads.png"),
      });
      await page.emulateMedia({ reducedMotion: "reduce" });
      assert.equal(
        await spinner.evaluate(
          (entry) => getComputedStyle(entry).animationName,
        ),
        "none",
      );
      assert.match(
        await page.locator(".transfer-panel").innerText(),
        /2 tools in progress/,
      );
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await Promise.all([
        waitInstalled("elhacker"),
        waitInstalled("underc0de"),
      ]);
      const state = await cli(["dashboard"]);
      assert.equal(state.catalog.filter((entry) => entry.installed).length, 3);
      assert.deepEqual(state.busy, []);
    },
  );
  await check(
    "incremental installs automatically connect both new MCPs without losing external settings",
    async () => {
      await page.getByRole("button", { name: "AI clients", exact: true }).click();
      await client().getByRole("button", { name: "Codex configured", exact: true }).waitFor();
      const text = await readFile(codexConfig, "utf8");
      for (const name of [
        "xim3k-bugbounty-forum",
        "xim3k-elhacker",
        "xim3k-underc0de",
        "keep-existing",
        "fixture-model",
      ])
        assert.ok(text.includes(name));
      await cli(["connect-client", "codex"]);
      assert.equal(
        await readFile(codexConfig, "utf8"),
        text,
        "No-op reconnect must preserve exact bytes",
      );
      await page
        .locator(".toast")
        .waitFor({ state: "hidden", timeout: 10_000 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await privateScreenshot(page, {
        path: path.join(screenshots, "07-stable-automatic-setup.png"),
        fullPage: true,
      });
    },
  );
  await check(
    "direct uninstall preserves research data and client entries; reinstall restores the launcher",
    async () => {
      const configBefore = await readFile(codexConfig, "utf8");
      const marker = path.join(
        dataRoot,
        "data/bugbounty-forum/research-note.txt",
      );
      await mkdir(path.dirname(marker), { recursive: true });
      await writeFile(marker, "preserve research");
      await page
        .getByRole("button", { name: "Installed", exact: false })
        .first()
        .click();
      await source("bugbounty-forum")
        .getByRole("button", { name: /Uninstall/ })
        .click();
      const dialog = page.getByRole("dialog");
      await dialog
        .getByRole("button", { name: "Uninstall MCP", exact: true })
        .waitFor();
      await privateScreenshot(page, {
        path: path.join(screenshots, "08-safe-uninstall.png"),
      });
      await dialog
        .getByRole("button", { name: "Uninstall MCP", exact: true })
        .click();
      await source("bugbounty-forum").waitFor({ state: "hidden" });
      assert.equal(await readFile(marker, "utf8"), "preserve research");
      assert.equal(await readFile(codexConfig, "utf8"), configBefore);
      await page.getByRole("button", { name: "Discover", exact: true }).click();
      await source("bugbounty-forum")
        .getByRole("button", { name: "Install", exact: true })
        .click();
      await waitInstalled("bugbounty-forum");
      assert.equal(await readFile(codexConfig, "utf8"), configBefore);
      assert.ok((await cli(["probe", "bugbounty-forum"])).toolCount > 0);
    },
  );
  await check(
    "minimum window size has no overflow and window control labels remain accessible",
    async () => {
      const session = await browser.contexts()[0].newCDPSession(page);
      await session.send("Emulation.setDeviceMetricsOverride", {
        width: 1000,
        height: 700,
        deviceScaleFactor: 1,
        mobile: false,
      });
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      );
      assert.equal(
        await page
          .getByRole("button", { name: "Minimize window", exact: true })
          .count(),
        1,
      );
      assert.equal(
        await page
          .getByRole("button", { name: "Close window", exact: true })
          .count(),
        1,
      );
      await session.send("Emulation.clearDeviceMetricsOverride");
      await session.detach();
      await page.evaluate(() => window.scrollTo(0, 0));
      await page
        .locator(".toast")
        .waitFor({ state: "hidden", timeout: 10_000 });
      await privateScreenshot(page, {
        path: path.join(screenshots, "01-custom-titlebar-collection.png"),
      });
    },
  );
  assert.deepEqual(report.pageErrors, []);
  await check("native Close control exits the test application", async () => {
    const exit = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Close did not exit the application")),
        5000,
      );
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    await page
      .getByRole("button", { name: "Close window", exact: true })
      .click();
    assert.equal(await exit, 0);
  });
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = String(error);
  console.error(error);
  process.exitCode = 1;
} finally {
  await writeFile(
    "artifacts/ux-polish-smoke.json",
    JSON.stringify(publicReport(report), null, 2) + "\n",
  );
  if (browser) await browser.close().catch(() => {});
  if (child.exitCode === null) child.kill();
}
