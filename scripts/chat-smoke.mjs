import { spawn, execFileSync } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";

await mkdir(".test-data", { recursive: true });
const root = await mkdtemp(resolve(".test-data/provider-smoke-"));

const waiting = [];
let hits = 0;

const server = createServer(async (req, res) => {
  if (req.url === "/web") {
    hits++;
    return res.end("Browser verification passed. This tab can be closed.");
  }
  if (!req.url.startsWith("/gateway/")) return res.writeHead(404).end();
  assert.equal(req.headers.authorization, "Bearer fixture");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "GET") {
    assert.equal(req.url, "/gateway/v1/models");
    return res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
  }
  assert.equal(req.url, "/gateway/v1/chat/completions");
  req.resume();
  await new Promise((resolve) => waiting.push(resolve));
  const link = "http://127.0.0.1:" + server.address().port + "/web";
  const content = [
    "pong",
    "[browser](" + link + ")",
    link,
    "```powershell",
    "Write-Output 'first'",
    "Write-Output 'second'",
    "```",
    "```cmd",
    "echo ready",
    "ping -n 25 127.0.0.1 >nul",
    "```",
    "```text",
    "copy only",
    "```",
  ].join("\n");
  res.end(JSON.stringify({ choices: [{ message: { content } }] }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port + "/gateway/v1/";
const probe = createServer();
await new Promise((r) => probe.listen(0, "127.0.0.1", r));
const port = probe.address().port;
await new Promise((r) => probe.close(r));
const isolated = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"),
);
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
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await page.waitForFunction(() => !!window.xim3kLibreChatRequest);
  const api = (path, body) =>
    page.evaluate(
      async ([path, body]) => {
        const response = await window.xim3kLibreChatRequest(
          new Request(
            location.origin + "/api/" + path,
            body
              ? {
                  method: "POST",
                  body: JSON.stringify(body),
                  headers: { "Content-Type": "application/json" },
                }
              : {},
          ),
        );
        if (!response.ok)
          throw Error(
            path + " " + response.status + " " + (await response.text()),
          );
        return path.includes("/stream/") ? response.text() : response.json();
      },
      [path, body],
    );
  const input = { base, key: "fixture", models: "fixture", label: "Fixture" };
  const frame = page.frameLocator("iframe");
  const button = (name) => frame.getByRole("button", { name, exact: true });
  await api("xim3k/providers/api", input);
  const rejected = await page.evaluate(async () => {
    const body = new FormData();
    body.append("endpoint", "Fixture");
    body.append(
      "file",
      new File(["sample"], "sample.png", { type: "image/png" }),
    );
    const response = await window.xim3kLibreChatRequest(
      new Request(location.origin + "/api/files/images", {
        method: "POST",
        body,
      }),
    );
    return [response.status, (await response.json()).message];
  });
  assert.equal(rejected[0], 400);
  assert.match(rejected[1], /text only/);
  const composer = frame.locator("textarea:visible").first();
  await composer.waitFor();
  const back = () => button("Back to hub").click();
  const until = async (test, limit = 200) => {
    for (let i = 0; i < limit; i++) {
      if (await test()) return;
      await wait(100);
    }
    throw Error("Timed out: " + test);
  };
  const doc = page.frames().find((f) => f.url().includes("librechat"));
  page.on("pageerror", (e) => console.error(e.message));
  const send = (text) =>
    api("agents/chat/Fixture", {
      conversationId: "new",
      text,
      model: "fixture",
    });
  const a = await send("Background one");
  const b = await send("Background two");
  await until(() => waiting.length === 2);
  await back();
  assert.equal(
    await page.locator(".lc-new-chat-btn,.lc-sidebar-toggle").count(),
    0,
  );
  const indicator = page.locator(".chat-activity > button");
  await indicator.waitFor();
  console.log("Active", await page.locator(".chat-activity").innerText());
  assert.equal(await indicator.innerText(), "2");
  await indicator.click();
  assert.equal(await page.locator(".chat-activity div button").count(), 0);
  await indicator.click();
  await page
    .locator(".chat-activity div button")
    .filter({ hasText: "Background one" })
    .click();
  await until(
    () => new URL(doc.url()).pathname === "/librechat/c/" + a.conversationId,
  );
  console.log("PASS reopened selected chat");
  await back();
  for (const resolve of waiting) resolve();
  for (const { streamId } of [a, b]) {
    const s = await api("agents/chat/stream/" + streamId);
    assert(s.includes("pong") && s.includes('"terminalStatus":"complete"'));
  }
  console.log("PASS concurrent completion in Hub");
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await frame.getByText("browser", { exact: true }).first().waitFor();
  await button("Run").nth(1).waitFor();
  assert.equal(
    await frame
      .locator('a[href="' + base.split("/gateway")[0] + '/web"]')
      .count(),
    2,
  );
  assert.equal(await button("Run").count(), 2);
  if (process.argv.includes("--browser")) {
    await frame.getByText("browser", { exact: true }).first().click();
    await until(() => hits > 0);
    console.log("PASS default browser");
  }
  if (process.argv.includes("--shell")) {
    const run = button("Run");

    for (const [i, approve] of [
      [0, false],
      [0, true],
      [1, true],
    ]) {
      await run.nth(i).click();

      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `
        Add-Type -AssemblyName UIAutomationClient
        Add-Type -AssemblyName UIAutomationTypes
        $root=[Windows.Automation.AutomationElement]::RootElement
        $scope=[Windows.Automation.TreeScope]
        $c=New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ProcessIdProperty,[int]${child.pid})
        $ErrorActionPreference="Stop"
        for ($attempt=0; $attempt -lt 40; $attempt++) {
          $dialog=foreach ($w in $root.FindAll($scope::Children,$c)) {
            if ($w.Current.Name -eq 'Confirm local command') { $w }
            else { $w.FindAll($scope::Children,$c) | Where-Object { $_.Current.Name -eq 'Confirm local command' } }
          }
          if ($dialog) { break }
          Start-Sleep -Milliseconds 100
        }
        if (!$dialog) { throw 'No confirmation' }
        $items=$dialog.FindAll($scope::Descendants,[Windows.Automation.Condition]::TrueCondition)
        $text=($items | Where-Object { $_.Current.AutomationId -eq "ContentText" }).Current.Name.Replace([string][char]13,"")
        $expected=($env:EXPECTED_COMMAND).Replace([string][char]13,"")
        if (!$text.EndsWith($expected)) {throw 'Unexpected preview'}
        $choice=$items | Where-Object { $_.Current.AutomationId -eq 'CommandButton_${approve ? 6 : 7}' } | Select-Object -First 1
        if (!$choice -or !$dialog.Current.NativeWindowHandle) { throw 'Missing dialog control' }
        Add-Type -Namespace Test -Name Dialog -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wparam, IntPtr lparam);'
        # TDM_CLICK_BUTTON on the validated fixture task dialog only.
        if (![Test.Dialog]::PostMessage($dialog.Current.NativeWindowHandle,1126,[IntPtr]${approve ? 6 : 7},[IntPtr]::Zero)) { throw 'Cannot choose dialog action' }
      `,
        ],
        {
          windowsHide: true,
          timeout: 12000,
          env: {
            ...process.env,
            EXPECTED_COMMAND:
              "Directory: " +
              join(root, "hub", "agent", "chats") +
              "\n\n" +
              (i
                ? "echo ready\nping -n 25 127.0.0.1 >nul"
                : "Write-Output 'first'\nWrite-Output 'second'"),
          },
        },
      );
      const terminal = frame.getByRole("region", { name: "Command output" });
      if (i) {
        await until(async () => (await terminal.innerText()).includes("ready"));
        await terminal.getByText("Cancel").click();
      }
      await until(async () =>
        (await terminal.innerText()).includes(
          !approve
            ? "Cancelled before execution"
            : i
              ? "Cancelled"
              : "Exit status: 0",
        ),
      );
      if (approve && !i)
        assert.match(await terminal.innerText(), /first\s+second/);
      console.log(await terminal.innerText());
      await terminal.getByText("Close").click();
    }
  }
} finally {
  await browser?.close();
  child.kill();
  server.close();
  server.closeAllConnections();
}
