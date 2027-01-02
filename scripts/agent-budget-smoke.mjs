// Usage: node scripts/agent-budget-smoke.mjs <packaged exe> <output folder> [scale]
import { spawn, execFileSync } from "node:child_process";
import { readFile, writeFile, mkdir, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";

await mkdir(".test-data", { recursive: true });
const root = await mkdtemp(resolve(".test-data/provider-smoke-"));

const probe = createServer();
await new Promise((r) => probe.listen(0, "127.0.0.1", r));
const port = probe.address().port;
await new Promise((r) => probe.close(r));
const isolated = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"),
);

const out = resolve(process.argv[3] || "artifacts/budget-smoke");
await mkdir(out, { recursive: true });
const home = join(root, "hub", "agent"),
  account = crypto.randomUUID();
const path = join(root, "żółć notes.txt");
await mkdir(home, { recursive: true });
await writeFile(path, "Do not copy this content.");
await writeFile(
  join(root, "codex.cmd"),
  '@echo off\r\n"' +
    process.execPath +
    '" "' +
    resolve("scripts/agent-budget-fixture.mjs") +
    '" %*\r\n',
);
await writeFile(
  join(home, "state.json"),
  JSON.stringify({
    schemaVersion: 1,
    providers: [
      {
        id: account,
        kind: "codex",
        label: "Simulation",
        createdAt: 1,
        profileDir: null,
        enabled: true,
      },
    ],
    dismissedDefaults: [
      "claude",
      "codex",
      "gemini",
      "opencode",
      "pi",
      "kiro",
      "fx",
      "muse",
      "cursor",
      "grok",
      "antigravity",
    ],
    projects: [],
    sessions: [],
  }),
);
const log = join(root, "wire.log");
const scale = process.argv[4] || "1";
console.log("Using isolated data", root);
const boot = Date.now();
const child = spawn(resolve(process.argv[2]), [], {
  stdio: "ignore",
  env: {
    ...isolated,
    PATH: root + ";" + join(process.env.SystemRoot, "System32"),
    HUB_FIXTURE_LOG: log,
    HUB_RESET: String(Math.floor(Date.now() / 1000) + 210000),
    XIM3K_HUB_DATA_DIR: join(root, "hub"),
    XIM3K_HUB_CLIENTS_ROOT: join(root, "clients"),
    WEBVIEW2_USER_DATA_FOLDER: join(root, "webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      "--force-device-scale-factor=" +
      scale +
      " --remote-debugging-address=127.0.0.1 --remote-debugging-port=" +
      port,
  },
});
let browser,
  recording = false,
  video;
const demo = !!process.env.HUB_DEMO;
try {
  for (let i = 0; i < 80; i++) {
    try {
      browser = await chromium.connectOverCDP("http://127.0.0.1:" + port, {
        timeout: 800,
      });
      break;
    } catch {
      await wait(150);
    }
  }
  assert(browser);
  let page;
  for (let i = 0; i < 350 && !page; i++) {
    page = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((item) => item.url().startsWith("http://tauri.localhost/"));
    if (!page) await wait(150);
  }
  assert(page);
  page.setDefaultTimeout(9000);
  await page.locator(".mcp-card").first().waitFor();
  assert(page.url().startsWith("http://tauri.localhost/"));
  const hub = Date.now() - boot;

  await page.evaluate((theme) => {
    localStorage.setItem("color-theme", theme);
    const label = document.createElement("span");
    label.style.cssText =
      "position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none;color:white;background:#23554e;border-radius:4px;padding:3px 12px;font:600 12px Segoe UI";
    label.textContent = "SIMULATED PROVIDER   /   LOCAL TEST";
    document.body.append(label);
  }, process.env.HUB_FIXTURE_THEME || "light");
  const shot = async (label) => {
    await wait(demo ? 1400 : 250);
    await page.screenshot({ path: join(out, label + ".png") });
  };
  page.on("console", (m) => {
    if (m.type() === "error") console.log(m.text().slice(0, 140));
  });
  page.on("pageerror", (e) =>
    console.log("Page error", e.message.slice(0, 200)),
  );
  const f = page.frameLocator("iframe");
  try {
    await page.getByRole("button", { name: "Agent", exact: true }).click();
    await f.locator("textarea:visible").first().waitFor();
    console.log("Boot and navigation ms", hub, Date.now() - boot - hub);
    const button = (name) =>
      f.getByRole("button", { name, exact: typeof name === "string" }).first();
    await f.locator("button.hub-shield").last().waitFor();
    console.log(
      "Controls",
      await f
        .locator(".hub-shield")
        .evaluateAll((nodes) => nodes.map((n) => n.title)),
    );
    const model = await page.evaluate(
      async (id) =>
        window.__TAURI_INTERNALS__.invoke("agent_models", {
          providerInstanceId: id,
        }),
      account,
    );
    assert(
      JSON.stringify(model).includes("fixture"),
      "Refusing a non-fixture CLI",
    );
    if (await button("Skip").isVisible()) await button("Skip").click();
    console.log(
      "Toolbar",
      await f
        .locator("[data-hub-permissions]")
        .evaluate((el) => [
          getComputedStyle(el).display,
          getComputedStyle(el).flexDirection,
          el.querySelector("style")?.innerText.slice(0, 200),
        ]),
    );
    if (demo) {
      recording = true;
      video = (async () => {
        let n = 0;
        while (recording) {
          await page.screenshot({
            path: join(out, "frame-" + String(n++).padStart(4, "0") + ".jpg"),
            quality: 90,
          });
          await wait(100);
        }
        console.log("Recorded frames", n);
      })();
    }
    await button(/Ask for approval/).click();
    await shot("01-access");
    await f
      .getByRole("menuitemradio", { name: /Read-only/ })
      .first()
      .click();
    await button(/Task budget/).click();
    const flow = process.env.HUB_FIXTURE_FLOW;
    if (flow === "points")
      await f.getByLabel("Account-wide increase (pp)").fill("5");
    else await button("5k").click();
    await shot("02-budget");
    await button("Apply budget").click();
    const folder = join(root, "test folder"),
      file = join(root, "sample #2.txt");
    await mkdir(folder);
    const dialog = (target) =>
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-File",
          resolve("scripts/agent-test-picker.ps1"),
          String(child.pid),
          target,
        ],
        {
          windowsHide: true,
          timeout: 14000,
          env: {
            ...process.env,
            HUB_TEST_ROOT: target.endsWith(".png") ? out : root,
            HUB_TEST_PARENT: String(process.pid),
          },
        },
      );
    if (process.env.HUB_TEST_DIALOGS === "1") {
      await button(/Attach and tools/i).click();
      await shot("02b-attach");
      await f
        .getByText(/^Attach from PC/)
        .first()
        .click();
      dialog(path);
      await button("Remove żółć notes.txt").waitFor();
      await button(/Attach and tools/i).click();
      await f.getByText("More upload options", { exact: true }).first().click();
      await shot("02b-folder");
      await f.getByText("Reference folder", { exact: true }).first().click();
      dialog(folder);
      await button("Remove test folder").waitFor();
      await shot("02c-picked");
      console.log("File and folder picked");
    }
    await writeFile(file, "Additional fixture content");
    await page.evaluate(
      async (paths) => {
        const slot = document
          .querySelector("iframe")
          .contentDocument.querySelector("[data-hub-tray]");
        const rect = slot
          .closest("form")
          .querySelector("textarea")
          .getBoundingClientRect();
        const frame = document.querySelector("iframe").getBoundingClientRect();
        const position = {
          x: (frame.x + rect.x + 10) * devicePixelRatio,
          y: (frame.y + rect.y + 10) * devicePixelRatio,
        };
        await window.__TAURI_INTERNALS__.invoke("plugin:event|emit", {
          event: "tauri://drag-drop",
          payload: { paths, position },
        });
      },
      [path, file, folder, path],
    );
    await f.locator("[data-hub-reference]").first().waitFor();
    assert.equal(await f.locator("[data-hub-reference]").count(), 3);
    await shot("03-reference");
    await page.evaluate(() => {
      const iframe = document.querySelector("iframe");
      window.navigationLog = [];
      const view = iframe.contentWindow;
      view.navigation.addEventListener("currententrychange", (e) =>
        window.navigationLog.push([
          e.navigationType,
          view.location.pathname,
          view.history.state?.key,
          iframe.dataset.hubSession,
        ]),
      );
      new MutationObserver(() =>
        window.navigationLog.push(["session", iframe.dataset.hubSession]),
      ).observe(iframe, {
        attributes: true,
        attributeFilter: ["data-hub-session"],
      });
    });
    await f.locator("textarea:visible").first().press("Enter");
    await f.getByRole("radio", { name: /Changed files/ }).click();
    await f.getByRole("radio", { name: "Markdown" }).click();
    await shot("04-question");
    await button("Submit answers").click();
    await f.locator(".hub-answer").first().waitFor({ state: "detached" });
    const text = f.locator("textarea:visible").first();
    if (["queue", "replace", "timeout"].includes(flow)) {
      await text.fill("Next verified turn");
      await button(flow === "queue" ? "Queue" : "Interrupt & send").click();
      await wait(240);
      assert(!(await readFile(log, "utf8")).includes("follow-up"));
      await shot("05-waiting");
      if (flow === "timeout") {
        await f
          .getByText("Stop unconfirmed", { exact: true })
          .first()
          .waitFor({ timeout: 17000 });
        const data = await page.evaluate(() =>
          window.__TAURI_INTERNALS__.invoke("agent_radar"),
        );
        assert(!data.queue[data.tasks[0].session]?.length);
        assert.equal(data.tasks.length, 1);
        assert.equal(
          (await readFile(log, "utf8")).split("interrupt\n").length,
          2,
        );
        await shot("06-unconfirmed");
      } else {
        let tasks;
        for (let i = 0; i < 80; i++) {
          tasks = await page.evaluate(
            async () =>
              (await window.__TAURI_INTERNALS__.invoke("agent_radar")).tasks,
          );
          if (tasks.length === 2 && tasks[0].ended) break;
          await wait(120);
        }
        assert.equal(tasks.length, 2);
        assert.equal(tasks[0].status, "Completed");
        assert.equal(
          tasks[1].status,
          flow === "queue" ? "Completed" : "Interrupted",
        );
        assert.equal(
          await readFile(log, "utf8"),
          "read-only\nstart with local reference\nanswers\n" +
            (flow === "queue" ? "completed\n" : "interrupt\ninterrupted\n") +
            "follow-up\n",
        );
        await wait(700);
        await shot("06-follow-up");
      }
      console.log("Follow-up gating verified", flow);
    } else {
      if (flow === "live") {
        await f
          .locator(".hub-live")
          .getByText(/25 → 27%/)
          .waitFor();
        await button(/Task budget/).click();
        await button("Off").click();
        await button("Weekly").click();
        await f.getByLabel("Account-wide increase (pp)").fill("5");
        await button("Apply budget").click();
        await f
          .locator(".hub-live")
          .getByText(/25 → 27% \/ 30%/)
          .waitFor();
        await shot("04a-live-budget");
      }
      if (!demo) {
        await text.fill("Discard this queued follow-up");
        await button("Queue").click();
        await button("Cancel queued message").waitFor();
        await shot("04b-queue");
        await button("Cancel queued message").click();
        await button("Cancel queued message").waitFor({ state: "detached" });
      }
      await text.fill("Focus on tests");
      await button("Steer now").click();
      await f
        .getByText(/Steer accepted/)
        .first()
        .waitFor();
      await wait(2100);
      await shot("05-live");
      await f.getByText(/Interrupted · Review/).waitFor();
      await shot("06-interrupted");
      assert.equal(await text.inputValue(), "", "Consumed steer reappeared");
      assert.equal(await readFile(path, "utf8"), "Do not copy this content.");
      assert.equal(
        await readFile(log, "utf8"),
        "read-only\nstart with local reference\nanswers\nsteer\ninterrupt\ninterrupted\n",
      );
      const result = await page.evaluate(() =>
        window.__TAURI_INTERNALS__.invoke("agent_radar"),
      );
      assert.equal(result.tasks[0].usage.outputTokens, 1000);
      assert.equal(result.tasks[0].windows[1].used, 30);
      assert.equal(result.tasks[0].status, "Interrupted");
      if (flow === "points" || flow === "live") {
        assert.equal(result.tasks[0].windows[1].baseline, 25);
        assert.equal(result.tasks[0].budget.tokens, 0);
        assert.equal(result.tasks[0].windows[1].threshold, 30);
      }
      console.log("Wire and usage verified");
      await button(/^Usage/).click();
      await f.locator(".hub-radar summary").first().click();
      await f
        .locator(".hub-radar")
        .evaluate((n) => n.scrollIntoView({ block: "start" }));
      await shot("07-radar");
      await button("Preview PNG").click();
      await shot("08-preview");
      if (process.env.HUB_TEST_DIALOGS === "1") {
        const png = join(out, "simulated-receipt.png");
        await button("Save PNG").click();
        dialog(png);
        for (let i = 0; i < 30; i++) {
          if (await readFile(png).catch(() => null)) break;
          await wait(100);
        }
        const bytes = await readFile(png);
        assert.equal(bytes.subarray(1, 4).toString(), "PNG");
        assert(!bytes.includes(path));
        console.log("Native PNG save verified", bytes.length);
      }
    }
  } catch (e) {
    await shot("failure");
    console.log(
      "Diagnostics",
      await page.evaluate(async () => {
        const doc = document.querySelector("iframe").contentDocument;
        const task = (await window.__TAURI_INTERNALS__.invoke("agent_radar"))
          .tasks[0];
        return [
          window.navigationLog,
          doc.location.pathname,
          task?.status,
          task &&
            (
              await window.__TAURI_INTERNALS__.invoke("agent_requests", {
                sessionId: task.session,
              })
            ).length,
          Array.from(doc.querySelectorAll("[data-hub-tray]")).map((el) => [
            el.innerHTML.slice(0, 200),
            el.parentElement.outerHTML.slice(0, 250),
          ]),
          doc.querySelector("[data-hub-permissions] style")?.sheet?.cssRules
            .length,
          doc.querySelector("[data-hub-permissions]")?.outerHTML.slice(0, 70),
        ];
      }),
    );
    console.log("Wire", await readFile(log, "utf8").catch(() => "No calls"));
    console.log(
      "Visible controls",
      await f
        .locator("button:visible")
        .evaluateAll((nodes) =>
          nodes.map((n) => n.title || n.ariaLabel || n.innerText).slice(-35),
        ),
    );
    throw e;
  }
} finally {
  recording = false;
  await video;
  await browser?.close();
  child.kill();
}
