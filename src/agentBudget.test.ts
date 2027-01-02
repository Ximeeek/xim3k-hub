import { describe, expect, it } from "vitest";
import {
  count,
  forecast,
  hasBudgetWindow,
  receipt,
  off,
  type Reading,
  type Task,
} from "./agentBudget";

describe("task telemetry", () => {
  const now = 200000;
  it("only accepts one fresh account window at the time of saving", () => {
    const weekly = {
      id: "weekly",
      kind: "weekly",
      scope: { type: "account" },
      durationMinutes: 10080,
      usedPercent: 25,
      resetsAt: new Date(now + 120000).toISOString(),
      label: "Weekly",
    } as const;
    const usage = { checkedAt: new Date(now).toISOString(), windows: [weekly] };
    expect(hasBudgetWindow(usage, 10080, now)).toBe(true);
    expect(hasBudgetWindow(usage, 300, now)).toBe(false);
    expect(hasBudgetWindow(usage, 10080, now - 1)).toBe(false);
    expect(hasBudgetWindow(usage, 10080, now + 60000)).toBe(false);
    expect(hasBudgetWindow({ ...usage, error: "offline" }, 10080, now)).toBe(
      false,
    );
    expect(
      hasBudgetWindow({ ...usage, windows: [weekly, weekly] }, 10080, now),
    ).toBe(false);
    expect(
      hasBudgetWindow(
        {
          ...usage,
          windows: [{ ...weekly, resetsAt: usage.checkedAt }],
        },
        10080,
        now,
      ),
    ).toBe(false);
    expect(
      hasBudgetWindow(
        {
          ...usage,
          windows: [{ ...weekly, scope: { type: "model" } }],
        },
        10080,
        now,
      ),
    ).toBe(false);
  });

  const window: Reading = {
    baseline: 25,
    used: 28,
    threshold: 30,
    minutes: 10080,
    reset: new Date(9999999).toISOString(),
    invalid: false,
    checked: now,
    samples: [
      [10000, 25],
      [70000, 26],
      [130000, 27],
      [190000, 28],
    ],
  };
  it("requires a fresh monotonic series and respects reset", () => {
    expect(forecast(window, now)?.perHour).toBe(60);
    expect(
      forecast({ ...window, reset: new Date(now + 10000).toISOString() }, now)
        ?.empty,
    ).toBeNull();
    expect(forecast({ ...window, invalid: true }, now)).toBeUndefined();
    expect(forecast(window, now + 60000)).toBeUndefined();
    expect(forecast(window, now - 1)).toBeUndefined();
    expect(
      forecast({ ...window, samples: window.samples.slice(1) }, now),
    ).toBeUndefined();
    expect(
      forecast({ ...window, samples: [...window.samples, [now, 28]] }, now),
    ).toBeUndefined();
    expect(
      forecast({ ...window, samples: [...window.samples, [now, 26]] }, now),
    ).toBeUndefined();
  });
  const task: Task = {
    id: "private-id",
    session: "private-chat",
    project: "private-dir",
    account: "private-account",
    kind: "codex",
    model: "private-model",
    effort: null,
    parent: null,
    generation: 1,
    started: 0,
    ended: now,
    windows: [window],
    status: "Interrupted",
    tools: 0,
    retries: 0,
    budget: off,
    warning: false,
    loopWarning: false,
    stopped: true,
    estimate: null,
    usage: {
      inputTokens: 100,
      cacheReadTokens: 80,
      cacheWriteTokens: 10,
      outputTokens: 20,
      reasoningTokens: 12,
    },
  };
  it("counts reasoning only inside output and omits identifying data", () => {
    expect(count(task)).toBe(210);
    const preview = receipt(task).join(" ");
    expect(preview).not.toContain("private");
    expect(preview).toContain("+3.0 pp observed");
    expect(preview).toContain("estimate   N/A");
    expect(count({ ...task, usage: null })).toBeNull();
    expect(receipt({ ...task, usage: null }).join(" ")).toContain(
      "tokens   N/A",
    );
  });
});
