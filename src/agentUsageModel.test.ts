import { describe, expect, it } from "vitest";
import type { ProviderUsage } from "./agentModel";
import { clampPercent, dailyUsage, quotaDeduction, usageDays, formatCost, formatDuration, formatRefill, formatResetsIn, formatTokens, formatUpdated, groupWindows, nearLimit, paceOf, peakWindow, tokenSegments, totalTokens, usageLevel, windowSpan } from "./agentUsageModel";

const NOW = Date.parse("2026-01-01T10:00:00Z");
const usage = (...percents: number[]): ProviderUsage => ({ providerId: "c", checkedAt: "2026-01-01T10:00:00Z", windows: percents.map((usedPercent, i) => ({ id: String(i), kind: "other", label: `w${i}`, usedPercent })),
  totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, runs: 0 } });

describe("agent usage model", () => {
  it("clamps and rounds a percentage, treating garbage as zero", () => {
    expect([clampPercent(-4), clampPercent(42.6), clampPercent(180), clampPercent(NaN)]).toEqual([0, 43, 100, 0]);
  });
  it("shifts the level at 80 and 95 percent", () => {
    expect([usageLevel(79), usageLevel(80), usageLevel(94), usageLevel(95)]).toEqual(["ok", "warn", "warn", "critical"]);
  });
  it("formats durations and reset copy like T3", () => {
    expect(formatDuration(3 * 3600_000 + 12 * 60_000)).toBe("3h 12m");
    expect(formatDuration(50 * 3600_000)).toBe("2d 2h");
    expect(formatDuration(9 * 60_000 + 59_000)).toBe("9m");
    expect(formatResetsIn("2026-01-01T13:12:30Z", NOW)).toBe("Resets in 3h 12m");
    expect(formatResetsIn("2026-01-01T10:00:20Z", NOW)).toBe("Resets momentarily");
    expect(formatResetsIn("2025-12-31T00:00:00Z", NOW)).toBe("Resets now");
    expect(formatResetsIn(undefined, NOW)).toBeNull();
    expect(formatResetsIn("soon", NOW)).toBeNull();
  });
  it("describes how fresh a reading is", () => {
    expect(formatUpdated("2026-01-01T09:59:30Z", NOW)).toBe("Updated just now");
    expect(formatUpdated("2026-01-01T09:55:00Z", NOW)).toBe("Updated 5m ago");
    expect(formatUpdated("nope", NOW)).toBeNull();
  });
  it("humanises tokens and cost", () => {
    expect([formatTokens(842), formatTokens(12_400), formatTokens(3_100_000)]).toEqual(["842", "12.4K", "3.1M"]);
    expect([formatCost(null), formatCost(0), formatCost(0.004), formatCost(12.345)]).toEqual(["-", "$0.00", "<$0.01", "$12.35"]);
  });
  it("finds the busiest window and flags a nearly used one", () => {
    expect(peakWindow(usage(10, 85, 40))?.label).toBe("w1");
    expect(peakWindow(usage())).toBeNull();
    expect([nearLimit(usage(79)), nearLimit(usage(10, 80)), nearLimit(usage()), nearLimit(undefined)]).toEqual([false, true, false, false]);
  });
  it("derives the chip, window length and pace", () => {
    expect(formatRefill("2026-01-01T12:43:10Z", NOW)).toBe("↻ 2h 43m");
    expect(formatRefill(undefined, NOW)).toBeNull();
    expect([windowSpan({ kind: "session", label: "x" }), windowSpan({ kind: "weekly", label: "x" }), windowSpan({ kind: "other", label: "Gemini · 5-hour" }), windowSpan({ kind: "other", label: "Pro" })])
      .toEqual([5 * 3600_000, 7 * 86400_000, 5 * 3600_000, null]);
    const w = (usedPercent: number) => ({ id: "s", kind: "session" as const, label: "Session", usedPercent, resetsAt: "2026-01-01T12:30:00Z" });
    // 2.5h of 5h left: half elapsed
    expect([paceOf(w(80), NOW), paceOf(w(50), NOW), paceOf(w(10), NOW), paceOf({ ...w(50), resetsAt: undefined }, NOW)]).toEqual(["ahead", "on", "under", null]);
  });
  it("groups windows by the label prefix before a dot separator", () => {
    const w = (label: string) => ({ id: label, kind: "other" as const, label, usedPercent: 0 });
    expect(groupWindows([w("Gemini · 5-hour"), w("Other"), w("Gemini · Weekly")]).map((g) => [g.name, g.items.length])).toEqual([["Gemini", 2], ["", 1]]);
  });
  it("lists token kinds in order and sums them, treating a missing reading as zero", () => {
    const totals = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 4, costUsd: null, runs: 1 };
    expect(tokenSegments(totals)).toEqual([["Input", 1], ["Output", 2], ["Cache read", 30], ["Cache write", 4]]);
    expect([totalTokens(totals), totalTokens(undefined)]).toEqual([37, 0]);
  });
});

it("plots 30,000 processed tokens on their UTC day and preserves unknown legacy dates", () => {
  const days = usageDays(Date.parse("2026-12-20T00:02:00Z"));
  const totals = { runs: 1, inputTokens: 20000, outputTokens: 5000, cacheReadTokens: 3000,
    cacheWriteTokens: 2000, costUsd: null };
  const entry = { providerId: "work", checkedAt: "", windows: [], totals };
  const history = [{ sessionId: "chat", model: "model", totals, days: { "2026-12-19": totals } }];
  expect(dailyUsage({ ...entry, history }, days)).toEqual({
    incomplete: false, values: [0, 0, 0, 0, 0, 30000, 0],
  });
  expect(dailyUsage(entry, days)).toEqual({
    incomplete: true, values: [null, null, null, null, null, null, null],
  });
});

it("reports deductions only within a known unchanged quota window", () => {
  const checkedAt = "2026-12-20T00:02:00Z";
  const before = { id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 32, resetsAt: "2026-12-21T00:00:00Z" } as const;
  expect(quotaDeduction(before, { ...before, usedPercent: 35 }, checkedAt)).toBe(3);
  expect(quotaDeduction(before, before, checkedAt)).toBe(0);
  expect(quotaDeduction(before, { ...before, usedPercent: 35, resetsAt: "2026-12-28T00:00:00Z" }, checkedAt)).toBe(0);
});
