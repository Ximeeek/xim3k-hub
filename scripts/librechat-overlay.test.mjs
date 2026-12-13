import { meterMoney, meterQuality, summarizeMeter } from "../src/agentMeterModel";
import { checkpointFileCount, patchTone } from './librechat-overlay/checkpointDisplay';
import { describe, expect, it } from "vitest";
import { projectMenuScope } from "./librechat-overlay/projectMenuScope";
import { overlayHash, replaceOnce } from "./librechat-overlay.mjs";

describe("LibreChat overlay build helpers", () => {
  it("patches a single exact anchor and preserves literal replacement content", () => {
    expect(replaceOnce("begin anchor end", "anchor", "$&", "file.ts")).toBe("begin $& end");
  });

  it("rejects missing and ambiguous anchors with the file name", () => {
    for (const original of ["missing", "anchor, anchor"]) {
      expect(() => replaceOnce(original, "anchor", "replacement", "file.ts")).toThrow(/file\.ts.*anchor/);
    }
  });

  it("fingerprints the patch, overlay and shared modules deterministically", async () => {
    const first = await overlayHash();
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(await overlayHash()).toBe(first);
  });
});


describe("LibreChat project menu scope", () => {
  const conversation = { conversationId: "chat", chatProjectId: "project" };

  it("uses the current conversation and ignores a stale or unscoped chat", () => {
    expect(projectMenuScope("chat", null, conversation)).toBeTruthy();
    expect(projectMenuScope("other", "project", conversation)).toBeNull();
    expect(projectMenuScope("chat", null, { conversationId: "chat" })).toBeNull();
  });

  it("requires the draft and route to agree on the new chat's project", () => {
    const draft = { ...conversation, conversationId: "new" };
    expect(projectMenuScope(undefined, "project", draft)).toBeTruthy();
    expect(projectMenuScope(undefined, "other", draft)).toBeNull();
    expect(projectMenuScope(undefined, null, draft)).toBeNull();
  });
});

describe("checkpoint display", () => {
  it("counts rename records once and ignores trailing blank lines", () => {
    expect(checkpointFileCount("M\tfile.ts\r\nR100\ta.ts\tb.ts\r\n")).toBe(2);
    expect(checkpointFileCount("\n")).toBe(0);
  });

  it("colors patch edits while keeping file headers neutral", () => {
    expect(["+line", "-line", "+++ b/file", "--- a/file", "@@ -1 +1 @@"].map(patchTone))
      .toEqual(["add", "remove", undefined, undefined, undefined]);
  });
});

describe("usage meter display", () => {
  it("sums distinct rows, preserves the known subtotal and labels incomplete prices", () => {
    const tokens = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, runs: 1 };
    const total = summarizeMeter([
      { totals: { ...tokens, costUsd: 0.08 } },
      { totals: { ...tokens, costUsd: null, estimatedTokens: true, unpriced: true } },
    ]);
    expect(total).toMatchObject({ inputTokens: 20, cacheReadTokens: 6, runs: 2, costUsd: 0.08 });
    expect(meterMoney(total, { mid: 4, effectiveDate: "2026-12-11" })).toContain("0,32");
    expect(meterMoney(total, null)).toBe("$0.08");
    expect(meterQuality(total)).toContain("Some prices unknown");
    expect(meterQuality(total)).toContain("Estimated tokens");
  });
});
