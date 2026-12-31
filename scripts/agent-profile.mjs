// Usage: node scripts/agent-profile.mjs <exe> [default|none|multi|history|ui] [screenshot folder] [--memory] [--preview]
// --preview opts in to a real request for example.org in the isolated UI fixture.
// Memory sampling is optional because it increases the pre-click idle interval.
import { spawn, execFileSync } from "node:child_process";
import { writeFile, mkdir, mkdtemp } from "node:fs/promises";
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
const mode = process.argv[3] || "default";
assert(["default", "multi", "history", "ui", "none"].includes(mode));
if (mode === "ui")
  assert(
    process.argv[4],
    "Choose an output folder for synthetic UI screenshots",
  );

const kinds = [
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
];
const sid = crypto.randomUUID();
if (mode !== "default") {
  const home = join(root, "hub", "agent");
  await mkdir(join(home, "sessions"), { recursive: true });
  const providers =
    mode === "none"
      ? []
      : kinds
          .slice(0, 4)
          .map((kind, i) => ({
            kind,
            id: crypto.randomUUID(),
            label: "Example " + i,
            createdAt: 1,
            profileDir: null,
            enabled: true,
          }));
  const projects = [],
    sessions = [];
  if (mode === "history" || mode === "ui") {
    for (let i = 0; i < 5; i++) {
      const path = join(root, "sample" + i);
      await mkdir(path);
      projects.push({
        name: "Project " + i,
        id: crypto.randomUUID(),
        path,
        createdAt: 1,
      });
    }
    for (let i = 0; i < 500; i++)
      sessions.push({
        id: i ? crypto.randomUUID() : sid,
        projectId: projects[i % 5].id,
        title: "Test " + i,
        createdAt: 1,
        updatedAt: Date.now() - i * 1000,
        providerInstanceId: providers[0].id,
        status: "idle",
      });
    const messages = Array.from({ length: 1000 }, (_, i) => ({
      id: crypto.randomUUID(),
      role: i % 2 ? "assistant" : "user",
      createdAt: Date.now() + i,
      text: "Synthetic test message " + i + " example ".repeat(50),
      ...(!(i % 2) && {
        turnSettings: {
          providerId: providers[0].id,
          providerKind: "claude",
          accountLabel: "alex…@g…",
          model: "Fixture",
        },
      }),
    }));
    if (mode === "ui") {
      messages.length = 2;
      const key = crypto.randomUUID() + "-notes.txt";
      const data = Buffer.from("   Zażółć 👋\r\n\n".repeat(800));
      await mkdir(join(home, "attachments", sid), { recursive: true });
      await writeFile(join(home, "attachments", sid, key), data);
      messages[0].text = "Synthetic fixture";
      messages[0].attachments = [
        {
          name: "notes.txt",
          kind: "file",
          mime: "text/plain",
          id: crypto.randomUUID(),
          storage_key: key,
          bytes: data.length,
          provenance: "paste",
        },
      ];
      messages[1].text = "See [reference](https://example.org/) for details.";
    }
    await writeFile(
      join(home, "sessions", sid + ".json"),
      JSON.stringify({ schemaVersion: 1, messages }),
    );
  }
  await writeFile(
    join(home, "state.json"),
    JSON.stringify({
      schemaVersion: 1,
      providers,
      projects,
      sessions,
      dismissedDefaults: kinds,
    }),
  );
}
const boot = Date.now();
const child = spawn(resolve(process.argv[2]), [], {
  stdio: "ignore",
  env: {
    ...isolated,
    PATH: join(process.env.SystemRoot, "System32"),
    XIM3K_HUB_DATA_DIR: join(root, "hub"),
    XIM3K_HUB_CLIENTS_ROOT: join(root, "clients"),
    WEBVIEW2_USER_DATA_FOLDER: join(root, "webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      "--remote-debugging-address=127.0.0.1 --remote-debugging-port=" + port,
  },
});
let browser;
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
  page.setDefaultTimeout(30000);
  await page.locator(".mcp-card").first().waitFor();
  assert(page.url().startsWith("http://tauri.localhost/"));
  const hub = Date.now() - boot;
  const sample = () => {
    const ps = [
      "$tree=@(" + child.pid + ")",
      "$rows=Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\"",
      "foreach($depth in 1..4){$tree+=@($rows | Where-Object { $tree -contains $_.ParentProcessId } | Select-Object -ExpandProperty ProcessId)}",
      "$p=Get-Process -Id ($tree | Sort-Object -Unique) -ErrorAction SilentlyContinue",
      "@{ processes=$p.Count; workingMiB=[Math]::Round(($p | Measure-Object WorkingSet64 -Sum).Sum / 1MB); cpuMs=[Math]::Round(($p | Measure-Object CPU -Sum).Sum * 1000) } | ConvertTo-Json -Compress",
    ].join("; ");
    return JSON.parse(
      execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], {
        windowsHide: true,
        encoding: "utf8",
      }),
    );
  };
  if (process.argv.includes("--memory"))
    console.log("Hub", JSON.stringify(sample()));

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const metrics = async () =>
    Object.fromEntries(
      (await cdp.send("Performance.getMetrics")).metrics.map((m) => [
        m.name,
        m.value,
      ]),
    );
  const before = await metrics();
  page.on("pageerror", (e) => console.error(e.message.slice(0, 200)));
  await page.evaluate(() => {
    window.trace = [];
    let fn;
    Object.defineProperty(window, "xim3kLibreChatRequest", {
      configurable: true,
      set(v) {
        fn = v;
      },
      get() {
        return (
          fn &&
          (async (r) => {
            let t = performance.now();
            try {
              return await fn(r);
            } finally {
              window.trace.push([
                new URL(r.url).pathname,
                Math.round(
                  t - performance.getEntriesByName("click")[0].startTime,
                ),
                Math.round(performance.now() - t),
              ]);
            }
          })
        );
      },
    });
    document.addEventListener("click", () => performance.mark("click"), true);
  });
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "Agent", exact: true }).click();
    await page
      .waitForFunction(
        () =>
          document
            .querySelector("iframe[data-ready=true]")
            ?.contentDocument?.querySelector("textarea:enabled")
            ?.getClientRects().length,
        null,
        { timeout: 5500 },
      )
      .catch(() => {});
    const result = await page.evaluate(() => {
      const f = document.querySelector("iframe").contentWindow.performance;
      const t = performance.getEntriesByName("click").at(-1).startTime;
      return {
        elapsed: Math.round(performance.now() - t),
        marks: performance
          .getEntriesByType("mark")
          .filter((e) => e.startTime >= t)
          .map((e) => [e.name, Math.round(e.startTime - t)]),
        resources: f
          .getEntriesByType("resource")
          .sort((a, b) => b.duration - a.duration)
          .slice(0, 4)
          .map((e) => [
            e.name.split("/").pop(),
            Math.round(e.startTime),
            Math.round(e.duration),
          ]),
        dom: Math.round(
          f.getEntriesByType("navigation")[0].domContentLoadedEventEnd,
        ),
        ipc:
          t === performance.getEntriesByName("click")[0].startTime
            ? window.trace
            : [],
        heap: performance.memory.usedJSHeapSize,
      };
    });
    const after = await metrics();
    const marks = Object.fromEntries(result.marks);
    const shell = marks["xim3k:agents:shell-visible"],
      composer = marks["xim3k:agents:composer-ready"];
    const requests = result.ipc
      .filter(([s]) => /config$|endpoints$|convos$/.test(s))
      .slice(0, 15);
    console.log(
      JSON.stringify({
        hub,
        i,
        shell,
        composer,
        elapsed: result.elapsed,
        drafts:
          marks["xim3k:agents:drafts-ready"] -
          marks["xim3k:agents:drafts-start"],
        dom: result.dom,
        resources: result.resources,
        requests,
        heapBefore: Math.round(before.JSHeapUsedSize / 1048576),
        heap: Math.round(after.JSHeapUsedSize / 1048576),
        cpu: Math.round(1000 * (after.TaskDuration - before.TaskDuration)),
      }),
    );

    if (!i)
      await page
        .frameLocator("iframe")
        .getByRole("button", { name: "Back to hub" })
        .first()
        .click();
  }
  if (mode === "history" || mode === "ui") {
    console.log(
      await page.evaluate(async (sid) => {
        const t = performance.now();
        const res = await window.xim3kLibreChatRequest(
          new Request(location.origin + "/api/messages/" + sid),
        );
        const rows = await res.json();
        return {
          messages: rows.length,
          ms: Math.round(performance.now() - t),
          sender: rows[1]?.sender,
        };
      }, sid),
    );
  }
  if (mode === "ui") {
    const frame = page.frameLocator("iframe");
    const click = async (text) =>
      frame.getByText(text, { exact: true }).first().click({ timeout: 4000 });
    const section = async (name) =>
      frame
        .locator("[data-section-actions]")
        .filter({ hasText: name })
        .first()
        .click({ timeout: 4000 });

    await section("Projects");
    assert(
      await frame.getByText("New project", { exact: true }).first().isVisible(),
    );
    await page.keyboard.press("Escape");
    await section("Chats");
    await click("New chat in project…");
    const search = frame.getByPlaceholder("Search projects");
    await search.fill("Project 2", { timeout: 3500 });
    await wait(300);
    await page.screenshot({
      path: join(process.argv[4], "project-picker.png"),
    });
    await frame
      .locator(".xim-section-menu")
      .getByText("Project 2", { exact: true })
      .click({ timeout: 3500 });
    await wait(300);
    assert(new URL(page.frames()[1].url()).searchParams.has("projectId"));
    await section("Chats");
    await click("New chat without a project");
    await wait(400);
    assert(!new URL(page.frames()[1].url()).searchParams.has("projectId"));
    await page.screenshot({ path: join(process.argv[4], "standalone.png") });
    await page.frames()[1].evaluate((id) => {
      history.pushState(null, "", "/librechat/c/" + id);
      dispatchEvent(new PopStateEvent("popstate"));
    }, sid);
    await wait(1200);

    await page.screenshot({ path: join(process.argv[4], "history.png") });
    await click("notes.txt");
    await wait(400);
    const raw = await frame
      .locator("dialog[open] pre")
      .first()
      .textContent({ timeout: 3000 });
    assert.equal(raw, "   Zażółć 👋\r\n\n".repeat(800));
    console.log("PASS exact paste preview");
    await page.keyboard.press("Escape");
    await frame
      .getByText("reference", { exact: true })
      .first()
      .hover({ timeout: 3000 });
    await frame.locator(".hub-link").waitFor({ timeout: 3000 });
    await wait(350);
    await page.screenshot({ path: join(process.argv[4], "link.png") });
    if (process.argv.includes("--preview")) {
      await click("Enable web previews");
      await wait(1800);
      await page.screenshot({
        path: join(process.argv[4], "link-preview.png"),
      });
      console.log(
        "link",
        await frame.locator(".hub-link").innerText({ timeout: 3000 }),
      );
    }
  }
  await wait(mode === "default" || mode === "multi" ? 3200 : 300);
  if (process.argv.includes("--memory"))
    console.log("Agents", JSON.stringify(sample()));
  console.log(
    JSON.stringify(
      await page.evaluate(() =>
        performance
          .getEntriesByType("measure")
          .filter((e) => e.name.startsWith("xim3k"))
          .map((e) => [e.name, Math.round(e.duration)]),
      ),
    ),
  );
} finally {
  await browser?.close();
  child.kill();
}
