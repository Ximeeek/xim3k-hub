import { describe, expect, it, vi } from "vitest";
import type { AgentEnvelope, AgentMessage, AgentSession, AgentState, ProviderUsage } from "./agentModel";
import { AgentStore } from "./agentStore";
import { createLibreChatBridge, STANDALONE_PROJECT_ID } from "./librechatBridge";

function parseSseFrames(raw: string): Record<string, unknown>[] {
  return raw
    .split(/\n\n+/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
      if (!dataLine) throw new Error(`Missing data line in SSE block: ${block}`);
      return JSON.parse(dataLine.slice("data: ".length)) as Record<string, unknown>;
    });
}

function createTestFixture(seed?: Partial<AgentState>) {
  const defaultState: AgentState = {
    providers: [
      {
        id: "prov-claude",
        kind: "claude",
        label: "Work",
        profileDir: "/secret/credentials/claude-profile",
        allowSubAgent: true,
        createdAt: 1_700_000_000,
      },
      {
        id: "prov-codex",
        kind: "codex",
        label: "Work",
        profileDir: "/secret/credentials/codex-profile",
        allowSubAgent: false,
        createdAt: 1_700_000_001,
      },
    ],
    projects: [
      {
        id: "proj-alpha",
        name: "Alpha Workspace",
        path: "/workspace/alpha",
        createdAt: 1_700_000_100,
        sessions: [
          {
            id: "sess-older",
            projectId: "proj-alpha",
            providerInstanceId: "prov-claude",
            title: "Older session",
            providerSessionId: "ps-1",
            createdAt: 1_700_000_200,
            updatedAt: 1_700_000_300,
            status: "idle",
            model: "sonnet",
          },
          {
            id: "sess-newer",
            projectId: "proj-alpha",
            providerInstanceId: "prov-codex",
            title: "Newer session",
            providerSessionId: "ps-2",
            createdAt: 1_700_000_400,
            updatedAt: 1_700_000_900,
            status: "idle",
            model: "gpt-5",
            effort: "high",
          },
          {
            id: "sess-child-1",
            projectId: "proj-alpha",
            providerInstanceId: "prov-claude",
            title: "researcher",
            providerSessionId: "ps-child-1",
            createdAt: 1_700_000_410,
            updatedAt: 1_700_000_950,
            status: "idle",
            parentSessionId: "sess-newer",
          },
          {
            id: "sess-grandchild-1",
            projectId: "proj-alpha",
            providerInstanceId: "prov-claude",
            title: "deep-reader",
            providerSessionId: "ps-grandchild-1",
            createdAt: 1_700_000_420,
            updatedAt: 1_700_000_960,
            status: "idle",
            parentSessionId: "sess-child-1",
          },
        ],
      },
    ],
  };

  let state: AgentState = structuredClone({
    providers: seed?.providers ?? defaultState.providers,
    projects: seed?.projects ?? defaultState.projects,
  });

  const transcripts = new Map<string, { session: AgentSession; messages: AgentMessage[] }>([
    [
      "sess-older",
      {
        session: state.projects[0]?.sessions[0]!,
        messages: [
          { id: "u1", role: "user", text: "Hello", createdAt: 1_700_000_200 },
          { id: "a1", role: "assistant", text: "Checking tools", createdAt: 1_700_000_210 },
          {
            id: "t1",
            role: "tool",
            text: "",
            createdAt: 1_700_000_220,
            tool: { toolUseId: "tu-1", name: "Read", input: { file_path: "README.md" }, state: "done", output: "ok" },
          },
        ],
      },
    ],
    [
      "sess-newer",
      {
        session: state.projects[0]?.sessions[1]!,
        messages: [
          { id: "u2", role: "user", text: "Investigate bug", createdAt: 1_700_000_400 },
          {
            id: "t-del-1",
            role: "tool",
            text: "",
            createdAt: 1_700_000_410,
            childSessionId: "sess-child-1",
            tool: {
              toolUseId: "tu-del-1",
              name: "Agent",
              input: { prompt: "Inspect module", subagent_type: "researcher" },
              state: "done",
              output: "Child summary",
            },
          },
          { id: "a2", role: "assistant", text: "Found root cause", createdAt: 1_700_000_450 },
        ],
      },
    ],
    [
      "sess-child-1",
      {
        session: state.projects[0]?.sessions[2]!,
        messages: [
          { id: "cu1", role: "user", text: "Inspect module", createdAt: 1_700_000_410 },
          {
            id: "ct-del-2",
            role: "tool",
            text: "",
            createdAt: 1_700_000_415,
            childSessionId: "sess-grandchild-1",
            tool: {
              toolUseId: "tu-del-2",
              name: "Task",
              input: { task: "Read file deeply", agent: "deep-reader" },
              state: "done",
              output: "Leaf insight",
            },
          },
          { id: "ca1", role: "assistant", text: "Child report ready", createdAt: 1_700_000_440 },
        ],
      },
    ],
    [
      "sess-grandchild-1",
      {
        session: state.projects[0]?.sessions[3]!,
        messages: [
          { id: "gcu1", role: "user", text: "Read file deeply", createdAt: 1_700_000_420 },
          {
            id: "gct1",
            role: "tool",
            text: "",
            createdAt: 1_700_000_425,
            tool: { toolUseId: "tu-gc-1", name: "Read", input: { file_path: "src/index.ts" }, state: "done", output: "code" },
          },
          { id: "gca1", role: "assistant", text: "Deep leaf complete", createdAt: 1_700_000_430 },
        ],
      },
    ],
  ]);

  let nextId = 1;
  const envelopeHandlers: ((e: AgentEnvelope) => void)[] = [];
  const call = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    if (command === "agent_state") return structuredClone(state);
    if (command === "agent_pick_folder") return "/workspace/picked";
    if (command === "agent_create_project") {
      const id = `proj-${nextId++}`;
      const path = String(args?.path ?? "/tmp/project");
      const name = typeof args?.name === "string" && args.name ? args.name : path.split("/").pop() || "Project";
      state = {
        ...state,
        projects: [...state.projects, { id, name, path, createdAt: Date.now(), sessions: [] }],
      };
      return undefined;
    }
    if (command === "agent_rename_project") {
      state = {
        ...state,
        projects: state.projects.map((p) => (p.id === args?.id ? { ...p, name: String(args.name) } : p)),
      };
      return undefined;
    }
    if (command === "agent_delete_project") {
      state = { ...state, projects: state.projects.filter((p) => p.id !== args?.id) };
      return undefined;
    }
    if (command === "agent_create_session") {
      const id = `sess-created-${nextId++}`;
      const projectId = String(args?.projectId);
      if (projectId === STANDALONE_PROJECT_ID && !state.projects.some(p => p.id === projectId)) {
        state = { ...state, projects: [...state.projects, { id: projectId, name: "Chats", path: "/chats", createdAt: 1, sessions: [] }] };
      }
      const providerInstanceId = String(args?.providerInstanceId);
      const session: AgentSession = {
        id,
        projectId,
        providerInstanceId,
        title: String(args?.title || "New Chat"),
        providerSessionId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: "idle",
      };
      state = {
        ...state,
        projects: state.projects.map((p) => (p.id === projectId ? { ...p, sessions: [...p.sessions, session] } : p)),
      };
      transcripts.set(id, { session, messages: [] });
      return undefined;
    }
    if (command === "agent_rename_session") {
      state = {
        ...state,
        projects: state.projects.map((p) => ({
          ...p,
          sessions: p.sessions.map((s) => (s.id === args?.id ? { ...s, title: String(args.title) } : s)),
        })),
      };
      return undefined;
    }
    if (command === "agent_delete_session") {
      const targetId = String(args?.id);
      state = {
        ...state,
        projects: state.projects.map((p) => ({
          ...p,
          sessions: p.sessions.filter((s) => s.id !== targetId && s.parentSessionId !== targetId),
        })),
      };
      return undefined;
    }
    if (command === "agent_get_session") {
      const id = String(args?.id);
      const entry = transcripts.get(id);
      if (entry) return structuredClone(entry);
      const liveSession = state.projects.flatMap((p) => p.sessions).find((s) => s.id === id);
      if (!liveSession) throw new Error(`Unknown session ${id}`);
      return { session: structuredClone(liveSession), messages: [] };
    }
    if (command === "agent_models") {
      if (args?.providerInstanceId === "prov-codex") {
        return {
          models: [{ id: "gpt-5", name: "GPT-5", description: "Reasoning", supportsEffort: true, effortLevels: ["low", "high"] }],
          error: null as string | null,
        };
      }
      return {
        models: [
          { id: "default", name: "Default (recommended)", description: "", supportsEffort: true, effortLevels: ["medium", "high"] },
          { id: "opus", name: "Opus 5.5", description: "Flagship", supportsEffort: true, effortLevels: ["low", "medium", "high"] },
          { id: "sonnet", name: "Sonnet 5.5", description: "Fast", supportsEffort: true, effortLevels: ["low", "medium", "high"] },
        ],
        error: null,
      };
    }
    if (command === "agent_send") {
      if (args?.prompt === "FAIL_SEND") throw new Error("CLI crashed");
      return undefined;
    }
    if (command === "agent_interrupt") {
      return undefined;
    }
    throw new Error(`Unexpected IPC command: ${command}`);
  });

  const store = new AgentStore({
    call: call as never,
    listen: async (h) => {
      envelopeHandlers.push(h);
      return () => {};
    },
    usage: vi.fn(async (): Promise<ProviderUsage[]> => []),
    listenUsage: async () => () => {},
  });

  const emit = (e: AgentEnvelope) => {
    store.handleEvent(e);
  };

  const addChildSessionToTree = (child: AgentSession, messages: AgentMessage[] = []) => {
    state = {
      ...state,
      projects: state.projects.map((p) =>
        p.id === child.projectId ? { ...p, sessions: [...p.sessions, child] } : p,
      ),
    };
    transcripts.set(child.id, { session: child, messages });
  };

  const bridge = createLibreChatBridge(store);
  const req = (path: string, init?: RequestInit) => bridge.request(new Request(`http://localhost${path}`, init));
  const reqJson = async (path: string, init?: RequestInit) => {
    const res = await req(path, init);
    return { res, status: res.status, data: res.status === 204 ? null : await res.json() };
  };

  return { store, bridge, call, emit, req, reqJson, addChildSessionToTree };
}

