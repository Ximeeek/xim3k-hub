// Run only with an isolated WebView profile and disposable Hub data.
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";

const root = await mkdtemp(path.resolve(".test-data/motion-"));
const output = path.resolve("artifacts/agents-motion");
await mkdir(output, { recursive: true });
const server = createServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const env = {
  ...process.env,
  XIM3K_HUB_DATA_DIR: path.join(root, "hub"),
  XIM3K_HUB_CLIENTS_ROOT: path.join(root, "clients"),
  WEBVIEW2_USER_DATA_FOLDER: path.join(root, "webview"),
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
    "--remote-debugging-address=127.0.0.1 --remote-debugging-port=" + port,
};
const agent = path.join(root, "hub/agent");
const project = path.join(root, "project");
await mkdir(path.join(agent, "sessions"), { recursive: true });
await mkdir(project);
await writeFile(path.join(project, "review.html"), "<h1>Review text</h1><script>window.pwned=1</script>");
await writeFile(path.join(project, "samples.zip"), Buffer.from("504b0506" + "00".repeat(18), "hex"));
const reviewPath = path.join(project, "review.html").replaceAll("\\", "/");
await copyFile("src-tauri/icons/128x128.png", path.join(project, "sample.png"));
const createdAt = Date.now();
const providerInstanceId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const sessions = ["Visual review", "Release checklist"].map((title) => ({
  id: crypto.randomUUID(),
  title,
  projectId,
  providerInstanceId,
  status: "idle",
  createdAt,
  updatedAt: createdAt,
}));
await writeFile(
  path.join(agent, "state.json"),
  JSON.stringify({
    projects: [{ id: projectId, name: "Motion demo", path: project, createdAt }],
    providers: [{ id: providerInstanceId, kind: "claude", label: "Claude", createdAt }],
    sessions,
  }),
);
for (const session of sessions) {
  const messages = Array.from({ length: session === sessions[0] ? 200 : 2 }, (_, i) => ({
    id: crypto.randomUUID(),
    role: i % 2 ? "assistant" : "user",
    createdAt: createdAt + i,
    text:
      i === 1
        ? `[Discover](sample.png) · [Missing](missing.zip) · [Gallery](${reviewPath.replaceAll(" ", "%20")}) · [Archive](samples.zip) · [Remote](sandbox:/mnt/data/other.png)`
        : i % 2
          ? "Review complete."
          : "Check the layout.",
  }));
  await writeFile(path.join(agent, "sessions", session.id + ".json"), JSON.stringify({ messages }));
}
const child = spawn(path.resolve(process.argv[2]), [], { env, stdio: "ignore" });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let browser, page, cast;
const frames = [];
const report = [];
try {
  for (let i = 0; i < 80 && !browser; i++) {
    await pause(180);
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + port, { timeout: 600 }).catch(() => null);
  }
  assert(browser);
  for (let i = 0; i < 80 && !page; i++) {
    await pause(150);
    page = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => p.url().startsWith("http://tauri.localhost/"));
  }
  assert(page);
  page.setDefaultTimeout(7500);
  page.on("pageerror", (e) => console.error(e.message));
  const enter = async () => {
    await page.getByRole("button", { name: "Agent", exact: true }).first().click();
    await page.locator("iframe[data-ready=true]").waitFor();
    return page.frames().find((f) => f.url().includes("/librechat/"));
  };
  for (const [motion, os, theme, expected] of [
    ["full", "reduce", "dark", "full"],
    ["system", "no-preference", "light", "full"],
    ["system", "reduce", "light", "reduced"],
    ["reduced", "no-preference", "dark", "reduced"],
  ]) {
    await page.emulateMedia({ reducedMotion: os });
    await page.evaluate(
      (p) => {
        localStorage.setItem("color-theme", p.theme);
        localStorage.setItem("xim3k-hub:appearance", JSON.stringify(p));
      },
      { motion, theme },
    );
    await page.reload();
    const start = Date.now();
    const f = await enter();
    const mode = await f.evaluate(() => document.documentElement.dataset.motion);
    console.log(motion, os, mode);
    assert.equal(mode, expected);
    assert.equal(
      await f.evaluate(() => document.documentElement.classList.contains("dark")),
      theme === "dark",
    );
    report.push({ motion, os, mode, theme, entryMs: Date.now() - start });
    await pause(350);
    if (motion === "full") {
      const foreground = await f
        .locator(".xim-profile label")
        .first()
        .evaluate((el) => getComputedStyle(el).color);
      assert.notEqual(foreground, "rgb(0, 0, 0)");
      await page.screenshot({ path: path.join(output, "welcome.png") });
      cast = await page.context().newCDPSession(page);
      cast.on("Page.screencastFrame", ({ sessionId, data, metadata }) => {
        void cast.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
        if (frames.length < 480 && (!frames.length || metadata.timestamp - frames[0].time <= 15))
          frames.push({ data, time: metadata.timestamp });
      });
      await cast.send("Page.startScreencast", {
        format: "jpeg",
        quality: 75,
        maxWidth: 960,
        everyNthFrame: 2,
      });
      const skip = f.getByRole("button", { name: "Skip", exact: true });
      await skip.click();
      await skip.waitFor({ state: "detached" });
    }
    await f.evaluate(() => {
      window.gaps = [];
      window.tasks = [];
      new PerformanceObserver((entries) =>
        window.tasks.push(...entries.getEntries().map((e) => e.duration)),
      ).observe({ type: "longtask" });
      let prev = performance.now();
      requestAnimationFrame(function tick(t) {
        if (t > prev) window.gaps.push(t - prev);
        prev = t;
        if (window.gaps.length < 1200) requestAnimationFrame(tick);
      });
    });
    const snap = async (label) => {
      const sample = await f.evaluate(() => {
        const el = document.querySelector(".xim-settings-tab,.xim-section-menu:popover-open");
        return {
          ...(() => {
            const modal = el?.closest('[role=dialog]');
            if (!modal) return {};
            const rect = modal.getBoundingClientRect();
            const hits = [0.35, 0.65, 0.9].map(y =>
              document.elementFromPoint(rect.left + rect.width * .6, rect.top + rect.height * y));
            return {
              contained: hits.every(hit => hit && modal.contains(hit)),
              focusInside: modal.contains(document.activeElement),
              paneOpacity: Number(getComputedStyle(el).opacity),
              snapshots: document.getAnimations().filter(a => a.effect?.pseudoElement?.includes('view-transition')).length,
            };
          })(),
          time: performance.now(),
          opacity: el && getComputedStyle(el).opacity,
          transform: el && getComputedStyle(el).transform,
          animations: document
            .getAnimations()
            .map((a) => [
              a.animationName || a.transitionProperty,
              a.currentTime,
              a.effect?.getTiming().duration,
            ]),
        };
      });
      report.push({ label, ...sample });
      return sample;
    };
    for (let i = 0; i < (mode === "full" ? 2 : 1); i++) {
      await f.getByTestId("nav-settings").first().click();
      const dialog = f.getByRole("dialog", { name: /^Settings/ });
      await dialog.locator(".xim-settings-tab").waitFor();
      await snap("settings open");
      await pause(95);
      await snap("settings opening");
      await pause(135);
      for (const tab of ["Privacy", "Usage", "Providers"]) {
        await dialog.getByRole("tab", { name: tab, exact: true }).click();
        await dialog.getByRole("tab", { name: tab, exact: true, selected: true }).waitFor();
        const first = await snap(tab + " start");
        await pause(75);
        const mid = await snap(tab + " mid");
        if (mode === "full")
          assert([first, mid].some((s) => s.animations.some(([name]) => name === "xim-rise")));
        await pause(210);
        const settled = await snap(tab + " settled");
        for (const sample of [first, mid, settled]) {
          assert(sample.contained && sample.focusInside, JSON.stringify(sample));
          assert.equal(sample.snapshots, 0);
        }
        assert.equal(settled.paneOpacity, 1);
        if (mode === "reduced")
          assert(!mid.animations.some(([name, , duration]) => name === "xim-rise" && duration > 0));
        if (tab === "Privacy" && motion === "full") {
          const name = dialog.getByPlaceholder("What should we call you?");
          if (!i) {
            await name.fill("Zoë 李");
            await dialog.getByRole("button", { name: "Save", exact: true }).click();
            await f.waitForFunction(() => document.querySelector(".xim-profile input")?.value === "Zoë 李");
          } else {
            await name.waitFor();
            assert.equal(await name.inputValue(), "Zoë 李");
            await dialog.getByRole("button", { name: "Reset", exact: true }).click();
            await f.waitForFunction(() => document.querySelector(".xim-profile input")?.value === "");
          }
        }
        if (i === 0 && tab === "Privacy")
          await page.screenshot({ path: path.join(output, theme + "-" + motion + ".png") });
      }
      await page.keyboard.press("Escape");
      await snap("settings close");
      await pause(65);
      await snap("settings closing");
      await dialog.locator(".xim-settings-tab").waitFor({ state: "detached" });
      await snap("settings closed");
      const heading = f.locator("[data-section-actions]").last();
      if (await heading.count()) {
        await heading.click();
        assert.equal(await f.locator(".xim-section-menu:popover-open").count(), 0);
        await heading.click();
        await heading.click({ button: "right" });
        await f.locator(".xim-section-menu:popover-open").waitFor();
        await snap("section");
        await page.keyboard.press("Escape");
      }
      if (motion === "full") {
        for (const session of sessions) {
          const row = f.getByText(session.title, { exact: true }).filter({ visible: true }).first();
          if (!(await row.count()))
            await f.getByRole("button", { name: "Motion demo", exact: true }).first().click();
          await row.click();
          await f.getByRole("heading", { name: session.title, exact: true }).waitFor();
          await snap("switch chat");
          await pause(250);
          if (session === sessions[0]) {
            const composer = f.getByRole("textbox", { name: "Message input" });
            // The second pass replays local provider events into the already
            // opened background chat. No live provider requests are made.
            const stream = i
              ? page
                  .evaluate(async (sessionId) => {
                    const send = (event) =>
                      window.__TAURI_INTERNALS__.invoke("plugin:event|emit", {
                        event: "agent-event",
                        payload: { sessionId, event },
                      });
                    const messageId = crypto.randomUUID();
                    await send({ kind: "status", status: "running" });
                    for (let n = 0; n < 20; n++) {
                      await send({ kind: "text", messageId, delta: " sample" });
                      await new Promise((resolve) => setTimeout(resolve, 25));
                    }
                    await send({ kind: "status", status: "idle" });
                    return true;
                  }, sessions[1].id)
                  .catch((e) => {
                    console.error(e.message);
                    return false;
                  })
              : Promise.resolve(false);
            await composer.evaluate((el) => {
              el.addEventListener(
                "input",
                () => {
                  const t = performance.now();
                  requestAnimationFrame(() => (window.lastInputMs = performance.now() - t));
                },
                { once: true },
              );
            });
            const t = Date.now();
            await composer.fill("Draft only");
            await composer.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(true))));
            report.push({
              fillToFrameMs: Date.now() - t,
              inputToFrameMs: await f.evaluate(() => window.lastInputMs),
              syntheticBackground: await stream,
            });
            await composer.fill("");
            const effort = f.getByRole("button", { name: /thinking|reasoning|effort/i }).first();
            await effort.waitFor({ timeout: 1800 }).catch(() => {});
            if (await effort.count()) {
              for (const edge of ["last", "first"]) {
                await effort.click();
                const levels = f.getByRole("radio");
                await levels.first().waitFor();
                await levels[edge]().click();
                await snap("thinking " + edge);
                await pause(225);
                if (await levels.first().isVisible()) await page.keyboard.press("Escape");
              }
            } else report.push({ thinking: "unavailable" });
          } else {
            await f.getByText("Discover", { exact: true }).first().click();
            await f.locator("dialog.hub-artifact img").waitFor();
            await page.screenshot({ path: path.join(output, "artifact.png") });
            await page.keyboard.press("Escape");
            await f.getByText("Archive", { exact: true }).first().click();
            await f
              .locator("dialog.hub-artifact")
              .getByText(/samples.zip/)
              .waitFor();
            await page.keyboard.press("Escape");
            await f.getByText("Gallery", { exact: true }).first().click();
            await f.locator("dialog.hub-artifact").getByText("Review text", { exact: true }).waitFor();
            assert.equal(await f.evaluate(() => window.pwned), undefined);
            await page.keyboard.press("Escape");
            await f.getByText("Missing", { exact: true }).first().click();
            await f.getByText(/Artifact unavailable/).waitFor();
            await page.keyboard.press("Escape");
          }
        }
      }
      await f.getByRole("button", { name: "Back to hub" }).first().click();
      const warm = Date.now();
      await enter();
      report.push({ warmMs: Date.now() - warm });
      await f.getByRole("button", { name: "New standalone chat" }).first().click();
      await pause(350);
    }
    report.push(await f.evaluate(() => ({ frameGaps: window.gaps, longTasks: window.tasks })));
    if (motion === "full") {
      const a = await f.evaluateHandle(() => {
        const a = document.createElement("a");
        a.href =
          "https://github.com/Ximeeek/treaddock/releases/download/v0.3.0/TreadDock_0.3.0_x64-setup.exe";
        a.textContent = "Download TreadDock";
        a.style.cssText =
          "position:fixed;left:45%;top:40%;z-index:2000;background:Canvas;color:CanvasText;padding:12px";
        document.body.append(a);
        return a;
      });
      await a.hover();
      const card = f.locator(".hub-link");
      await card.getByText("Save as…").waitFor();
      await card.getByText("Enable web previews").click();
      await card.getByText(/application\/octet-stream/).waitFor();
      await page.screenshot({ path: path.join(output, "asset.png") });
      await page.mouse.move(20, 120);
      await card.waitFor({ state: "detached", timeout: 500 });
      await a.click({ button: "right" });
      await card.getByText("Copy link").waitFor();
      await page.keyboard.press("Escape");
      await card.waitFor({ state: "detached" });
      await a.evaluate((el) => el.remove());
    }
    if (motion === "system" && os === "no-preference") await cast.send("Page.stopScreencast");
  }
} catch (e) {
  console.error(e);
  if (page) await page.screenshot({ path: path.join(output, "failure.png") }).catch(() => {});
  process.exitCode = 1;
} finally {
  await Promise.all(
    frames.map(({ data }, i) =>
      writeFile(path.join(output, String(i).padStart(3, "0") + ".jpg"), Buffer.from(data, "base64")),
    ),
  );
  if (frames.length) {
    const sequence = frames.map(({ data, time }) => [Math.round((time - frames[0].time) * 1000), data]);
    await writeFile(
      path.join(output, "playback.html"),
      `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Agents · WebView2 capture</title>
<style>body{background:#161719;color:white;font:16px system-ui;margin:1rem auto;max-width:960px}img{display:block;width:100%;margin-bottom:1rem}input{width:75%;vertical-align:middle}button{padding:6px 12px}</style>
<img alt="Agents window" id="shot"><button id="play">Play</button>
<input type="range" min="0" value="0" id="seek" aria-label="Time"><output id="time"></output>
<script>
const frames=${JSON.stringify(sequence)};
seek.max=frames.at(-1)[0];let start=null,frame=-1;
function show(t){
 let i=frames.findLastIndex(([ms])=>ms<=t);
 if(i>=0&&i!==frame){frame=i;shot.src='data:image/jpeg;base64,'+frames[i][1]}
 seek.value=t;time.textContent=(t/1000).toFixed(2)+' s';
}
function pause(){start=null;play.textContent='Play'}
function tick(now){if(start===null)return;show(Math.min(+seek.max,now-start));if(now-start>=+seek.max)pause();else requestAnimationFrame(tick)}
seek.oninput=()=>{pause();show(+seek.value)};
play.onclick=()=>{if(start!==null)return pause();start=performance.now()-(seek.value===seek.max?0:+seek.value);play.textContent='Pause';requestAnimationFrame(tick)};
show(0);
</script></html>`,
    );
  }
  report.push({ frames: frames.map((f) => f.time) });
  await writeFile(path.join(output, "samples.json"), JSON.stringify(report, null, 2));
  await browser?.close();
  child.kill();
}
