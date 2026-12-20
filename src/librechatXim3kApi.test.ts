import { describe, expect, it, vi } from "vitest";
import type { AgentState, ProjectSettings } from "./agentModel";
import { AgentStore } from "./agentStore";
import { createXim3kApi } from "./librechatXim3kApi";

const jobId = "31f67a99-d61a-48f1-8c43-61f3bf0dcf64";
const picked = "C:/Users/example/vault";
const baseSettings: ProjectSettings = {
  orchestrator: { prompt: "Project conventions", providerId: "account", model: null, effort: null },
  vaults: [],
};

async function fixture() {
  const state: AgentState = {
    providers: [{ id: "account", kind: "claude", label: "Work", profileDir: "profile", createdAt: 0, allowSubAgent: false }],
    projects: [{ id: "project", name: "Example", path: "C:/Users/example/project", createdAt: 0, sessions: [
      { id: "chat", projectId: "project", providerInstanceId: "account", title: "Test", providerSessionId: null,
        createdAt: 0, updatedAt: 0, status: "idle", orchestrator: true },
    ] }],
  };
  let settings = baseSettings;
  const attempt = { attemptId: "attempt", kind: "claude" };
  let pending = false;
  const call = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case "agent_state": return state;
      case "agent_provider_kinds": return [{ kind: "claude", label: "Claude", installed: false }];
      case "agent_provider_status": return { installed: false, error: null, version: null };
      case "agent_project_settings": return settings;
      case "agent_set_project_settings": settings = args?.settings as ProjectSettings; return settings;
      case "agent_default_orchestrator_rules": return "Built-in rules";
      case "agent_pick_folder": return picked;
      case "agent_register_skill_vault": return null;
      case "agent_suggest_skills": return { jobId };
      case "agent_skill_suggest_status":
        if (args?.jobId !== jobId) throw new Error("Skill-picking job not found.");
        return { jobId, status: "done", phase: "rules", done: 1, total: 1, selected: ["notes/example.md"] };
      case "agent_cancel_skill_suggest": return null;
      case "agent_scan_vault":
        if (args?.path === "file.md") throw new Error("Choose a real folder.");
        return { notes: [{ path: "notes/example.md", title: "Example", description: "" }], truncated: false };
      case "agent_models": return { models: [{ id: "default", name: "Default" }] };
      case "plugin:agent-checkpoints|list": return [{ messageId: "message", prompt: "Test", hasDiff: true }];
      case "plugin:agent-checkpoints|diff": return { files: "file.ts", patch: "+line" };
      case "agent_meter": return { chat: [], project: [], active: false, rate: null };
      case "agent_get_session": return { session: state.projects[0].sessions[0], messages: [] };
      case "agent_sign_in":
        pending = true;
        return { ...attempt, state: "pending" };
      case "agent_sign_in_status":
        return pending ? { ...attempt, state: "connected", providerId: "account" } : null;
      case "agent_sign_in_close":
        pending = false;
        return null;
      case "agent_api_models": return ["model-a", "model-b"];
      case "agent_rename_provider":
      case "agent_api_add": return null;
      case "agent_add_provider":
        if (args?.label === "Failed") throw new Error("Could not add account");
        return null;
      case "agent_remove_provider":
      case "agent_provider_login":
      case "agent_set_provider_sub_agent":
      case "plugin:agent-checkpoints|revert": return null;
      default: throw new Error("Unexpected transport command " + command);
    }
  });
  const usage = vi.fn(async () => []);
  const store = new AgentStore({ call: call as ConstructorParameters<typeof AgentStore>[0]["call"],
    usage, listen: async () => () => {}, listenUsage: async () => () => {} });
  await store.load();
  const forget = vi.fn();
  const actions = { sessionId: "chat", projectId: vi.fn(async () => "project"), openGraph: vi.fn(), back: vi.fn(), takeVaultDrop: vi.fn<() => string[]>() };
  const handler = createXim3kApi(store, forget);
  const request = async (route: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await handler(route, new Request("http://localhost/api/xim3k/" + route, {
      method, ...(body !== undefined && { body: JSON.stringify(body) }),
    }), actions);
    return { status: response.status, data: await response.json() };
  };
  return { request, call, usage, actions, forget };
}