describe("librechatBridge", () => {
  it("normalizes /librechat/api and /api paths, enforces narrow allowlist, and returns 501 for unsupported features", async () => {
    const f = createTestFixture();
    await f.store.load();

    expect((await f.req("/health")).status).toBe(200);
    expect((await f.req("/librechat/health")).status).toBe(200);

    const prefixed = await f.reqJson("/librechat/api/user");
    const root = await f.reqJson("/api/user");
    expect(prefixed.status).toBe(200);
    expect(prefixed.data).toEqual(root.data);
    expect(root.data).toMatchObject({ id: "local-user", role: "USER", provider: "local" });

    expect((await f.reqJson("/api/share/123")).status).toBe(501);
    expect((await f.reqJson("/api/memories")).status).toBe(501);
    expect((await f.reqJson("/api/keys")).status).toBe(501);
    expect((await f.reqJson("/api/convos/fork", { method: "POST" })).status).toBe(501);
    expect((await f.reqJson("/api/messages/branch", { method: "POST" })).status).toBe(501);
    expect((await f.reqJson("/api/agents/chat/steer", { method: "POST" })).status).toBe(501);
    expect((await f.reqJson("/api/projects/conversations/sess-older", { method: "POST" })).status).toBe(501);

    expect((await f.req("/other/path")).status).toBe(404);
    expect((await f.reqJson("/api/nonexistent/route")).status).toBe(404);
    expect((await f.reqJson("/api/user", { method: "POST" })).status).toBe(405);

    f.bridge.dispose();
    expect((await f.reqJson("/api/user")).status).toBe(503);
  });

  it("excludes switched-off accounts and leaves no fake default", async () => {
    const f = createTestFixture({ providers: [
      { id:"off", kind:"api", label:"Off", enabled:false, profileDir:null, allowSubAgent:false, createdAt:1 }
    ], projects: [] });
    await f.store.load();
    expect((await f.reqJson("/api/endpoints")).data).toEqual({});
    expect((await f.reqJson("/api/models")).data).toEqual({});
    expect((await f.reqJson("/api/config")).data.interface).not.toHaveProperty("defaultEndpoint");
    f.bridge.dispose();
  });

  it("serves startup boot endpoints, endpoints/models without exposing profileDir", async () => {
    const f = createTestFixture();
    await f.store.load();

    const refresh = await f.reqJson("/api/auth/refresh", { method: "POST" });
    expect(refresh.status).toBe(200);
    expect(refresh.data).toMatchObject({ token: "local-workspace-session", user: { id: "local-user" } });

    const role = await f.reqJson("/api/roles/USER");
    expect(role.status).toBe(200);
    expect(role.data.permissions.PROJECTS).toEqual({ USE: true, CREATE: true });
    expect(role.data.permissions.AGENTS).toMatchObject({ USE: true, CREATE: false });

    const config = await f.reqJson("/api/config");
    expect(config.status).toBe(200);
    expect(config.data).toMatchObject({
      emailLoginEnabled: false,
      registrationEnabled: false,
      sharedLinksEnabled: false,
      interface: { defaultEndpoint: "Work (2)", defaultModel: "GPT-5" },
    });


    const speech = await f.reqJson("/api/files/speech/config/get");
    expect(speech.status).toBe(200);
    expect(speech.data).toEqual({ engineTTS: "browser", ttsExternal: false, speechToText: false, sttExternal: false });
    expect((await f.req("/api/files/speech/stt", { method: "POST" })).status).toBe(501);
    expect((await f.req("/api/files/speech/tts", { method: "POST" })).status).toBe(501);

    const endpoints = await f.reqJson("/api/endpoints");
    expect(endpoints.status).toBe(200);
    expect(Object.keys(endpoints.data)).toEqual(["Work", "Work (2)"]);
    expect(endpoints.data.Work).toMatchObject({ type: "anthropic", modelDisplayLabel: "Work", userProvide: false });
    expect(endpoints.data.Work).not.toHaveProperty("modelLabels");
    expect(endpoints.data.Work).toMatchObject({ximAccount:"prov-claude", ximGroupStart:true, order:0});
    expect(endpoints.data["Work (2)"]).toMatchObject({ximAccount:"prov-codex", ximGroupStart:true, order:1});
    expect(endpoints.data["Work (2)"]).toMatchObject({ type: "openAI", modelDisplayLabel: "Work", userProvide: false });

    const models = await f.reqJson("/api/models");
    expect(models.status).toBe(200);
    expect(models.data).toEqual({
      Work: ["Opus 5.5", "Sonnet 5.5"],
      "Work (2)": ["GPT-5"],
    });
    expect(f.call).toHaveBeenCalledWith("agent_models", { providerInstanceId: "prov-claude" });
    expect(f.call).toHaveBeenCalledWith("agent_models", { providerInstanceId: "prov-codex" });

    const capabilities = await f.reqJson("/api/endpoints/reasoning-capabilities?endpoint=Work%20(2)");
    expect(capabilities.status).toBe(200);
    expect(capabilities.data.models["GPT-5"].supported_efforts).toEqual(["low", "high"]);

    const agents = await f.reqJson("/api/agents");
    expect(agents.data).toEqual({ object: "list", data: [], first_id: "", last_id: "", has_more: false });

    const serialized = JSON.stringify([endpoints.data, models.data, config.data, refresh.data]);
    expect(serialized).not.toContain("/secret/credentials");
    expect(serialized).not.toContain("profileDir");
  });

  it("maps projects with 24-hex ObjectIds and supports create/rename/delete", async () => {
    const f = createTestFixture();
    await f.store.load();

    const list = await f.reqJson("/api/projects");
    expect(list.status).toBe(200);
    expect(list.data.projects).toHaveLength(1);
    const hexId: string = list.data.projects[0]._id;
    expect(hexId).toMatch(/^[a-f\d]{24}$/);
    expect(list.data.projects[0]).toMatchObject({
      name: "Alpha Workspace",
      conversationCount: 2, // excludes sess-child-1 & sess-grandchild-1
      lastConversationId: "sess-newer",
    });

    // Create via pickFolder when path omitted
    const created = await f.reqJson("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Picked Repo" }),
    });
    expect(created.status).toBe(201);
    expect(created.data._id).toMatch(/^[a-f\d]{24}$/);
    expect(created.data.name).toBe("Picked Repo");
    expect(created.data.description).toBe("/workspace/picked");

    // Rename works; unsupported metadata patch returns 501
    const renamed = await f.reqJson(`/api/projects/${created.data._id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Renamed Repo" }),
    });
    expect(renamed.status).toBe(200);
    expect(renamed.data.name).toBe("Renamed Repo");

    const unsupportedPatch = await f.reqJson(`/api/projects/${created.data._id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instructions: "Be strict" }),
    });
    expect(unsupportedPatch.status).toBe(501);

    const deleted = await f.reqJson(`/api/projects/${created.data._id}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect(deleted.data.deletedProjectId).toBe(created.data._id);
  });

  it("returns chronological top-level conversations, handles mutations, and maps messages + subagent handles", async () => {
    const f = createTestFixture();
    await f.store.load();

    const convos = await f.reqJson("/api/convos");
    expect(convos.status).toBe(200);
    expect(convos.data.conversations.map((c: { conversationId: string }) => c.conversationId)).toEqual([
      "sess-newer",
      "sess-older",
    ]);

    const missingEmpty = await f.req("/api/convos/does-not-exist?missing=empty");
    expect(missingEmpty.status).toBe(204);
    expect((await f.reqJson("/api/convos/does-not-exist")).status).toBe(404);

    // Filter by 24-hex projectId
    const projects = await f.reqJson("/api/projects");
    const hexId = projects.data.projects[0]._id;
    const byProject = await f.reqJson(`/api/convos?projectId=${hexId}&search=older`);
    expect(byProject.data.conversations.map((c: { conversationId: string }) => c.conversationId)).toEqual([
      "sess-older",
    ]);

    f.addChildSessionToTree({ ...f.store.getSnapshot().state.projects[0].sessions[1], id: "sess-tied" });
    await f.store.load();
    const filter = new URLSearchParams({
      projectId: hexId, endpoints: "Work (2)", search: "newer",
      createdAfter: new Date(1_700_000_400_000).toISOString(),
      updatedAfter: new Date(1_700_000_900_000).toISOString(),
      limit: "1",
    });
    const first = await f.reqJson(`/api/convos?${filter}`);
    expect(first.data).toMatchObject({ conversations: [{ conversationId: "sess-newer", endpoint: "Work (2)" }], nextCursor: "1" });
    filter.set("cursor", first.data.nextCursor);
    const second = await f.reqJson(`/api/convos?${filter}`);
    expect(second.data).toMatchObject({ conversations: [{ conversationId: "sess-tied", endpoint: "Work (2)" }], nextCursor: null });

    // Messages return TMessage[] directly, map cached model names, and lazily open session.
    await f.store.loadModels("prov-codex");
    await f.store.loadModels("prov-claude");
    const msgs = await f.reqJson("/api/messages/sess-newer");
    expect(msgs.status).toBe(200);
    expect(Array.isArray(msgs.data)).toBe(true);
    expect(msgs.data).toHaveLength(2);
    expect(msgs.data[0]).toMatchObject({ isCreatedByUser: true, text: "Investigate bug", model: "GPT-5" });

    const olderConvo = await f.reqJson("/api/convos/sess-older");
    expect(olderConvo.status).toBe(200);
    expect(olderConvo.data.model).toBe("Sonnet 5.5");

    // Rename & delete
    const renamed = await f.reqJson("/api/convos/update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ arg: { conversationId: "sess-older", title: "Renamed Chat" } }),
    });
    expect(renamed.status).toBe(200);
    expect(renamed.data).toMatchObject({ title: "Renamed Chat", model: "Sonnet 5.5" });
    const assistantMsg = msgs.data[1];
    expect(assistantMsg.isCreatedByUser).toBe(false);
    expect(assistantMsg.content[0]).toMatchObject({
      type: "tool_call",
      tool_call: { id: "tu-del-1", name: "subagent" },
    });
    const parsedArgs = JSON.parse(assistantMsg.content[0].tool_call.args);
    expect(parsedArgs).toMatchObject({ run_in_background: true, subagent_type: "researcher" });
    const parsedOutput = JSON.parse(assistantMsg.content[0].tool_call.output);
    expect(parsedOutput).toMatchObject({
      background_task_id: "sess-child-1",
      subagent_thread_id: "sess-child-1",
      tool: "subagent",
    });

    const del = await f.reqJson("/api/convos", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ arg: { conversationId: "sess-older" } }),
    });
    expect(del.status).toBe(200);
    expect(f.call).toHaveBeenCalledWith("agent_delete_session", { id: "sess-older" });
  });

  it("returns startup metadata while every desktop probe is still pending", async () => {
    const f = createTestFixture();
    await f.store.load();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const call = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (command, args) => {
      if (command === "agent_models") await pending;
      return call(command, args);
    });
    const modelsReady = vi.fn();
    const get = (path: string) => f.bridge.request(new Request("http://localhost/api/" + path), {
      sessionId: "", projectId: async () => "", openGraph: () => {}, back: () => {}, modelsReady,
    }).then(r => r.json());
    const [, endpoints, models] = await Promise.all(["config","endpoints","models"].map(get));
    expect(endpoints.Work.xim3kPending).toBe(true);
    expect(Object.values(models).flat()).toEqual([]);
    expect(f.call.mock.calls.filter(([cmd]) => cmd === "agent_models")).toHaveLength(2);
    release();
    await vi.waitFor(() => expect(modelsReady).toHaveBeenCalledTimes(2));
    expect((await get("models"))["Work (2)"]).toEqual(["GPT-5"]);
  });

  it("serves saved history during discovery and publishes the resolved model label", async () => {
    const f = createTestFixture();
    await f.store.load();
    let finishDiscovery!: () => void;
    const discovery = new Promise<void>((resolve) => { finishDiscovery = resolve; });
    const call = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (command, args) => {
      if (command === "agent_models") await discovery;
      return call(command, args);
    });
    const modelsReady = vi.fn();
    const request = (path: string) => f.bridge.request(new Request(`http://localhost${path}`), {
      sessionId: "", projectId: async () => "", openGraph: () => {}, back: () => {}, modelsReady,
    });
    try {
      const [conversation, messages] = await Promise.all([
        request("/api/convos/sess-newer").then((response) => response.json()),
        request("/api/messages/sess-newer").then((response) => response.json()),
      ]);
      expect(conversation.model).toBe("gpt-5");
      expect(messages[0]).toMatchObject({ model: "gpt-5", text: "Investigate bug" });
      expect(f.call.mock.calls.filter(([command]) => command === "agent_models")).toHaveLength(1);
      expect(modelsReady).not.toHaveBeenCalled();
    } finally {
      finishDiscovery();
    }
    await vi.waitFor(() => expect(modelsReady).toHaveBeenCalledExactlyOnceWith({
      conversationId: "sess-newer", previousModel: "gpt-5", model: "GPT-5",
    }));
    expect((await f.reqJson("/api/convos/sess-newer")).data.model).toBe("GPT-5");
  });

  it("sends a different provider account in the same LibreChat conversation", async () => {
    const f = createTestFixture();
    await f.store.load();
    const res = await f.reqJson("/api/agents/chat/Work%20(2)", {
      method: "POST",
      body: JSON.stringify({ conversationId: "sess-older", endpoint: "Work (2)", model: "GPT-5", text: "Continue" }),
    });
    expect(res.status).toBe(200);
    expect(res.data.conversationId).toBe("sess-older");
    expect(f.call).toHaveBeenCalledWith("agent_send", expect.objectContaining({
      sessionId: "sess-older", providerId: "prov-codex", model: "gpt-5", prompt: "Continue",
    }));
    expect(f.call.mock.calls.some(([command]) => command === "agent_create_session")).toBe(false);
  });

  it("keeps project and standalone chats together after opening each and reloading", async () => {
    const f = createTestFixture();
    await f.store.load();
    const project = (await f.reqJson("/api/projects")).data.projects[0];
    const created = await f.reqJson("/api/agents/chat/Work", {
      method: "POST",
      body: JSON.stringify({ conversationId: "new", text: "Independent" }),
    });
    const standalone = created.data.conversationId;
    expect(standalone).toBeTruthy();
    for (const id of ["sess-older", standalone]) {
      expect((await f.reqJson(`/api/convos/${id}`)).status).toBe(200);
      await f.store.load();
      const { conversations } = (await f.reqJson("/api/convos")).data;
      expect(conversations).toHaveLength(3);
      expect(conversations).toContainEqual(expect.objectContaining({
        conversationId: "sess-older", chatProjectId: project._id,
      }));
      expect(conversations.find((row: { conversationId: string }) => row.conversationId === standalone).chatProjectId).toBeUndefined();
    }
  });

  it("starts a standalone chat with an empty project list and keeps it out of Projects", async () => {
    const f = createTestFixture({ projects: [] });
    await f.store.load();
    const start = await f.reqJson("/api/agents/chat/Work", {
      method: "POST",
      body: JSON.stringify({ conversationId: "new", text: "Hello" }),
    });
    expect(start.status).toBe(200);
    expect(f.call).toHaveBeenCalledWith("agent_create_session", expect.objectContaining({ projectId: STANDALONE_PROJECT_ID }));
    expect((await f.reqJson("/api/projects")).data.projects).toEqual([]);
    expect((await f.reqJson("/api/convos")).data.conversations[0].chatProjectId).toBeUndefined();
  });

  it("streams SSE generation deltas, nested subagent updates, resume sync, and abort", async () => {
    const f = createTestFixture();
    await f.store.load();

    // Start new conversation with endpoint "Work" using the display name of the first concrete model
    const start = await f.reqJson("/api/agents/chat/Work", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: "new",
        text: "Run audit with helper",
        model: "Opus 5.5",
        effort: "high",
        mode: "plan",
      }),
    });
    expect(start.status).toBe(200);
    const { streamId, conversationId } = start.data as { streamId: string; conversationId: string };
    expect(f.call).toHaveBeenCalledWith(
      "agent_send",
      expect.objectContaining({
        sessionId: conversationId,
        prompt: "Run audit with helper",
        model: "opus",
        effort: "high",
        mode: "plan",
      }),
    );

    const active = await f.reqJson("/api/agents/chat/active");
    expect(active.data.activeJobIds).toContain(conversationId);

    // Emit delegation + nested subagent transcript updates before closing
    const childId = "sess-live-child";
    f.addChildSessionToTree({
      id: childId,
      projectId: "proj-alpha",
      providerInstanceId: "prov-claude",
      title: "auditor",
      providerSessionId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: "running",
      parentSessionId: conversationId,
    });
    await f.store.open(childId);

    f.emit({
      sessionId: conversationId,
      event: {
        kind: "tool",
        toolUseId: "tu-live-del",
        name: "Agent",
        input: { prompt: "Audit files", subagent_type: "auditor" },
        state: "started",
        output: null,
        childSessionId: childId,
      },
    });
    // Child writes text and executes a tool directly in "done" state
    f.emit({ sessionId: childId, event: { kind: "text", messageId: "cm-1", delta: "Reading source..." } });
    f.emit({
      sessionId: childId,
      event: {
        kind: "tool",
        toolUseId: "tu-child-read",
        name: "Read",
        input: { file_path: "src/app.ts" },
        state: "done",
        output: "file body",
      },
    });
    f.emit({
      sessionId: conversationId,
      event: {
        kind: "tool",
        toolUseId: "tu-live-del",
        name: "Agent",
        input: { prompt: "Audit files", subagent_type: "auditor" },
        state: "done",
        output: "Audit passed",
        childSessionId: childId,
      },
    });
    f.emit({ sessionId: conversationId, event: { kind: "text", messageId: "am-1", delta: "All clear." } });
    f.emit({ sessionId: conversationId, event: { kind: "done", durationMs: 42, costUsd: null } });

    const sseRes = await f.req(`/api/agents/chat/stream/${streamId}?resume=true`);
    expect(sseRes.status).toBe(200);
    const frames = parseSseFrames(await sseRes.text());

    expect(frames[0]).toMatchObject({ sync: true, streamId });
    expect(frames.some((fr) => fr.created === true)).toBe(true);
    expect(frames.some((fr) => fr.event === "on_subagent_update" && (fr.data as { phase: string }).phase === "start")).toBe(true);
    expect(
      frames.some(
        (fr) => fr.event === "on_subagent_update" && (fr.data as { phase: string }).phase === "message_delta",
      ),
    ).toBe(true);
    expect(
      frames.some(
        (fr) => fr.event === "on_subagent_update" && (fr.data as { phase: string }).phase === "run_step_completed",
      ),
    ).toBe(true);
    expect(frames.some((fr) => fr.event === "on_subagent_update" && (fr.data as { phase: string }).phase === "stop")).toBe(
      true,
    );
    expect(
      frames.some(
        (fr) =>
          fr.event === "on_message_delta" &&
          ((fr.data as { delta?: { content?: { text?: string } } }).delta?.content?.text ?? "") === "All clear.",
      ),
    ).toBe(true);
    expect(frames.find((fr) => fr.created === true)).toMatchObject({
      message: { model: "Opus 5.5" },
    });
    const finalFrame = frames.at(-1)!;
    expect(finalFrame).toMatchObject({
      final: true,
      terminalStatus: "complete",
      responseMessage: { text: "All clear.", model: "Opus 5.5" },
      conversation: { model: "Opus 5.5" },
    });

    // Abort mid-stream emits aborted final frame and calls agent_interrupt
    const start2 = await f.reqJson("/api/agents/chat/Work", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId, text: "Start second turn" }),
    });
    const streamId2 = start2.data.streamId as string;
    const ssePromise = f.req(`/api/agents/chat/stream/${streamId2}`).then((r) => r.text());

    const abortRes = await f.reqJson("/api/agents/chat/abort", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId, streamId: streamId2 }),
    });
    expect(abortRes.status).toBe(200);
    expect(f.call).toHaveBeenCalledWith("agent_interrupt", { sessionId: conversationId });

    const abortedFrames = parseSseFrames(await ssePromise);
    expect(abortedFrames.at(-1)).toMatchObject({
      final: true,
      aborted: true,
      terminalStatus: "aborted",
    });

    const statusAfter = await f.reqJson(`/api/agents/chat/status/${conversationId}`);
    expect(statusAfter.data).toMatchObject({ active: false, status: "aborted" });

    f.bridge.forgetGeneration(conversationId);
    expect((await f.req(`/api/agents/chat/stream/${streamId2}?resume=true`)).status).toBe(404);
    f.emit({ sessionId: conversationId, event: { kind: "status", status: "idle" } });

    const restarted = await f.reqJson("/api/agents/chat/Work", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId, text: "Start another turn" }),
    });
    expect(restarted.status).toBe(200);
    f.emit({ sessionId: conversationId, event: { kind: "done", durationMs: 42, costUsd: null } });
    const deleted = await f.reqJson("/api/convos", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId }),
    });
    expect(deleted.status).toBe(200);
    expect((await f.req(`/api/agents/chat/stream/${restarted.data.streamId}?resume=true`)).status).toBe(404);
  });

  it("queries direct and nested subagent views, messages, and task content via REST", async () => {
    const f = createTestFixture();
    await f.store.load();

    const index = await f.reqJson("/api/convos/sess-newer/subagents");
    expect(index.status).toBe(200);
    expect(index.data.children).toHaveLength(1);
    expect(index.data.children[0]).toMatchObject({
      threadId: "sess-child-1",
      parentToolCallId: "tu-del-1",
      subagentType: "researcher",
      status: "completed",
    });

    // Depth-1 child view
    const childView = await f.reqJson("/api/convos/sess-newer/subagents/sess-child-1");
    expect(childView.status).toBe(200);
    expect(childView.data.depth).toBe(1);

    // Depth-2 grandchild reachable through root ancestor
    const grandchildView = await f.reqJson("/api/convos/sess-newer/subagents/sess-grandchild-1");
    expect(grandchildView.status).toBe(200);
    expect(grandchildView.data).toMatchObject({
      threadId: "sess-grandchild-1",
      parentConversationId: "sess-child-1",
      parentToolCallId: "tu-del-2",
      depth: 2,
      status: "completed",
    });

    const childMsgs = await f.reqJson("/api/convos/sess-newer/subagents/sess-grandchild-1/messages");
    expect(childMsgs.status).toBe(200);
    expect(childMsgs.data.messages).toHaveLength(2);

    const taskContent = await f.reqJson("/api/convos/sess-newer/subagents/sess-grandchild-1/tasks/sess-grandchild-1/content");
    expect(taskContent.status).toBe(200);
    expect(taskContent.data).toMatchObject({
      threadId: "sess-grandchild-1",
      recovery: "complete",
      content: [
        expect.objectContaining({ type: "tool_call", tool_call: expect.objectContaining({ id: "tu-gc-1", name: "Read" }) }),
        { type: "text", text: "Deep leaf complete" },
      ],
    });

    // Unrelated session cannot access another conversation's subagent
    expect((await f.reqJson("/api/convos/sess-older/subagents/sess-child-1")).status).toBe(404);
  });

  it("keeps multipart IDs and encoded filenames and rejects incomplete attachment references", async () => {
    const f = createTestFixture();
    await f.store.load();
    const form = new FormData();
    form.append("file_id", "client-id");
    form.append("file", new File(["hello"], "new%20file.txt", { type: "text/plain" }));
    const upload = await f.reqJson("/api/files", { method: "POST", body: form });
    expect(upload.data).toMatchObject({ filename: "new file.txt", temp_file_id: "client-id" });
    const send = await f.reqJson("/api/agents/chat/Work", {
      method: "POST", body: JSON.stringify({ text: "hello", files: [{}] }),
    });
    expect(send.status).toBe(400);
    expect(send.data.message).toMatch(/reattach/);
  });

  it.each(["Inspect",""])("passes references and scoped draft consent without uploading bytes (%s)", async (text) => {
    const f = createTestFixture();
    await f.store.load();
    const localPaths = ["C:\\Test folder\\żółć.txt"];
    const pathsAccepted = vi.fn();
    const response = await f.bridge.request(new Request("http://localhost/api/agents/chat/Work", {
      method:"POST",body:JSON.stringify({conversationId:"new",text}),
    }), {sessionId:"",projectId:async()=>"",openGraph:()=>{},back:()=>{},localPaths,
      pathsAccepted, consumeDraftAccess: id => id === "prov-claude" ? "full" : undefined});
    expect(response.status).toBe(200);
    expect(f.call).toHaveBeenCalledWith("agent_send",expect.objectContaining({localPaths,attachments:undefined,prompt:text || "Use the attached local path references."}));
    expect(f.call).toHaveBeenCalledWith("agent_create_session",expect.objectContaining({policy:"full"}));
    expect(pathsAccepted).toHaveBeenCalledWith(localPaths);
    f.bridge.dispose();
  });

  it("binds first-send previews to the promoted draft until navigation and rejects cross-chat access", async () => {
    const f = createTestFixture();
    await f.store.load();
    const request = (sessionId: string, path: string, init?: RequestInit) =>
      f.bridge.request(new Request("http://localhost/api/" + path, init),
        { sessionId, projectId: async () => "", openGraph: () => {}, back: () => {} });
    const text = "  zażółć 👋\r\n\n".repeat(900);
    const form = new FormData();
    form.append("file", new File([text], "paste.txt", { type: "text/plain" }));
    form.append("provenance", "paste");
    const file = await (await request("", "files", {method:"POST",body:form})).json();
    const path = "files/download/local-user/" + file.file_id;
    expect(await (await request("",path)).text()).toBe(text);
    vi.spyOn(f.store, "attachment").mockResolvedValue(Buffer.from(text).toString("base64"));
    const response = await request("", "agents/chat/Work", {method:"POST",body:JSON.stringify({
      conversationId:"new", text:"Read this", files:[{file_id:file.file_id}],
    })});
    expect(response.status).toBe(200);
    const { conversationId } = await response.json();
    expect(await (await request("",path)).text()).toBe(text);
    expect(await (await request(conversationId,path)).text()).toBe(text);
    expect((await request("",path)).status).toBe(404);
    expect((await request("sess-older",path)).status).toBe(404);
    f.bridge.dispose();
  });

  it("keeps a failed upload recoverable and scopes committed retrieval to the open chat", async () => {
    const f = createTestFixture();
    await f.store.load();
    const actions = (sessionId: string) => ({ sessionId, projectId: async () => "", openGraph: () => {}, back: () => {} });
    const owner = "sess-older";
    const request = (path: string, init?: RequestInit, sid = owner) =>
      f.bridge.request(new Request("http://localhost/api/" + path, init), actions(sid));
    const form = new FormData();
    const text = "  zażółć 👋\r\n\n".repeat(300);
    form.append("file", new File([text], "paste.txt", { type: "text/plain" }));
    form.append("provenance", "paste");
    const file = await (await request("files", {method:"POST",body:form})).json();
    const path = "files/download/local-user/" + file.file_id;
    expect((await request(path, undefined, "sess-newer")).status).toBe(404);
    const send = (model: string) => request("agents/chat/Work", {method:"POST",body:JSON.stringify({
      model,conversationId:owner,text:"Read this",files:[{file_id:file.file_id}],
    })});
    expect((await send("missing-model")).status).toBe(400);
    expect(await (await request(path)).text()).toBe(text);
    expect((await send("Opus 5.5")).status).toBe(200);
    vi.spyOn(f.store, "attachment").mockResolvedValue(Buffer.from(text).toString("base64"));
    expect(await (await request(path)).text()).toBe(text);
    expect((await request(path+"?message=wrong")).status).toBe(404);
    expect((await request(path, undefined, "sess-newer")).status).toBe(404);
    const messages = await (await request("messages/" + owner)).json();
    expect(messages.at(-1).files[0]).toMatchObject({file_id:file.file_id,type:"text/plain",provenance:"paste"});
    f.bridge.dispose();
  });

  it("handles attachment upload, download, delete, size limit enforcement, and send forwarding", async () => {
    const f = createTestFixture();
    await f.store.load();

    const form = new FormData();
    form.append("file", new File([new Uint8Array([1, 2, 3, 4])], "notes.txt", { type: "text/plain" }));
    const uploaded = await f.reqJson("/api/files", { method: "POST", body: form });
    expect(uploaded.status).toBe(200);
    const fileId = uploaded.data.file_id as string;
    expect(uploaded.data).toMatchObject({
      file_id: fileId,
      filename: "notes.txt",
      filepath: `/api/files/download/local-user/${fileId}`,
      bytes: 4,
    });

    const download = await f.req(`/api/files/download/local-user/${fileId}`);
    expect(download.status).toBe(200);
    expect(Array.from(new Uint8Array(await download.arrayBuffer()))).toEqual([1, 2, 3, 4]);

    // Chat send forwards staged attachment as base64 and consumes it
    const sent = await f.reqJson("/api/agents/chat/Work", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: "sess-older",
        text: "Analyze file",
        files: [{ file_id: fileId }],
      }),
    });
    expect(sent.status).toBe(200);
    expect(f.call).toHaveBeenCalledWith(
      "agent_send",
      expect.objectContaining({
        sessionId: "sess-older",
        attachments: [{ id: fileId, provenance: "file", name: "notes.txt", mime: "text/plain", dataBase64: "AQIDBA==" }],
      }),
    );

    // Second send with already-consumed file_id fails cleanly
    const reuse = await f.reqJson("/api/agents/chat/Work", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: "sess-older",
        text: "Reuse",
        files: [{ file_id: fileId }],
      }),
    });
    expect(reuse.status).toBe(400);

    // Oversized upload rejected
    const bigForm = new FormData();
    bigForm.append("file", new File([new Uint8Array(8 * 1024 * 1024 + 1)], "huge.bin"));
    expect((await f.reqJson("/api/files/images", { method: "POST", body: bigForm })).status).toBe(400);

    // Delete staged file
    const form2 = new FormData();
    form2.append("file", new File([new Uint8Array([9])], "del.txt", { type: "text/plain" }));
    const up2 = await f.reqJson("/api/files/images", { method: "POST", body: form2 });
    const del = await f.reqJson("/api/files", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files: [{ file_id: up2.data.file_id }] }),
    });
    expect(del.status).toBe(200);
    expect(del.data.deletedFileIds).toEqual([up2.data.file_id]);
  });

  it("emits terminal error frame when agent_send rejects", async () => {
    const f = createTestFixture();
    await f.store.load();

    const start = await f.reqJson("/api/agents/chat/Work", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "sess-older", text: "FAIL_SEND" }),
    });
    expect(start.status).toBe(200);

    const sseRes = await f.req(`/api/agents/chat/stream/${start.data.streamId}`);
    const frames = parseSseFrames(await sseRes.text());
    expect(frames.at(-1)).toMatchObject({
      final: true,
      terminalStatus: "error",
      error: { message: "CLI crashed" },
    });
  });

  it("keeps concurrent streams isolated during a burst of background updates", async () => {
    const f = createTestFixture();
    await f.store.load();
    for (const [conversationId, provider] of [["sess-older", "prov-claude"], ["sess-newer", "Work"]]) {
      const result = await f.reqJson("/api/agents/chat/" + provider, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId, text: "hi" }),
      });
      expect(result.status).toBe(200);
    }
    for (let i = 0; i < 1000; i++) f.emit({ sessionId: "sess-older", event: {
      kind: "tool", name: "Read", toolUseId: "tool" + i, input: {}, state: "done", output: null,
    } });
    const start = performance.now();
    for (let i = 0; i < 4000; i++) f.emit({ sessionId: "sess-newer", event: {
      kind: "text", messageId: "burst", delta: "a",
    } });
    console.log("4000 background deltas (ms)", performance.now() - start);
    for (const sessionId of ["sess-older", "sess-newer"]) {
      f.emit({ sessionId, event: { kind: "done", durationMs: 42, costUsd: null } });
      const frames = parseSseFrames(await (await f.req("/api/agents/chat/stream/" + sessionId)).text());
      expect(frames.at(-1)).toMatchObject({ final: true });
      expect(JSON.stringify(frames.at(-1)).includes("a".repeat(4000))).toBe(sessionId === "sess-newer");
    }
  });

  it("keeps a retry pending, retries the original user message and finishes once", async () => {
    const f = createTestFixture();
    await f.store.load();
    const sessionId = "sess-older";
    const send = (isRegenerate = false) => f.reqJson("/api/agents/chat/prov-claude", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: sessionId, messageId: "original", text: "hi", isRegenerate }),
    });
    const first = await send();
    f.emit({ sessionId, event: { kind: "retrying", attempt: 2, total: 10 } });
    expect((await f.reqJson("/api/agents/chat/status/" + sessionId)).data.active).toBe(true);
    f.emit({ sessionId, event: { kind: "error", message: "HTTP 503", retryable: true } });
    const frames = async (id: string) => parseSseFrames(await (await f.req("/api/agents/chat/stream/" + id)).text());
    expect((await frames(first.data.streamId)).at(-1)).toMatchObject({ responseMessage: { xim3kRetryable: true } });
    const next = await send(true);
    expect(next.status).toBe(200);
    expect(f.call).toHaveBeenCalledWith("agent_send", expect.objectContaining({ retryMessageId: "original" }));
    f.emit({ sessionId, event: { kind: "text", messageId: "reply", delta: "pong" } });
    f.emit({ sessionId, event: { kind: "done", durationMs: 1, costUsd: null } });
    const result = await frames(next.data.streamId);
    expect(result.filter(item => item.event === "on_message_delta")).toHaveLength(1);
    expect(result.filter(item => item.final)).toHaveLength(1);
    expect(f.store.getSnapshot().transcripts[sessionId]?.messages.map(m => m.text)).toEqual(["Hello", "Checking tools", "", "hi", "pong"]);
    f.bridge.dispose();
  });

  it("streams the first response after a failed provider turn and rejects a duplicate send", async () => {
    const f = createTestFixture();
    await f.store.load();
    const send = async (endpoint: string, messageId: string) => f.reqJson("/api/agents/chat/" + endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "sess-older", messageId, text: "hi" }),
    });
    const first = await send("prov-claude", "first-hi");
    f.emit({ sessionId: "sess-older", event: { kind: "error", message: "Claude unavailable" } });
    const closed = parseSseFrames(await (await f.req(`/api/agents/chat/stream/${first.data.streamId}`)).text());
    expect(closed.at(-1)).toMatchObject({ terminalStatus: "error", requestMessage: { messageId: "first-hi" } });

    const next = await send("prov-codex", "second-hi");
    expect(next.status).toBe(200);
    const status = await f.reqJson("/api/agents/chat/status/sess-older");
    expect(status.data.active).toBe(true);
    const response = await f.req(`/api/agents/chat/stream/${next.data.streamId}`);
    const reader = response.body!.getReader();
    const read = async () => parseSseFrames(new TextDecoder().decode((await reader.read()).value))[0];
    expect(await read()).toMatchObject({ created: true, message: { messageId: "second-hi" } });
    f.emit({ sessionId: "sess-older", event: { kind: "text", messageId: "reply", delta: "OpenAI response" } });
    expect(await read()).toMatchObject({ event: "on_run_step" });
    f.emit({ sessionId: "sess-older", event: { kind: "done", durationMs: 1, costUsd: null } });
    const rest = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest.push(...parseSseFrames(new TextDecoder().decode(value)));
    }
    expect(rest.at(-1)).toMatchObject({
      terminalStatus: "complete", requestMessage: { messageId: "second-hi", xim3kChanges: expect.arrayContaining(["Claude → OpenAI"]) },
      responseMessage: { text: "OpenAI response" },
    });
    expect((await send("prov-codex", "second-hi")).status).toBe(409);
    expect(f.call.mock.calls.filter(([command]) => command === "agent_send")).toHaveLength(2);
  });

  it("uses the composer's per-turn effort and clears it when Auto is submitted", async () => {
    const f = createTestFixture();
    await f.store.load();
    for (const [value, expected, marker] of [
      ["minimal", { effort: "minimal" }, undefined],
      ["high", { effort: "high" }, "Thinking: Minimal → High"],
      ["", { clearEffort: true }, "Thinking: High → Default"],
    ] as const) {
      const start = await f.reqJson("/api/agents/chat/prov-claude", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "sess-older",
          text: value || "auto",
          reasoningOverride: { key: "effort", value },
        }),
      });
      expect(start.status).toBe(200);
      expect(f.call).toHaveBeenLastCalledWith("agent_send", expect.objectContaining(expected));
      f.emit({ sessionId: "sess-older", event: { kind: "done", durationMs: 1, costUsd: null } });
      const response = await f.req(`/api/agents/chat/stream/${start.data.streamId}`);
      if (marker) {
        expect(parseSseFrames(await response.text()).at(-1)).toMatchObject({
          requestMessage: { xim3kChanges: [marker] },
        });
      }
    }
  });

  it("displays existing model=null sessions as first model while sending backend default", async () => {
    const f = createTestFixture({
      projects: [
        {
          id: "proj-alpha",
          name: "Alpha Workspace",
          path: "/workspace/alpha",
          createdAt: 1_700_000_100,
          sessions: [
            {
              id: "sess-default",
              projectId: "proj-alpha",
              providerInstanceId: "prov-claude",
              title: "Default session",
              providerSessionId: "ps-def",
              createdAt: 1_700_000_200,
              updatedAt: 1_700_000_300,
              status: "idle",
              model: null,
            },
          ],
        },
      ],
    });
    await f.store.load();

    await f.store.loadModels("prov-claude");
    const convo = await f.reqJson("/api/convos/sess-default");
    expect(convo.status).toBe(200);
    expect(convo.data.model).toBe("Opus 5.5");

    const sendDefault = await f.reqJson("/api/agents/chat/Work", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "sess-default", text: "Follow up", model: "Opus 5.5" }),
    });
    expect(sendDefault.status).toBe(200);
    expect(f.call).toHaveBeenCalledWith(
      "agent_send",
      expect.objectContaining({ sessionId: "sess-default", model: undefined }),
    );
    f.emit({ sessionId: "sess-default", event: { kind: "done", durationMs: 10, costUsd: null } });

    const sendExplicit = await f.reqJson("/api/agents/chat/Work", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "sess-default", text: "Switch model", model: "Sonnet 5.5" }),
    });
    expect(sendExplicit.status).toBe(200);
    expect(f.call).toHaveBeenCalledWith(
      "agent_send",
      expect.objectContaining({ sessionId: "sess-default", model: "sonnet" }),
    );
  });

  it("declares per-model thinking levels for providers LibreChat cannot infer them for", async () => {
    const f = createTestFixture({
      providers: [
        { id: "prov-gem", kind: "gemini", label: "Gemini", profileDir: null, allowSubAgent: false, createdAt: 1 },
        { id: "prov-cl", kind: "claude", label: "Claude", profileDir: null, allowSubAgent: false, createdAt: 2 },
      ],
      projects: [{ id: "proj-alpha", name: "Alpha", path: "/workspace/alpha", createdAt: 1, sessions: [] }],
    });
    const baseImpl = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "agent_models" && args?.providerInstanceId === "prov-gem") {
        return {
          models: [{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", description: "", supportsEffort: true, effortLevels: ["low", "medium", "high", "xhigh"] }],
          error: null,
        };
      }
      return baseImpl(command, args);
    });
    await f.store.load();

    const endpoints = await f.reqJson("/api/endpoints");
    expect(endpoints.data.Gemini.modelReasoningEfforts).toEqual({
      "Gemini 4 Hydrogen": ["low", "medium", "high", "xhigh"],
    });
    expect(endpoints.data.Claude).not.toHaveProperty("modelReasoningEfforts");
  });

  it("disambiguates colliding display names, keeps sole default alias, and hides failed catalogs", async () => {
    const f = createTestFixture({
      providers: [
        { id: "prov-dup", kind: "claude", label: "Dup", profileDir: null, allowSubAgent: false, createdAt: 1 },
        { id: "prov-sole", kind: "kiro", label: "Sole", profileDir: null, allowSubAgent: false, createdAt: 2 },
        { id: "prov-empty", kind: "gemini", label: "Empty", profileDir: null, allowSubAgent: false, createdAt: 3 },
      ],
      projects: [
        { id: "proj-alpha", name: "Alpha", path: "/workspace/alpha", createdAt: 1, sessions: [] },
      ],
    });
    const baseImpl = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "agent_models") {
        if (args?.providerInstanceId === "prov-dup") {
          return {
            models: [
              { id: "sonnet", name: "Sonnet", description: "", supportsEffort: true, effortLevels: ["low"] },
              { id: "claude-sonnet-4-6", name: "Sonnet", description: "", supportsEffort: true, effortLevels: ["high"] },
            ],
            error: null,
          };
        }
        if (args?.providerInstanceId === "prov-sole") {
          return {
            models: [{ id: "default", name: "Kiro default", description: "", supportsEffort: true, effortLevels: ["medium"] }],
            error: null,
          };
        }
        return { models: [], error: "failed" };
      }
      return baseImpl(command, args);
    });
    await f.store.load();

    const models = await f.reqJson("/api/models");
    expect(models.data).toEqual({
      Dup: ["Sonnet (sonnet)", "Sonnet (claude-sonnet-4-6)"],
      Sole: ["Kiro default"],
    });

    const dupCaps = await f.reqJson("/api/endpoints/reasoning-capabilities?endpoint=Dup");
    expect(dupCaps.data.models).toEqual({
      "Sonnet (sonnet)": { supported_efforts: ["low"] },
      "Sonnet (claude-sonnet-4-6)": { supported_efforts: ["high"] },
    });

    const sendDup = await f.reqJson("/api/agents/chat/Dup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "new", text: "Hi dup", model: "Sonnet (claude-sonnet-4-6)" }),
    });
    expect(sendDup.status).toBe(200);
    expect(f.call).toHaveBeenCalledWith(
      "agent_send",
      expect.objectContaining({ model: "claude-sonnet-4-6" }),
    );

    const sendSole = await f.reqJson("/api/agents/chat/Sole", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "new", text: "Hi sole", model: "Kiro default" }),
    });
    expect(sendSole.status).toBe(200);
    expect(f.call).toHaveBeenCalledWith(
      "agent_send",
      expect.objectContaining({ model: "" }),
    );

    const sendEmpty = await f.reqJson("/api/agents/chat/Empty", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "new", text: "Hi empty", model: "Default model" }),
    });
    expect(sendEmpty.status).toBe(400);
    expect(f.call).not.toHaveBeenCalledWith("agent_send", expect.objectContaining({ prompt: "Hi empty" }));
  });
});
