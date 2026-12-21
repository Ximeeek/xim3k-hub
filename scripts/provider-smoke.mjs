import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";

const root = await mkdtemp(resolve(".test-data/provider-smoke-"));
const requests = [];
const server = createServer(async (req, res) => {
  assert.equal(req.headers.authorization, "Bearer fixture");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "GET") {
    const variant = req.url.split("/")[1];
    if (variant === "auth" || variant === "unsupported") {
      res.writeHead(variant === "auth" ? 401 : 404);
      return res.end('{"error":{"message":"private fixture"}}');
    }
    if (variant === "empty") return res.end('{"data":[]}');
    if (variant === "malformed") return res.end('{"data":[{}]}');
    assert.equal(req.url, "/gateway/v1/models");
    return res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
  }
  assert.equal(req.url, "/gateway/v1/chat/completions");
  let body = "";
  for await (const chunk of req) body += chunk;
  requests.push(JSON.parse(body));
  if (requests.length === 3 || requests.length === 7) {
    res.writeHead(503, { "Retry-After": "121" });
    return res.end("{}");
  }
  if (requests.length === 1 || requests.length === 5) {
    res.writeHead(429, { "Retry-After": "1" });
    return res.end("{}");
  }
  res.end(JSON.stringify({ choices: [{ message: { content: "pong" } }] }));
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
  for (let i = 0; i < 100 && !page; i++) {
    page = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((item) => item.url().startsWith("http://tauri.localhost/"));
    if (!page) await wait(150);
  }
  assert(page);
  page.setDefaultTimeout(10000);
  await page.locator(".mcp-card").first().waitFor();
  assert(page.url().startsWith("http://tauri.localhost/"));
  await page.locator('[data-mcp-id="underc0de"] .card-title').click();
  await page.getByText("Configuration", { exact: true }).click();
  await page.locator(".advanced-toggle").click();
  await page.getByLabel("Environment variable name").fill("INVALID");
  const add = page.locator(".custom-env-new button");
  const toast = page.locator(".toast");
  for (const reducedMotion of ["no-preference", "reduce"]) {
    await page.emulateMedia({ reducedMotion });
    await add.scrollIntoViewIfNeeded();
    await wait(350);
    const box = await add.boundingBox();
    await add.click();
    await toast.waitFor();
    assert.equal(await toast.count(), 1);
    const motion = await toast.evaluate(
      (el) => getComputedStyle(el).animationName,
    );
    assert.equal(motion, reducedMotion === "reduce" ? "none" : "toast-arrive");
    const after = await add.boundingBox();
    for (const key of Object.keys(box))
      assert(
        Math.abs(after[key] - box[key]) < 0.5,
        JSON.stringify({ box, after }),
      );
    await toast.locator("button").click();
    await toast.waitFor({ state: "hidden" });
  }
  console.log("PASS toast motion, reduced motion, stable layout, dismissal");
  await page.reload();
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
  const input = { base, key: "fixture", models: "", label: "Fixture" };
  assert.deepEqual(await api("xim3k/providers/discover", input), ["fixture"]);
  for (const [variant, expected] of [
    ["auth", /access denied/],
    ["unsupported", /listing unavailable/],
    ["empty", /No models/],
    ["malformed", /Malformed/],
  ]) {
    await assert.rejects(
      api("xim3k/providers/discover", {
        ...input,
        base: base.replace("gateway", variant),
      }),
      expected,
    );
  }
  const frame = page.frameLocator("iframe");
  const button = (name) => frame.getByRole("button", { name, exact: true });
  await button("Add provider").click();
  await button("Custom endpoint").click();
  await frame.getByLabel("Account name").fill("Fixture");
  await frame.getByLabel("Base URL").fill(base);
  await frame.getByLabel("API key", { exact: true }).fill("fixture");
  await button("Detect models").click();
  await frame
    .locator('textarea[aria-label="Model IDs"]')
    .filter({ visible: true })
    .waitFor();
  await button("Save account").click();
  await button("Edit models").waitFor();
  assert.deepEqual((await api("models")).Fixture, ["fixture"]);
  await button("Edit models").click();
  await frame.getByLabel("Model and deployment IDs").fill("deployment");
  await frame.locator(".xim-panel select").selectOption("effort");
  await button("Save models").click();
  await button("Save models").waitFor({ state: "hidden" });
  await button("Edit models").waitFor();
  assert.deepEqual((await api("models")).Fixture, ["deployment"]);
  const start = await api("agents/chat/Fixture", {
    conversationId: "new",
    text: "ping",
    model: "deployment",
    reasoning_effort: "high",
  });
  const stream = await api("agents/chat/stream/" + start.streamId);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[1].reasoning_effort, "high");
  assert.equal(stream.match(/on_message_delta/g)?.length, 1);
  assert(stream.includes("pong"));
  const sameTurn = {
    conversationId: start.conversationId,
    text: "second",
    model: "deployment",
    reasoning_effort: "high",
  };
  const failed = await api("agents/chat/Fixture", sameTurn);
  const error = await api("agents/chat/stream/" + failed.streamId);
  assert(error.includes('"xim3kRetryable":true'));
  const retried = await api("agents/chat/Fixture", {
    ...sameTurn,
    isRegenerate: true,
  });
  const result = await api("agents/chat/stream/" + retried.streamId);
  assert.equal(result.match(/on_message_delta/g)?.length, 1);
  assert.deepEqual(requests[2], requests[3]);
  await button("Close Settings").click();
  await button("Select a model").click();
  await frame.getByText("Fixture", { exact: true }).click();
  await frame.getByText("deployment", { exact: true }).click();
  await frame.getByRole("button", { name: /Thinking:/ }).click();
  await frame.locator('button[aria-label="High"],button[title="High"]').click();
  await page.keyboard.press("Escape");
  assert.match(await button("Select a model").innerText(), /deployment/);
  const composer = frame.locator("textarea:visible").first();
  await composer.fill("fixture ping");
  await button("Send message").click();
  await frame.getByText("pong", { exact: true }).first().waitFor();
  assert.equal(requests.length, 6);
  assert.deepEqual(requests[4], requests[5]);
  assert.equal(requests[4].reasoning_effort, "high");
  await composer.fill("fixture second");
  await button("Send message").click();
  await button("Retry").click();
  await frame.getByText("pong", { exact: true }).nth(1).waitFor();
  assert.equal(requests.length, 8);
  assert.deepEqual(requests[6], requests[7]);
  await button("Add provider").click();
  const toggle = frame.getByRole("switch", { name: "Enable Fixture" });
  await toggle.click();
  await frame
    .locator('[aria-label="Enable Fixture"][aria-checked="false"]')
    .waitFor();
  assert.equal((await api("models")).Fixture, undefined);
  console.log(
    "PASS packaged discovery, edit, payload, retry, single response, Off",
  );
} finally {
  await browser?.close();
  child.kill();
  server.close();
}
