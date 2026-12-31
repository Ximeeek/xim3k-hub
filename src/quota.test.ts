import { expect, test } from "vitest";
import { quotaState } from "./agentUsageModel";
import type { ProviderUsage } from "./agentModel";

test("only current applicable raw measurements block a connection", () => {
  const now = Date.now();
  const usage = { providerId: "a", checkedAt: new Date(now).toISOString(),
    windows: [{ label: "Daily", scope: {type:"model", id:"one"}, usedPercent:100 }] } as ProviderUsage;
  const check = (id = "a", model = "one", time = now) => quotaState(id, usage, model, time);
  expect(check().reason).toContain("Reset time unavailable");
  expect(check("b").status).toBe("unknown");
  expect(check("a","two").reason).toBe("");
  expect(check("a","one",now+60000).status).toBe("stale");
  usage.windows[0].scope = {type:"account"};
  expect(check("a","two").status).toBe("exhausted");
  usage.error = "offline";
  expect(check().reason).toBe("");
  usage.windows[0].resetsAt = new Date(now + 8 * 86400000).toISOString();
  expect(check("a","two",now+90000).reason).toContain("Last known");
  expect(check("a","two",now+7*86400000).reason).toBe("");
  delete usage.error;
  usage.windows[0].resetsAt = usage.checkedAt;
  expect(check().status).toBe("reset pending");
  delete usage.windows[0].resetsAt;
  for (const raw of [99.6, 101, NaN, -1]) {
    usage.windows[0].usedPercent = raw;
    expect(check().reason).toBe("");
  }
});
