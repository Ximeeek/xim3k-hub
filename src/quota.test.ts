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
  expect(check("a","two",now+90000).reason).toBe("");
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

test("weekly exhaustion, explicit included usage and failed reads are distinct",()=>{
  const now=Date.now();
  const usage={providerId:"codex",checkedAt:new Date(now).toISOString(),windows:[
    {label:"5h",scope:{type:"account"},durationMinutes:300,usedPercent:6},
    {label:"Weekly",scope:{type:"account"},durationMinutes:10080,usedPercent:100}
  ]} as ProviderUsage;
  const check=()=>quotaState("codex",usage,null,now);
  expect(check().reason).toContain("Weekly");
  expect(check().five?.usedPercent).toBe(6);
  usage.ordinary=true;
  expect(check().status).toBe("available");
  usage.windows[1].usedPercent=40;
  usage.ordinary=false;
  expect(check().status).toBe("exhausted");
  usage.error="Disconnected";
  expect(check().status).toBe("stale");
  expect(check().reason).toBe("");
  expect(quotaState("api",usage,null,now).status).toBe("unknown");
});