describe("LibreChat Agent settings API", () => {
  it("passes model IDs to native storage without returning the key", async () => {
    const { request, call } = await fixture();
    const input = { base: "https://example.com/v1", key: "test-only", models: "", label: "Example" };
    expect((await request("providers/discover", input)).data).toEqual(["model-a", "model-b"]);
    const added = await request("providers/api", { ...input, models: "model-a, model-b" });
    expect(added.status).toBe(200);
    expect(JSON.stringify(added.data)).not.toContain(input.key);
    expect(call).toHaveBeenCalledWith("agent_api_add", {
      label: input.label, config: { base: input.base, key: input.key, models: ["model-a", "model-b"] },
    });
    const started = await request("providers/sign-in", { kind: "claude" });
    expect(started.data.signIn).toMatchObject({ attemptId: "attempt", state: "pending" });
    const signed = await request("providers/sign-in");
    expect(signed.data.signIn).toMatchObject({ state: "connected", providerId: "account" });
    expect((await request("providers/rename", { id: signed.data.signIn.providerId, label: "Home" })).status).toBe(200);
    await request("providers/sign-in/close", { attemptId: "attempt" });
    expect((await request("providers/sign-in")).data.signIn).toBeNull();
  });

  it("lists providers and handles each account action", async () => {
    const { request, call } = await fixture();
    const { data } = await request("providers");
    expect(data.kinds[0].installed).toBe(false);
    expect(data.providers[0].id).toBe("account");
    expect((await request("providers/add", { kind: "claude", label: " Personal " })).status).toBe(200);
    expect(call).toHaveBeenCalledWith("agent_add_provider", { kind: "claude", label: "Personal" });
    expect((await request("providers/sub-agent", { id: "account", allow: true })).data.providers[0].allowSubAgent).toBe(true);
    expect((await request("providers/login", { id: "account" })).status).toBe(200);
    expect(call).toHaveBeenCalledWith("agent_provider_login", { id: "account" });
    expect((await request("providers/remove", { id: "account" })).status).toBe(200);
    expect(call).toHaveBeenCalledWith("agent_remove_provider", { id: "account" });
  });

  it("retries quota for just the requested account", async () => {
    const { request, usage } = await fixture();
    expect((await request("providers/quota", { id: "account", force: true })).status).toBe(200);
    expect(usage).toHaveBeenCalledExactlyOnceWith("account", true);
    expect((await request("providers/quota", { id: "missing" })).status).toBe(404);
  });

  it("reads usage for the iframe's current chat only", async () => {
    const { request, call, actions } = await fixture();
    expect((await request("meter")).data).toMatchObject({ chat: [], active: false });
    expect(call).toHaveBeenCalledWith("agent_meter", { sessionId: "chat" });
    actions.sessionId = "other";
    expect((await request("meter")).status).toBe(404);
  });

  it("scopes vault access and changes to the open project", async () => {
    const { request, actions } = await fixture();
    expect((await request("project")).data).toMatchObject({
      id: "project", defaultProviderId: "account", rules: { text: "Built-in rules" }, settings: baseSettings,
    });
    expect((await request("models", { id: "account" })).data.models[0].id).toBe("default");
    const vault = { projectId: "project", path: picked };
    expect((await request("vault/scan", vault)).status).toBe(400);
    expect((await request("vault/pick", { projectId: "another" })).status).toBe(409);
    expect((await request("vault/pick", { projectId: "project" })).data).toBe(picked);
    expect((await request("vault/scan", vault)).data.notes[0].path).toBe("notes/example.md");
    const settings = { ...baseSettings, vaults: [{ path: picked, label: "Vault", selected: ["notes/"] }] };
    expect((await request("project", { projectId: "project", settings })).data).toEqual(settings);
    expect((await request("vault/scan", vault)).status).toBe(200);
    settings.vaults[0].selected = ["../example.md"];
    expect((await request("project", { projectId: "project", settings })).status).toBe(400);
    actions.projectId.mockResolvedValue("");
    expect((await request("project")).data).toBeNull();
  });

  it("scopes suggestion start, poll and cancel to the open project's vaults and jobs", async () => {
    const { request, call } = await fixture();
    const vault = { projectId: "project", path: picked };
    expect((await request("vault/suggest", vault)).status).toBe(400);
    await request("vault/pick", { projectId: "project" });
    expect((await request("vault/suggest", vault)).data).toEqual({ jobId });
    expect(call).toHaveBeenCalledWith("agent_register_skill_vault", { projectId: "project", vaultPath: picked });
    expect((await request("vault/suggest/poll", { ...vault, jobId })).data.selected).toEqual(["notes/example.md"]);
    expect((await request("vault/suggest/cancel", { projectId: "wrong", jobId })).status).toBe(409);
    expect((await request("vault/suggest/cancel", { ...vault, jobId: picked })).status).toBe(400);
    expect((await request("vault/suggest/cancel", { ...vault, jobId: "00000000-0000-0000-0000-000000000000" })).status).toBe(500);
    expect(call).not.toHaveBeenCalledWith("agent_cancel_skill_suggest", expect.anything());
    expect((await request("vault/suggest/cancel", { ...vault, jobId })).status).toBe(200);
    expect(call).toHaveBeenCalledWith("agent_cancel_skill_suggest", { jobId });
  });

  it("only grants vault access to validated folders from a parent drop", async () => {
    const { request, actions, call } = await fixture();
    const body = { projectId: "project", token: "native-token", path: "untrusted" };
    actions.takeVaultDrop.mockReturnValueOnce([picked, picked, "file.md"]);
    expect((await request("vault/drop", { ...body, projectId: "other" })).status).toBe(409);
    expect(actions.takeVaultDrop).not.toHaveBeenCalled();
    const { data } = await request("vault/drop", body);
    expect(actions.takeVaultDrop).toHaveBeenCalledWith("project", "native-token");
    expect(data).toMatchObject([{ path: picked, scan: { truncated: false } }, { path: "file.md", error: "Choose a real folder." }]);
    expect(call.mock.calls.filter(([command]) => command === "agent_scan_vault")).toHaveLength(2);
    expect((await request("vault/drop", body)).status).toBe(400);
    expect((await request("vault/scan", { projectId: "project", path: "file.md" })).status).toBe(400);
    expect((await request("vault/scan", { projectId: "project", path: picked })).status).toBe(200);
  });

  it("loads checkpoints, validates restore and invalidates the prior generation", async () => {
    const { request, forget, call } = await fixture();
    expect((await request("checkpoints")).data).toMatchObject({ sessionId: "chat", items: [{ messageId: "message" }] });
    const checkpoint = { sessionId: "chat", messageId: "message" };
    expect((await request("checkpoints/diff", checkpoint)).data.patch).toBe("+line");
    expect((await request("checkpoints/diff", { ...checkpoint, messageId: "missing" })).status).toBe(404);
    expect((await request("checkpoints/revert", { ...checkpoint, sessionId: "other", confirmed: true })).status).toBe(409);
    expect((await request("checkpoints/revert", checkpoint)).status).toBe(400);
    expect(forget).not.toHaveBeenCalled();
    expect((await request("checkpoints/revert", { ...checkpoint, confirmed: true })).status).toBe(200);
    expect(call).toHaveBeenCalledWith("plugin:agent-checkpoints|revert", checkpoint);
    expect(forget).toHaveBeenCalledWith("chat");
  });

  it("loads a draft project's settings and graph before the chat has checkpoints", async () => {
    const { request, actions, call } = await fixture();
    actions.sessionId = "";
    expect((await request("project")).data).toMatchObject({ id: "project", settings: baseSettings });
    expect(await request("checkpoints")).toEqual({ status: 200, data: null });
    expect(call).not.toHaveBeenCalledWith("plugin:agent-checkpoints|list", expect.anything());
    expect((await request("activity", {})).status).toBe(200);
    expect(actions.openGraph).toHaveBeenCalledWith("project");
  });

  it("returns usage and invokes parent navigation actions", async () => {
    const { request, actions, usage } = await fixture();
    expect((await request("usage")).data).toMatchObject({ providers: [{ id: "account" }], usage: {} });
    expect(usage).toHaveBeenCalledWith(null);
    expect((await request("activity", {})).status).toBe(200);
    expect(actions.openGraph).toHaveBeenCalledWith("project");
    expect((await request("back", {})).status).toBe(200);
    expect(actions.back).toHaveBeenCalledOnce();
    usage.mockRejectedValueOnce(new Error("Usage unavailable"));
    expect(await request("usage")).toEqual({ status: 500, data: { message: "Usage unavailable" } });
  });

  it("rejects malformed, unsupported and failing requests", async () => {
    const { request, call } = await fixture();
    expect((await request("toString")).status).toBe(404);
    expect((await request("providers", {})).status).toBe(405);
    expect((await request("back", undefined, "POST")).status).toBe(400);
    expect((await request("providers/add", [])).status).toBe(400);
    expect((await request("providers/add", { kind: "arbitrary", label: "Test" })).status).toBe(400);
    expect((await request("providers/sub-agent", { id: "account", allow: "true" })).status).toBe(400);
    expect((await request("models", { id: "unknown" })).status).toBe(404);
    expect(await request("providers/add", { kind: "claude", label: "Failed" })).toEqual({
      status: 500, data: { message: "Could not add account" },
    });
    expect(call).not.toHaveBeenCalledWith("agent_set_provider_sub_agent", expect.anything());
  });
});

