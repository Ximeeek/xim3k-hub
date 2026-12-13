import { expect, it, vi } from "vitest";
import { applyAgentEvent, emptyTranscript } from "./agentModel";
import type { AgentEnvelope, AgentEvent, AgentSession, AgentState } from "./agentModel";
import { AgentStore } from "./agentStore";
import { ACTIVITY_ITEM_LIMIT, ACTIVITY_TEXT_LIMIT, classifyTool, projectGraphLayout, reduceActivity } from "./projectActivity";

const session = (id: string, parentSessionId?: string, orchestrator = false): AgentSession => ({
  id, parentSessionId, orchestrator, title: id, projectId: "p", providerInstanceId: "provider",
  providerSessionId: null, status: "idle", createdAt: 1, updatedAt: 1,
});
const tool = (name: string, input: unknown, toolUseId = name): Extract<AgentEvent, { kind: "tool" }> => ({
  kind: "tool", name, input, toolUseId, state: "started", output: null,
});
const thinking = (delta: string): AgentEvent => ({ kind: "thinking", messageId: "m", delta });

it("merges deltas by kind and message ID without modifying transcripts", () => {
  const first = reduceActivity(undefined, thinking("one"), 10);
  const second = reduceActivity(first, { kind: "text", messageId: "m", delta: "reply" }, 11);
  const third = reduceActivity(second, thinking(" two"), 12);
  expect(third.items).toMatchObject([{ kind: "thinking", text: "one two", time: 10 }, { kind: "text", text: "reply" }]);
  expect(third.items[1]).toBe(second.items[1]);
  expect(first.items[0].text).toBe("one");
  const transcript = emptyTranscript();
  expect(applyAgentEvent(transcript, thinking("private"))).toBe(transcript);
});

it("tracks tool state, timestamps, terminal status and restarts", () => {
  const call = tool("Bash", { command: "npm test" });
  const running = reduceActivity(undefined, call, 10);
  expect(running).toMatchObject({ status: "working", now: "Run tests · npm test" });
  const failed = reduceActivity(running, { ...call, input: null, state: "error", output: "1 failure" }, 11);
  expect(failed.items).toMatchObject([{ kind: "test", state: "error", detail: "npm test", output: "1 failure", time: 10 }]);
  expect(failed.status).toBe("working");
  const retry = reduceActivity(failed, { ...call, toolUseId: "retry" }, 12);
  const passed = reduceActivity(retry, { ...call, toolUseId: "retry", state: "done", output: "1 passed" }, 13);
  expect(passed.items[1]).toMatchObject({ state: "done", output: "1 passed" });
  const done = reduceActivity(passed, { kind: "done", durationMs: 5, costUsd: null }, 15);
  const idle = reduceActivity(done, { kind: "status", status: "idle" }, 16);
  expect(reduceActivity(idle, { kind: "exited" }, 17)).toMatchObject({ status: "done", now: "" });
  expect(reduceActivity(idle, call, 20)).toMatchObject({ status: "working", items: [expect.anything(), expect.anything(), expect.anything()] });
});

it("links delegation completion across parent turns", () => {
  const call = tool("Delegate", { title: "Inspect UI" }, "delegate-child");
  const first = reduceActivity(undefined, call, 10);
  const done = reduceActivity(first, { kind: "done", durationMs: 1, costUsd: null }, 11);
  const next = reduceActivity(done, thinking("next turn"), 12);
  const result = reduceActivity(next, { ...call, state: "done", input: null, output: "complete" }, 13);
  expect(result.items).toMatchObject([{ kind: "delegate", childSessionId: "child", state: "done" }, { kind: "thinking" }]);
});

it.each([
  ["npm run test:privacy", "test"], ["cd frontend && cargo test", "test"], ["npx vitest run", "test"],
  ["cargo clippy", "lint"], ["pnpm run lint", "lint"], ["npm run build", "build"], ["git status", "command"],
])("classifies %s as %s", (command, kind) => {
  expect(classifyTool(tool("Bash", { command }))).toMatchObject({ kind, detail: command });
});

it("formats file edits and distinguishes other tool types", () => {
  expect(classifyTool(tool("Edit", { file_path: "src/app.ts", old_string: "old", new_string: "new" })))
    .toMatchObject({ kind: "edit", detail: "src/app.ts", text: "- old\n+ new" });
  expect(classifyTool(tool("FileChange", { changes: [{ path: "note.md", kind: { type: "add" }, diff: "+text" }] })))
    .toMatchObject({ kind: "create", detail: "note.md", text: "+text" });
  expect(classifyTool(tool("apply_patch", "*** Update File: src/app.ts\n-old\n+new")))
    .toMatchObject({ kind: "edit", detail: "src/app.ts" });
  expect(classifyTool(tool("Read", { file_path: "src/app.ts" }))).toMatchObject({ kind: "read", detail: "src/app.ts" });
  expect(classifyTool(tool("Grep", { pattern: "symbol", path: "src" }))).toMatchObject({ kind: "search", detail: "symbol · src" });
  expect(classifyTool(tool("WebSearch", { query: "reference" }))).toMatchObject({ kind: "web", detail: "reference" });
  expect(classifyTool(tool("custom", {}))).toMatchObject({ kind: "tool", label: "custom" });
});

