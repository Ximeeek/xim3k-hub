import { describe, expect, it, vi } from "vitest";
import { usedInstallations } from "./ProviderAlerts";
import { AgentStore } from "./agentStore";
import type { AgentEnvelope, AgentState, ProviderUsage } from "./agentModel";

const stamp = { createdAt: 1, updatedAt: 1, providerSessionId: null, providerInstanceId: "c" };
const provider = { id: "c", kind: "claude" as const, label: "Main", profileDir: null, allowSubAgent: false, createdAt: 1 };
const tree = (ids: string[]): AgentState => ({ providers: [provider], projects: [{ id: "p", name: "p", path: "/p", createdAt: 1,
  sessions: ids.map((id) => ({ id, projectId: "p", title: id, status: "idle" as const, ...stamp })) }] });

function fixture(initial: string[] = []) {
  let current = tree(initial);
  const fail = { models: false, subAgent: false };
  const handlers: ((e: AgentEnvelope) => void)[] = [];
  const usageHandlers: ((u: ProviderUsage) => void)[] = [];
  const usage = vi.fn(async (_id: string | null): Promise<ProviderUsage[]> => []);
  const call = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    if (command === "agent_state") return structuredClone(current);
    if (command === "agent_create_session") current = tree([...current.projects[0].sessions.map((s) => s.id), "new"]);
    if (command === "agent_get_session") return { session: { ...current.projects[0].sessions[0], status: "running" }, messages: [{ id: "m", role: "assistant", text: "Hi", createdAt: 1 }] };
    if (command === "agent_send" && args?.prompt === "fail") throw "offline";
    if (command === "agent_set_provider_sub_agent" && fail.subAgent) throw new Error("denied");
    if (command === "agent_models" && fail.models) throw new Error("no sidecar");
    if (command === "agent_models") return { models: [{ id: "opus", name: "Opus", description: "", supportsEffort: true, effortLevels: ["high"] }], error: null };
    if (command === "agent_git_status") return { isRepo: true, branch: "main", files: [{ path: "a.ts", status: "M", staged: false }], error: null };
    return undefined;
  });
  const store = new AgentStore({ call: call as never, listen: async (h) => { handlers.push(h); return () => {}; }, usage,
    listenUsage: async (h) => { usageHandlers.push(h); return () => {}; } });
  return { store, call, fail, usage, emit: (e: AgentEnvelope) => handlers[0](e), emitUsage: (u: ProviderUsage) => usageHandlers[0](u) };
}

