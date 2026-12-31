// Usage: node scripts/agent-drafts-smoke.mjs <packaged exe> [screenshot directory]
import { spawn } from "node:child_process";
import { readFile, mkdir, mkdtemp } from "node:fs/promises";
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
const testText = "   Zażółć 👋\r\n\n".repeat(900);
let ids;
for (const phase of ["upload", "restore"]) {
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
    await page.waitForFunction(
      () => window.xim3kDrafts && window.xim3kLibreChatRequest,
    );
    await page
      .frameLocator("iframe")
      .locator("textarea:visible")
      .first()
      .waitFor();
    const result = await page.evaluate(
      async ({ phase, ids, testText }) => {
        const req = (url, init) =>
          window.xim3kLibreChatRequest(
            new Request(location.origin + url, init),
          );
        if (phase === "upload") {
          ids = [];
          const canvas = document.createElement("canvas");
          canvas.width = 96;
          canvas.height = 96;
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#086d65";
          ctx.fillRect(0, 0, 96, 96);
          ctx.fillStyle = "#eaf9ef";
          ctx.font = "bold 23px sans-serif";
          ctx.fillText("PNG", 21, 56);
          const png = await new Promise((r) => canvas.toBlob(r, "image/png"));
          for (const [name, type, data, provenance] of [
            ["clip.png", "image/png", png, "clipboard"],
            ["clip.png", "image/png", png, "clipboard"],
            ["paste.txt", "text/plain", testText, "paste"],
          ]) {
            const body = new FormData();
            body.set("file", new File([data], name, { type }));
            body.set("provenance", provenance);
            const reply = await req("/api/files", { method: "POST", body });
            if (!reply.ok) throw Error("Upload " + reply.status);
            ids.push((await reply.json()).file_id);
          }
          window.xim3kDrafts.update(
            "filesDraft_new",
            JSON.stringify({ fileIds: ids, pastedTextIds: [ids[2]] }),
          );
          await window.xim3kDrafts.flush();
        }
        const list = await (await req("/api/files")).json();
        const files = await Promise.all(
          ids.map(async (id) => {
            const response = await req("/api/files/download/local-user/" + id);
            if (!response.ok) throw Error("Retrieval " + response.status);
            if (id === ids[2]) return (await response.text()) === testText;
            return (await response.arrayBuffer()).byteLength > 60;
          }),
        );
        return {
          ids,
          count: list.length,
          files,
          plaintext: Object.entries(localStorage).some(
            ([k, v]) => v.includes(testText) || v.includes("iVBORw0KGgo"),
          ),
        };
      },
      { phase, ids, testText },
    );
    ids = result.ids;
    assert.equal(new Set(ids).size, 3);
    assert.equal(result.count, 3);
    assert.deepEqual(result.files, [true, true, true]);
    assert.equal(result.plaintext, false);
    console.log(phase, "PASS", result.count);
    const disk = await readFile(join(root, "hub", "agent", "drafts.bin"));
    assert(disk.subarray(0, 20).toString().startsWith("xim3k-dpapi-v1"));
    assert(!disk.includes(Buffer.from(testText)));
    if (phase === "restore") {
      const frame = page
        .frames()
        .find((item) => item.url().includes("/librechat/"));
      await frame.waitForFunction(
        () =>
          [...document.images].filter((el) => el.naturalWidth === 96).length ===
          2,
        null,
        { timeout: 6000 },
      );
      await wait(1200);
      if (process.argv[3])
        await page.screenshot({ path: join(process.argv[3], "restored.png") });
      await frame
        .getByText("Move back into message", { exact: true })
        .first()
        .click();
      await frame.waitForFunction(
        () => document.querySelector("textarea")?.value.includes("Zażółć"),
        null,
        { timeout: 5000 },
      );
      assert.equal(
        await frame.locator("textarea:visible").first().inputValue(),
        testText.replaceAll("\r\n", "\n"),
      );
      console.log(
        "PASS restored both previews and moved the entire paste into the editor",
      );
    }
  } finally {
    await browser?.close();
    child.kill();
    await wait(350);
  }
}