it("caps rows and text while retaining the output tail", () => {
  const large = "x".repeat(ACTIVITY_TEXT_LIMIT + 50);
  const call = tool("Write", { path: large, content: large });
  let activity = reduceActivity(reduceActivity(undefined, call, 0), { ...call, state: "done", output: large + "end" }, 1);
  expect(activity.items[0].detail).toHaveLength(ACTIVITY_TEXT_LIMIT);
  expect(activity.items[0].text).toHaveLength(ACTIVITY_TEXT_LIMIT);
  expect(activity.items[0].output).toHaveLength(ACTIVITY_TEXT_LIMIT);
  expect(activity.items[0].output?.endsWith("end")).toBe(true);
  activity = reduceActivity(activity, thinking(large), 2);
  expect(activity.items[1].text).toHaveLength(ACTIVITY_TEXT_LIMIT);
  for (let i = 0; i <= ACTIVITY_ITEM_LIMIT; i++) {
    activity = reduceActivity(activity, { kind: "error", message: String(i) }, 3 + i);
  }
  expect(activity.items).toHaveLength(ACTIVITY_ITEM_LIMIT);
  expect(activity.items.at(-1)?.text).toBe(String(ACTIVITY_ITEM_LIMIT));
});

it("centers the orchestrator and only connects known parents, including nested delegation", () => {
  const sessions = [session("child", "root"), session("root", undefined, true), session("nested", "child"),
    session("orphan", "unknown"), session("other")];
  const layout = projectGraphLayout(sessions);
  expect(layout.root?.id).toBe("root");
  expect(layout.nodes[0].x + 108).toBe(layout.width / 2);
  expect(layout.nodes.find(({ session }) => session.id === "nested")?.y).toBeGreaterThan(layout.nodes[1].y);
  expect(layout.edges.map(({ id }) => id)).toEqual(["child", "nested"]);
  expect(new Set(layout.nodes.map(({ x, y }) => `${x},${y}`)).size).toBe(sessions.length);
  expect(projectGraphLayout([])).toMatchObject({ nodes: [], edges: [] });
  expect(projectGraphLayout([session("root", undefined, true)]).edges).toEqual([]);
  expect(projectGraphLayout([session("a", "b"), session("b", "a")]).nodes).toHaveLength(2);
});

it("batches transport events for unopened sessions, including children discovered after their events", async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (flush: FrameRequestCallback) => frames.push(flush));
  const root = session("root", undefined, true);
  const child = session("child", "root");
  const project = { id: "p", name: "Project", path: "project", createdAt: 1, sessions: [root] };
  let emit: (envelope: AgentEnvelope) => void = () => { throw new Error("Missing listener"); };
  const dispose = vi.fn();
  const store = new AgentStore({
    call: async <T,>(command: string) => (command === "agent_state" ? { projects: [project], providers: [] } satisfies AgentState : []) as T,
    listen: async (handler) => { emit = handler; return dispose; },
    usage: async () => [],
    listenUsage: async () => () => {},
  });
  const stop = store.start();
  try {
    await store.load();
    const updateChild = vi.fn();
    const updateRoot = vi.fn();
    const unsubscribe = store.projectActivity.subscribe(child.id, updateChild);
    store.projectActivity.subscribe(root.id, updateRoot);
    emit({ sessionId: child.id, event: thinking("a") });
    emit({ sessionId: child.id, event: thinking("b") });
    expect(frames).toHaveLength(1);
    expect(store.projectActivity.get(child.id).items).toHaveLength(0);
    project.sessions = [root, child];
    await store.load();
    frames.shift()?.(0);
    expect(store.projectActivity.get(child.id).items[0].text).toBe("ab");
    expect(store.getSnapshot().transcripts).toEqual({});
    expect(updateChild).toHaveBeenCalledTimes(1);
    expect(updateRoot).not.toHaveBeenCalled();
    unsubscribe();
    project.sessions = [root];
    await store.load();
    expect(store.projectActivity.get(child.id).items).toHaveLength(0);
    expect(updateChild).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    await Promise.resolve();
    vi.unstubAllGlobals();
  }
  expect(dispose).toHaveBeenCalledOnce();
});