describe("agent store", () => {
  it("keeps typed authentication failures quiet on background refresh", async () => {
    const f=fixture();
    f.call.mockResolvedValueOnce({authenticationRequired:true,models:[],error:"Authentication required"} as never);
    await Promise.all(Array.from({length:12},()=>f.store.loadModels("grok")));
    await f.store.loadModels("grok",false,true);
    await f.store.loadModels("grok");
    expect(f.call).toHaveBeenCalledTimes(1);
    expect(f.store.getSnapshot().models.grok.authenticationRequired).toBe(true);
    await f.store.loadModels("grok",true);
    expect(f.call).toHaveBeenCalledTimes(2);
  });
  it("shares install work across views without signing in automatically",async()=>{
    const f=fixture();
    f.call.mockResolvedValueOnce({installed:"1.0.122",outdated:false} as never);
    const install=f.store.updateProvider("grok",true);
    expect(f.store.updateProvider("grok",true)).toBe(install);
    await install;
    expect(f.call).toHaveBeenCalledWith("agent_install_provider",{kind:"grok"});
    expect(f.call.mock.calls.filter(([name])=>name==="agent_sign_in")).toHaveLength(0);
  });
  it("checks only used installed drivers and shares in-flight work across account views",async()=>{
    const f=fixture(["a","b"]);
    await f.store.load();
    const snap=f.store.getSnapshot();
    const state=structuredClone(snap.state);
    state.providers.push({...provider,id:"second"},{...provider,kind:"api",id:"api"});
    state.projects[0].sessions[1].providerInstanceId="second";
    const providerKinds=["claude","api","codex"].map(kind=>({kind,label:kind,installed:true}));
    expect(usedInstallations({...snap,state,providerKinds}).map(k=>k.kind)).toEqual(["claude"]);
    const status={installed:"1.2.3",available:"1.2.4",outdated:true,canUpdate:true,instructions:true};
    f.call.mockResolvedValueOnce(status as never);
    const check=f.store.checkProviderUpdate("claude");
    expect(f.store.checkProviderUpdate("claude")).toBe(check);
    await check;
    f.call.mockRejectedValueOnce(Error("offline"));
    const job=f.store.updateProvider("claude");
    expect(f.store.getSnapshot().updates?.claude.running).toBe(true);
    expect(f.store.updateProvider("claude")).toBe(job);
    await expect(job).rejects.toThrow("offline");
    expect(f.store.getSnapshot().updates?.claude).toMatchObject({running:false,failure:"offline",status});
  });
  it("hydrates readings and isolates live events by conversation, identity and time", async () => {
    const f = fixture(["a","b"]);
    const state = tree(["a","b"]);
    const reading = {version:1 as const, account:"c", model:null, effectiveModel:"real", thread:null,
      generation:1, at:10, used:999, capacity:1000, source:"ACP"};
    state.projects[0].sessions[0].context = reading;
    f.call.mockResolvedValueOnce(state);
    await f.store.load();
    const sessions = () => f.store.getSnapshot().state.projects[0].sessions;
    expect(sessions()[0].context).toEqual(reading);
    for (const patch of [{account:"other"}, {thread:"old"}, {model:"different"}, {at:9}]) {
      f.store.handleEvent({sessionId:"a",event:{kind:"context",reading:{...reading, used:0,...patch}}});
    }
    expect(sessions()[0].context?.used).toBe(999);
    f.store.handleEvent({sessionId:"b",event:{kind:"context",reading:{...reading,used:0}}});
    expect(sessions().map(s=>s.context?.used)).toEqual([999,0]);
    f.store.handleEvent({sessionId:"a",event:{kind:"session",providerSessionId:"replacement"}});
    expect(sessions()[0].context).toBeNull();
  });
  it("finds the new session in the tree instead of relying on a return value", async () => {
    const f = fixture(["old"]); await f.store.load();
    expect(await f.store.createSession("p", "c", "t")).toBe("new");
  });
  it("updates status dots from events for sessions that were never opened", async () => {
    const f = fixture(["a"]); f.store.start(); await f.store.load();
    f.emit({ sessionId: "a", event: { kind: "status", status: "running" } });
    expect(f.store.getSnapshot().state.projects[0].sessions[0].status).toBe("running");
    expect(f.store.getSnapshot().transcripts.a).toBeUndefined();
  });
  it("streams into an opened transcript and turns a failed send into an inline error", async () => {
    const f = fixture(["a"]); await f.store.load(); await f.store.open("a");
    f.store.handleEvent({ sessionId: "a", event: { kind: "text", messageId: "m", delta: "!" } });
    expect(f.store.getSnapshot().transcripts.a.messages[0].text).toBe("Hi!");
    await f.store.send("a", "fail");
    const { transcripts, state } = f.store.getSnapshot();
    expect(transcripts.a.messages.at(-1)).toMatchObject({ error: true, text: "offline" });
    expect(state.projects[0].sessions[0].status).toBe("error");
  });
  it("reports a rejected command in the snapshot without throwing", async () => {
    const f = fixture(); f.call.mockRejectedValueOnce(new Error("unknown command"));
    await expect(f.store.load()).resolves.toBeUndefined();
    expect(f.store.getSnapshot()).toMatchObject({ error: "unknown command", loading: false });
  });
  it("sends model, effort, mode and attachments, records their names and updates the session", async () => {
    const f = fixture(["a"]); await f.store.load();
    await f.store.send("a", "hi", { model: "opus", effort: "high", mode: "plan", attachments: [{ name: "s.png", mime: "image/png", dataBase64: "AA==" }] });
    expect(f.call).toHaveBeenCalledWith("agent_send", expect.objectContaining({ sessionId: "a", model: "opus", effort: "high", mode: "plan", attachments: [expect.objectContaining({ name: "s.png" })] }));
    const { transcripts, state } = f.store.getSnapshot();
    expect(transcripts.a.messages[0].attachments).toEqual([{ name: "s.png", kind: "image", mime: "image/png", bytes: 1 }]);
    expect(state.projects[0].sessions[0]).toMatchObject({ model: "opus", effort: "high", mode: "plan", status: "running" });
    f.store.handleEvent({ sessionId: "a", event: { kind: "session", providerSessionId: "x", model: "sonnet" } });
    expect(f.store.getSnapshot().state.projects[0].sessions[0]).toMatchObject({model:"opus", effectiveModel:"sonnet"});
  });
  it("keeps a failed model load as inline state and retries it on the next request", async () => {
    const f = fixture(); f.fail.models = true;
    await f.store.loadModels("c");
    expect(f.store.getSnapshot().models.c).toMatchObject({ models: [], error: "no sidecar", loading: false });
    f.fail.models = false;
    await f.store.loadModels("c");
    expect(f.store.getSnapshot().models.c.models.map((m) => m.id)).toEqual(["opus"]);
    await f.store.loadModels("c");
    expect(f.call.mock.calls.filter(([c]) => c === "agent_models")).toHaveLength(2);
  });
  it("refreshes git status after a finished turn only for projects already tracked", async () => {
    const f = fixture(["a"]); await f.store.load();
    f.store.handleEvent({ sessionId: "a", event: { kind: "done", durationMs: 1, costUsd: null } });
    expect(f.call).not.toHaveBeenCalledWith("agent_git_status", expect.anything());
    await f.store.loadGit("p");
    expect(f.store.getSnapshot().git.p.status).toMatchObject({ isRepo: true, branch: "main" });
    f.call.mockClear();
    f.store.handleEvent({ sessionId: "a", event: { kind: "done", durationMs: 1, costUsd: null } });
    expect(f.call).toHaveBeenCalledWith("agent_git_status", { projectId: "p" });
  });
  it("flips allowSubAgent at once and rolls it back when the command is rejected", async () => {
    const f = fixture(); await f.store.load();
    const allowed = () => f.store.getSnapshot().state.providers[0].allowSubAgent;
    const pending = f.store.setProviderSubAgent("c", true);
    expect(allowed()).toBe(true);
    await pending;
    expect(f.call).toHaveBeenCalledWith("agent_set_provider_sub_agent", { id: "c", allow: true });
    f.fail.subAgent = true;
    expect(await f.store.setProviderSubAgent("c", false)).toBe(false);
    expect(allowed()).toBe(true);
    expect(f.store.getSnapshot().error).toBe("denied");
  });
  it("sends the kind when adding an account and re-reads the tree once after a burst of agent-state events", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(); await f.store.load();
      await f.store.addProvider("gemini", "Work");
      expect(f.call).toHaveBeenCalledWith("agent_add_provider", { kind: "gemini", label: "Work" });
      f.call.mockClear();
      f.store.refreshSoon(); f.store.refreshSoon();
      await vi.advanceTimersByTimeAsync(300);
      expect(f.call.mock.calls.filter(([c]) => c === "agent_state")).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
  it("stores usage by provider from a refresh and from agent-usage events, ignoring a stale reply", async () => {
    const f = fixture();
    const totals = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, runs: 1 };
    const at = (checkedAt: string, usedPercent: number): ProviderUsage => ({ providerId: "c", checkedAt, windows: [{ id: "5h", kind: "session", label: "Session", usedPercent }], totals });
    f.usage.mockResolvedValueOnce([at("2026-01-01T10:00:00Z", 10)]);
    await f.store.refreshUsage("c");
    expect(f.usage).toHaveBeenCalledWith("c");
    expect(f.store.getSnapshot().usage.c.windows[0].usedPercent).toBe(10);
    f.store.start(); await f.store.load();
    f.emitUsage(at("2026-01-01T11:00:00Z", 40));
    expect(f.store.getSnapshot().usage.c.windows[0].usedPercent).toBe(40);
    f.usage.mockResolvedValueOnce([at("2026-01-01T10:30:00Z", 20)]);
    await f.store.refreshUsage();
    expect(f.usage).toHaveBeenLastCalledWith(null);
    expect(f.store.getSnapshot().usage.c.windows[0].usedPercent).toBe(40);
  });
  it("reports a failed usage refresh in the snapshot", async () => {
    const f = fixture(); f.usage.mockRejectedValueOnce(new Error("no limits"));
    await f.store.refreshUsage("c");
    expect(f.store.getSnapshot().error).toBe("no limits");
  });
});
