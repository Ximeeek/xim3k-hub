import { spawn } from "node:child_process";
import { readFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";

// Start a packaged Hub with an isolated home and a local, deterministic app-server.
const root = await mkdtemp(path.resolve(".test-data/context-"));
const output = path.resolve("artifacts/context");
await mkdir(output, { recursive: true });
const agent = path.join(root, "hub/agent");
await mkdir(agent, { recursive: true });
const createdAt = Date.now();
const account = crypto.randomUUID();
await writeFile(
  path.join(agent, "state.json"),
  JSON.stringify({
    projects: [],
    sessions: [],
    providers: [
      { id: account, kind: "codex", label: "Demo account", createdAt },
    ],
  }),
);
await writeFile(
  path.join(root, "codex.cmd"),
  '@echo off\r\n"' + process.execPath + '" "%~dp0provider.cjs" %*\r\n',
);
await writeFile(
  path.join(root, "provider.cjs"),
  String.raw`
if (process.argv[2] !== "app-server") {
  console.log(process.argv.includes("--version") ? "codex-cli 0.177.3" : "Logged in using ChatGPT");
  process.exit();
}
const write = packet => console.log(JSON.stringify({jsonrpc:"2.0",...packet}));
const threadId = crypto.randomUUID();
require("readline").createInterface({input:process.stdin}).on("line",line=>{
  const {id,method,params} = JSON.parse(line);
  if(method==="thread/start" || method==="turn/start"){
    require("fs").writeFileSync(require("path").join(__dirname,method.split("/")[0]+".json"),
      JSON.stringify([params.approvalPolicy,params.sandbox ?? params.sandboxPolicy?.type]));
  }
  if(id==null)return;
  const turnId = crypto.randomUUID();
  const turn = {id:turnId,status:"inProgress"};
  const model = "fixture-v1";
  const result = {
    "model/list":{data:[{id:model,model,displayName:"Fixture",isDefault:true,hidden:false}]},
    "account/read":{account:{type:"chatgpt",email:"fixture@example.invalid"}},
    "thread/start":{thread:{id:threadId},model},
    "thread/resume":{thread:{id:threadId},model},
    "turn/start":{turn},
  }[method] ?? {};
  write({id,result});
  if(method!=="turn/start" && method!=="thread/compact/start")return;
  const notify=(method,params)=>write({method,params:{threadId,turnId,...params}});
  if(method==="thread/compact/start"){
    setTimeout(()=>{
      notify("turn/started",{turn});
      notify("item/completed",{item:{type:"contextCompaction",id:"compact"}});
      const last={totalTokens:5000,inputTokens:4900,outputTokens:100,cachedInputTokens:0,reasoningOutputTokens:0};
      notify("thread/tokenUsage/updated",{tokenUsage:{last,total:{...last,totalTokens:30000,inputTokens:29800,outputTokens:200},modelContextWindow:100000}});
      notify("turn/completed",{turn:{...turn,status:"completed"}});
    },700);
    return;
  }
  const last={totalTokens:25000,inputTokens:24900,outputTokens:100,cachedInputTokens:0,reasoningOutputTokens:0};
  setTimeout(()=>{
    notify("turn/started",{turn});
    notify("thread/tokenUsage/updated",{tokenUsage:{last,total:last,modelContextWindow:100000}});
    notify("item/agentMessage/delta",{itemId:"one",delta:"Fixture response"});
  },300);
  setTimeout(()=>notify("turn/completed",{turn:{...turn,status:"completed"}}),6000);
});
`,
);
const server = createServer();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
await new Promise((r) => server.close(r));
const env = {
  ...process.env,
  XIM3K_HUB_DATA_DIR: path.join(root, "hub"),
  XIM3K_HUB_CLIENTS_ROOT: path.join(root, "clients"),
  CODEX_HOME: path.join(root, "profile"),
  WEBVIEW2_USER_DATA_FOLDER: path.join(root, "webview"),
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
    "--remote-debugging-address=127.0.0.1 --remote-debugging-port=" + port,
};
for (const key of Object.keys(env))
  if (key.toLowerCase() === "path") env[key] = root + ";" + env[key];
const live = process.argv.includes("--live-codex");
if (live) {
  for (const key of Object.keys(env))
    if (key.toLowerCase() === "path") env[key] = process.env[key];
  if (process.env.CODEX_HOME) env.CODEX_HOME = process.env.CODEX_HOME;
  else delete env.CODEX_HOME;
}
const launch = () =>
  spawn(path.resolve(process.argv[2]), [], { env, stdio: "ignore" });
let child = launch();
let browser, page;
async function connect() {
  for (let i = 0; i < 100 && !browser; i++) {
    await pause(180);
    browser = await chromium
      .connectOverCDP("http://127.0.0.1:" + port, { timeout: 600 })
      .catch(() => null);
  }
  assert(browser);
  for (let i = 0; i < 60 && !page; i++) {
    await pause(150);
    page = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => p.url().startsWith("http://tauri.localhost/"));
  }
  assert(page);
  page.setDefaultTimeout(15000);
  await page
    .getByRole("button", { name: "Agent", exact: true })
    .first()
    .click();
  return page.frameLocator('iframe[title="LibreChat"]');
}
try {
  let f = await connect();
  const initialBrowser = browser;
  let input = f.getByTestId("text-input").first();
  await input.waitFor();
  await f.getByLabel("Permissions", { exact: true }).first().waitFor();
  if (process.argv.includes("--public-pages")) {
    const frame = page
      .frames()
      .find((frame) => frame.url().includes("/librechat/"));
    const images = new Set();
    for (const [name, url] of [
      ["example", "https://example.com/"],
      ["repository", "https://github.com/Ximeeek/xim3k-hub"],
    ]) {
      await frame.evaluate((href) => {
        const link = document.createElement("a");
        link.href = href;
        link.id = "public-test";
        link.textContent = href;
        link.style.cssText = "position:fixed;left:40px;top:80px;z-index:10000";
        document.body.append(link);
      }, url);
      await frame.locator("#public-test").hover();
      const card = frame.locator(".hub-link[aria-label='Link details']");
      await card.waitFor();
      const enable = card.getByRole("button", { name: "Enable web previews" });
      if (await enable.isVisible()) await enable.click();
      const shot = card.locator("[data-page-capture]");
      await shot.waitFor({ timeout: 20000 }).catch(async (error) => {
        console.log("Public preview diagnostic", await card.innerText());
        throw error;
      });
      const raster = await shot.evaluate(async (img) => {
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = 80;
        canvas.height = 50;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, 80, 50);
        return {
          width: img.naturalWidth,
          height: img.naturalHeight,
          colors: new Set(
            new Uint32Array(ctx.getImageData(0, 0, 80, 50).data.buffer),
          ).size,
          src: canvas.toDataURL(),
        };
      });
      assert(
        raster.width >= 800 &&
          raster.height >= 400 &&
          raster.colors > 10 &&
          !images.has(raster.src),
      );
      images.add(raster.src);
      await card.screenshot({ path: path.join(output, name + ".png") });
      console.log(name, raster.width, raster.height, raster.colors);
      await page.keyboard.press("Escape");
      await frame.locator("#public-test").evaluate((el) => el.remove());
    }
  } else if (live) {
    const endpoint = await f
      .locator("[data-hub-permissions]")
      .first()
      .getAttribute("data-hub-permissions");
    const configured = await page
      .frames()
      .find((frame) => frame.url().includes("/librechat/"))
      .evaluate(async () => await (await fetch("/api/endpoints")).json());
    assert.equal(configured[endpoint]?.ximAccount, account);
    await input.fill(
      "Reply with only the word ready. Do not use any tools, read files or run commands.",
    );
    await pause(2500);
    await input.press("Enter");
    const reading = f.getByRole("button", { name: /% context used/ });
    await reading.click({ timeout: 45000 }).catch(async (error) => {
      const body = await f.locator("body").innerText();
      console.log(
        "Diagnostic flags",
        [
          "ready",
          "quota exhausted",
          "failed",
          "unavailable",
          "error",
          "sign in",
          "retry",
        ].filter((word) => body.toLowerCase().includes(word)),
        "draft length",
        (await input.inputValue()).length,
      );
      throw error;
    });
    const meter = f.getByRole("meter", { name: "Context used" });
    await meter.waitFor();
    console.log(
      "Live Codex tokens",
      await meter.getAttribute("aria-valuenow"),
      await meter.getAttribute("aria-valuemax"),
    );
    await pause(500);
    await meter
      .locator("..")
      .screenshot({ path: path.join(output, "live.png") });
    await page.keyboard.press("Escape");
    await pause(1500);
    await input.fill("/compact");
    const compact = f.getByRole("button", { name: /^\/compact/ });
    await compact.waitFor();
    assert(await compact.isEnabled());
    await input.press("Enter");
    await f
      .getByText(/Codex confirmed compaction|Compaction was not confirmed/)
      .waitFor({ timeout: 95000 });
    assert(await f.getByText(/Codex confirmed compaction/).isVisible());
    console.log("Live Codex compaction confirmed");
  } else {
    await page.screenshot({ path: path.join(output, "composer.png") });
    await input.fill("/perm");
    await f.getByText("/permissions", { exact: true }).waitFor();
    await input.press("Enter");
    await pause(150);
    assert.equal(await input.inputValue(), "");
    await input.fill("/");
    await f.getByText("/help", { exact: true }).waitFor();
    await page.screenshot({ path: path.join(output, "commands.png") });
    await input.press("Escape");
    await input.fill("");
    await f.getByTestId("model-selector-button").first().click();
    await f
      .locator('[role="presentation"]')
      .filter({ hasText: /^ChatGPT$/ })
      .first()
      .waitFor();
    await page.screenshot({ path: path.join(output, "picker.png") });
    await page.keyboard.press("Escape");
    await pause(450);
    const permissions = f.getByLabel("Permissions", { exact: true }).first();
    assert.equal(await permissions.inputValue(), "ask");
    page.once("dialog", (dialog) =>
      dialog.message().includes("outside the project")
        ? dialog.accept()
        : dialog.dismiss(),
    );
    await permissions.selectOption("full");
    assert.equal(await permissions.inputValue(), "full");
    await page.screenshot({ path: path.join(output, "permissions.png") });
    const paste = "  zażółć 👋 fixture\r\n".repeat(900);
    async function pasteDraft(paste, screenshot) {
      const clip = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-STA",
          "-Command",
          `
    Add-Type -AssemblyName System.Windows.Forms
    $old = [Windows.Forms.Clipboard]::GetDataObject()
    $ErrorActionPreference='Stop'
    $saved = New-Object Windows.Forms.DataObject
    if ($old) {
      foreach ($format in $old.GetFormats($false)) {
        if ($format -notin @('UnicodeText','Text','System.String','OEMText','Locale','HTML Format','Rich Text Format','Csv','Chromium Web Custom MIME Data Format','Chromium internal source RFH token','Chromium internal source URL')) { exit 1 }
        $item = $old.GetData($format,$false)
        if ($null -eq $item) { exit 2 }
        $saved.SetData($format,$false,$item)
      }
    }
    $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
    try {
      if ($text -eq 'image-fixture') {
        Add-Type -AssemblyName System.Drawing
        $bmp = New-Object Drawing.Bitmap(241,137)
        $g = [Drawing.Graphics]::FromImage($bmp)
        $g.Clear([Drawing.Color]::RoyalBlue)
        $g.FillRectangle([Drawing.Brushes]::Gold,30,30,120,70)
        $g.Dispose()
        [Windows.Forms.Clipboard]::SetImage($bmp)
        $bmp.Dispose()
      } else { [Windows.Forms.Clipboard]::SetText($text) }
      [Console]::WriteLine("ready")
      [Console]::ReadLine() | Out-Null
    } finally {
      $ours = [Windows.Forms.Clipboard]::GetText() -ceq $text
      if ($text -eq 'image-fixture') {
        $current = [Windows.Forms.Clipboard]::GetImage()
        $ours = $current -and $current.Width -eq 241 -and $current.Height -eq 137 -and $current.GetPixel(48,48).ToArgb() -eq [Drawing.Color]::Gold.ToArgb()
        if ($current) { $current.Dispose() }
      }
      if ($ours) {
        if ($old) { [Windows.Forms.Clipboard]::SetDataObject($saved,$true) }
        else { [Windows.Forms.Clipboard]::Clear() }
      }
    }
  `,
        ],
        { windowsHide: true },
      );
      try {
        clip.stdin.write(Buffer.from(paste).toString("base64") + "\n");
        await new Promise((resolve, reject) => {
          clip.stdout.once("data", (b) =>
            b.toString().includes("ready")
              ? resolve()
              : reject(Error("Clipboard unavailable")),
          );
          clip.once("exit", (code) =>
            reject(Error("Clipboard helper failed " + code)),
          );
        });
        await input.click();
        await input.press("Control+v");
        await pause(1200);
        await page.screenshot({ path: path.join(output, screenshot) });
      } finally {
        const done = new Promise((resolve) => clip.once("exit", resolve));
        clip.stdin.end("\n");
        if (clip.exitCode === null) await done;
      }
      if (paste === "image-fixture") return;
      await f
        .getByRole("button", { name: /Edit pasted text/ })
        .first()
        .click();
      const draft = f.getByRole("dialog").locator("textarea");
      await draft.waitFor({ timeout: 4000 });
      assert.equal(
        (await draft.inputValue()).replaceAll("\r\n", "\n") ===
          paste.replaceAll("\r\n", "\n"),
        true,
      );
      await page.keyboard.press("Escape");
    }
    await pasteDraft(paste, "paste.png");
    await input.fill("Measure context");
    await input.press("Enter");
    const preview = async () => {
      await f
        .getByRole("button", { name: "pasted-text.txt", exact: true })
        .first()
        .click({ timeout: 4000 });
      const pre = f.locator("dialog[open] pre");
      await pre.waitFor({ timeout: 4000 });
      const actual = await pre.textContent();
      assert.equal(
        actual.replaceAll("\r\n", "\n") === paste.replaceAll("\r\n", "\n"),
        true,
      );
      await page.screenshot({
        path: path.join(
          output,
          browser === initialBrowser ? "preview.png" : "restart.png",
        ),
      });
      await page.keyboard.press("Escape");
    };
    await preview();
    const gauge = f.getByRole("button", { name: "25% context used" });
    await gauge.click();
    assert.deepEqual(
      JSON.parse(await readFile(path.join(root, "thread.json"), "utf8")),
      ["never", "danger-full-access"],
    );
    assert.deepEqual(
      JSON.parse(await readFile(path.join(root, "turn.json"), "utf8")),
      ["never", "dangerFullAccess"],
    );
    await f.getByRole("meter", { name: "Context used" }).waitFor();
    assert.equal(
      await f
        .getByRole("meter", { name: "Context used" })
        .getAttribute("aria-valuenow"),
      "25000",
    );
    await pause(350);
    await page.screenshot({ path: path.join(output, "context.png") });
    await page.keyboard.press("Escape");
    await input.fill("/compact");
    await input.press("Enter");
    await f.getByText(/Codex confirmed compaction/).waitFor();
    await f
      .getByRole("button", { name: "5% context used", exact: true })
      .waitFor();
    await page.screenshot({ path: path.join(output, "compact.png") });
    await browser.close();
    child.kill();
    await pause(1200);
    browser = page = undefined;
    child = launch();
    f = await connect();
    input = f.getByTestId("text-input").first();
    await f.getByText("Measure context", { exact: true }).first().waitFor();
    const frame = page
      .frames()
      .find((frame) => frame.url().includes("/librechat/"));
    await frame.evaluate(() => {
      const previous = window.fetch;
      window.fetch = function (...args) {
        const url = new URL(args[0]?.url ?? args[0], location.href);
        if (
          url.pathname.startsWith("/api/files/download/") &&
          url.searchParams.has("message")
        )
          window.fixtureLink ??= url.href;
        return previous.apply(this, args);
      };
    });
    await f.getByText("Measure context", { exact: true }).first().click();
    await f
      .getByRole("button", { name: "5% context used", exact: true })
      .waitFor();
    await preview();
    assert.equal(
      await f.getByLabel("Permissions", { exact: true }).first().inputValue(),
      "ask",
    );
    const second = "  reopened \u03b1\u03b2\u03b3 fixture\r\n".repeat(900);
    await pasteDraft(second, "second-draft.png");
    await pasteDraft("image-fixture", "image-draft.png");
    await input.fill("Measure reopened chat");
    await input.press("Enter");
    const attachments = f.getByRole("button", {
      name: "pasted-text.txt",
      exact: true,
    });
    await attachments.nth(1).click({ timeout: 5000 });
    const reopened = f.locator("dialog[open] pre");
    await reopened.waitFor({ timeout: 4000 });
    assert.equal(
      (await reopened.textContent()).replaceAll("\r\n", "\n") ===
        second.replaceAll("\r\n", "\n"),
      true,
    );
    await page.screenshot({ path: path.join(output, "second.png") });
    await page.keyboard.press("Escape");
    await f
      .locator("button:has(img[src^='blob:'])")
      .last()
      .click({ timeout: 5000 });
    const picture = f.locator("dialog[open] img");
    await picture.waitFor({ timeout: 4000 });
    assert.deepEqual(
      await picture.evaluate(async (img) => {
        await img.decode();
        const c = document.createElement("canvas");
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0);
        return [
          img.naturalWidth,
          img.naturalHeight,
          ...ctx.getImageData(48, 48, 1, 1).data,
        ];
      }),
      [241, 137, 255, 215, 0, 255],
    );
    await page.screenshot({ path: path.join(output, "image.png") });
    await page.keyboard.press("Escape");
    const verify = () =>
      frame.evaluate(async () => {
        const link = new URL(window.fixtureLink);
        return [
          (await fetch(link.href)).status,
          (await fetch(link.pathname)).status,
        ];
      });
    assert.deepEqual(await verify(), [200, 200]);
    await pause(6200);
    await input.fill("/new");
    await f.getByText("/new", { exact: true }).waitFor();
    await input.press("Enter");
    await attachments.first().waitFor({ state: "hidden", timeout: 4000 });
    assert.deepEqual(await verify(), [404, 404]);
    await input.fill("Second chat isolation test");
    await input.press("Enter");
    await f.getByRole("button", { name: "25% context used" }).waitFor();
    assert.deepEqual(await verify(), [404, 404]);
    await f.getByText("Measure context", { exact: true }).first().click();
    await attachments.first().waitFor({ timeout: 5000 });
    assert.deepEqual(await verify(), [200, 200]);
    console.log(
      "Verified attachment isolation in a new draft and a second chat and restored access after navigation",
    );
    console.log(
      "Verified new and reopened chat text and image previews, first-turn permissions, numeric context and restart with a native app-server fixture",
      output,
    );
  }
} catch (error) {
  if (!live)
    await page
      ?.screenshot({ path: path.join(output, "failure.png") })
      .catch(() => {});
  throw error;
} finally {
  await browser?.close();
  child.kill();
}
