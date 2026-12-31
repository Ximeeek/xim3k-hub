import { configurationChanges, type TurnConfiguration } from "./agentModel";
import { describe, expect, it, vi } from "vitest";
import { ATTACH_LIMITS, addUserMessage, applyAgentEvent, checkAttachments, currentChoice, delegateTask, descendantIds, emptyTranscript, filterProjects, groupProviders, lastTextLine,
  loadAgentUi, loadLastSettings, modelChoices, parseAgentUi, parseBlocks, parseDiff, parseInline, parseMarkdown, projectStatus, reconcileEffort, relativeTime, runningChildren,
  saveAgentUi, saveLastSettings, sessionSettings, sessionTree, setProviderSubAgent, setSessionSettings, setSessionStatus, sortProjects, sortSessions, toAgentState, toGitStatus, toModelsState,
  toolKind, toolSummary } from "./agentModel";
import type { AgentEvent, AgentProject, AgentProvider, AgentSession, AgentState } from "./agentModel";

const run = (events: AgentEvent[]) => events.reduce((t, e) => applyAgentEvent(t, e, 1), emptyTranscript());
const session = (id: string, status: AgentSession["status"], updatedAt: number | string): AgentSession =>
  ({ id, projectId: "p", providerInstanceId: "c", title: id, providerSessionId: null, createdAt: 0, updatedAt, status });
const project = (id: string, name: string, sessions: AgentSession[] = []): AgentProject => ({ id, name, path: `/${name}`, createdAt: 0, sessions });

describe("agent transcript reducer", () => {
  it("merges text deltas by messageId without touching other messages", () => {
    const t = run([{ kind: "text", messageId: "a", delta: "Hel" }, { kind: "text", messageId: "a", delta: "lo" }, { kind: "text", messageId: "b", delta: "!" }]);
    expect(t.messages.map((m) => [m.id, m.text])).toEqual([["a", "Hello"], ["b", "!"]]);
    const before = t.messages[0];
    expect(applyAgentEvent(t, { kind: "text", messageId: "b", delta: "?" }).messages[0]).toBe(before);
  });
  it("tracks a tool by toolUseId and keeps output when a later event omits it", () => {
    const tool = (state: "started" | "done" | "error", output: string | null): AgentEvent => ({ kind: "tool", toolUseId: "t1", name: "Bash", input: { command: "ls" }, state, output });
    const t = run([tool("started", null), { kind: "text", messageId: "a", delta: "x" }, tool("done", "file.txt"), tool("done", null)]);
    expect(t.messages).toHaveLength(2);
    expect(t.messages[0].tool).toMatchObject({ state: "done", output: "file.txt" });
  });
  it("sets status, records done and appends an inline error", () => {
    expect(run([{ kind: "status", status: "running" }]).status).toBe("running");
    expect(run([{ kind: "status", status: "running" }, { kind: "done", durationMs: 1200, costUsd: 0.01 }])).toMatchObject({ status: "idle", lastRun: { durationMs: 1200 } });
    const failed = run([{ kind: "error", message: "boom" }]);
    expect(failed.status).toBe("error");
    expect(failed.messages[0]).toMatchObject({ text: "boom", error: true });
  });
  it("adds an optimistic user message and marks the run as running", () => {
    expect(addUserMessage(emptyTranscript(), "hi", 5)).toMatchObject({ status: "running", messages: [{ role: "user", text: "hi" }] });
  });
});

describe("agent tree helpers", () => {
  it("sorts projects by name and sessions by most recent update", () => {
    expect(sortProjects([project("2", "beta"), project("1", "Alpha")]).map((p) => p.id)).toEqual(["1", "2"]);
    expect(sortSessions([session("old", "idle", 1), session("new", "idle", "2030-01-01T00:00:00Z")]).map((s) => s.id)).toEqual(["new", "old"]);
  });
  it("reports the most urgent status and applies live status changes", () => {
    const state: AgentState = { providers: [], projects: [project("p", "p", [session("a", "idle", 1), session("b", "error", 1)])] };
    expect(projectStatus(state.projects[0])).toBe("error");
    const next = setSessionStatus(state, "a", "running", 9);
    expect(projectStatus(next.projects[0])).toBe("running");
    expect(next.projects[0].sessions[0].updatedAt).toBe(9);
    expect(setSessionStatus(next, "a", "running", 10)).toBe(next);
  });
  it("formats relative time from seconds, milliseconds or ISO strings", () => {
    const now = Date.parse("2026-01-02T00:00:00Z");
    expect(relativeTime(now - 5_000, now)).toBe("now");
    expect(relativeTime(Math.floor(now / 1000) - 7200, now)).toBe("2h");
    expect(relativeTime("2025-12-31T00:00:00Z", now)).toBe("2d");
  });
});

describe("agent text rendering", () => {
  it("splits fenced code and treats an unclosed fence as code", () => {
    expect(parseBlocks("Hi\n```ts\nlet a = 1;\n```\nBye")).toEqual([
      { kind: "text", text: "Hi" }, { kind: "code", lang: "ts", text: "let a = 1;" }, { kind: "text", text: "Bye" }]);
    expect(parseBlocks("```\nstreaming")).toEqual([{ kind: "code", lang: "", text: "streaming" }]);
  });
  it("parses inline code and bold, and summarizes tool input on one line", () => {
    expect(parseInline("a `b` **c**")).toEqual([{ kind: "text", text: "a " }, { kind: "code", text: "b" }, { kind: "text", text: " " }, { kind: "bold", text: "c" }]);
    expect(toolSummary({ command: "ls\n  -la" })).toBe("ls -la");
    expect(toolSummary({ x: 1 })).toBe('{"x":1}');
  });
  it("parses headings, lists and links without producing HTML", () => {
    expect(parseMarkdown("## Title\nintro\nmore\n\n- a\n- b\n1. one")).toEqual([
      { kind: "h", level: 2, text: "Title" }, { kind: "p", text: "intro\nmore" }, { kind: "ul", items: ["a", "b"] }, { kind: "ol", items: ["one"] }]);
    expect(parseInline("see [docs](https://x.dev/a)")).toEqual([{ kind: "text", text: "see " }, { kind: "link", text: "docs", url: "https://x.dev/a" }]);
    expect(toolKind("Bash")).toBe("shell");
    expect(toolKind("mcp__x__y")).toBe("other");
  });
});

describe("agent session search", () => {
  it("keeps a project whose name matches, or only its matching sessions", () => {
    const a = project("a", "Alpha", [{ ...session("s1", "idle", 1), title: "Fix login" }, { ...session("s2", "idle", 1), title: "Docs" }]);
    const b = project("b", "Beta", [session("s3", "idle", 1)]);
    expect(filterProjects([a, b], "alpha")).toEqual([a]);
    expect(filterProjects([a, b], "LOGIN")[0].sessions.map((s) => s.id)).toEqual(["s1"]);
    expect(filterProjects([a, b], "  ")).toEqual([a, b]);
  });
});

describe("agent session settings and models", () => {
  const state: AgentState = { providers: [], projects: [project("p", "p", [session("a", "idle", 1)])] };
  it("applies settings to one session and returns the same state when nothing changes", () => {
    const next = setSessionSettings(state, "a", { model: "opus", mode: "plan" });
    expect(next.projects[0].sessions[0]).toMatchObject({ model: "opus", mode: "plan", effort: null });
    expect(setSessionSettings(next, "a", { model: "opus" })).toBe(next);
    expect(setSessionSettings(state, "missing", { model: "x" })).toBe(state);
  });
  it("remembers the last used settings and survives blocked storage", () => {
    const stored: Record<string, string> = {};
    saveLastSettings({ model: "opus", effort: "high", mode: "plan" }, { setItem: (k, v) => { stored[k] = v; } });
    expect(loadLastSettings({ getItem: (k) => stored[k] ?? null })).toEqual({ model: "opus", effort: "high", mode: "plan" });
    expect(loadLastSettings({ getItem: () => '{"effort":7,"mode":1}' })).toEqual({ model: null, effort: null, mode: "chat" });
    expect(loadLastSettings({ getItem: () => { throw new Error("denied"); } }).mode).toBe("chat");
  });
  it("lists concrete models without Default, keeps a sole default alias, and resolves efforts", () => {
    expect(modelChoices([]).map((c) => [c.id, c.name])).toEqual([[null, "Default model"]]);
    const models = toModelsState({ error: "partial", models: [
      { id: "default", name: "Default (recommended)", description: "auto", supportsEffort: true, effortLevels: ["medium"] },
      { id: "opus", name: "Opus 5.5", description: "flagship", supportsEffort: true, effortLevels: ["low", "high", "bogus"] },
      { id: "haiku", name: "Haiku 5.5", description: "", supportsEffort: false, effortLevels: ["low"] },
      { name: "no id" },
    ] });
    expect(models.error).toBe("partial");
    const choices = modelChoices(models.models);
    expect(choices.map((c) => [c.id, c.name, c.efforts])).toEqual([
      ["opus", "Opus 5.5", ["low", "high", "bogus"]],
      ["haiku", "Haiku 5.5", []],
    ]);
    expect(currentChoice(choices, null).id).toBe("opus");
    expect(reconcileEffort("high", currentChoice(choices, "haiku"))).toBeNull();
    expect(reconcileEffort("high", currentChoice(choices, null))).toBe("high");
    const soleDefault = modelChoices(toModelsState({
      models: [{ id: "default", name: "Kiro default", description: "Auto", supportsEffort: true, effortLevels: ["medium"] }],
    }).models);
    expect(soleDefault).toEqual([{ id: null, name: "Kiro default", description: "Auto", efforts: ["medium"] }]);
    expect(sessionSettings({ model: "default" }).model).toBeNull();
    expect(toModelsState(undefined)).toEqual({ models: [], loading: false, error: "" });
  });
});

describe("agent attachments", () => {
  const mb = 1024 * 1024;
  it("enforces the per-file, total and count limits with one message per reason", () => {
    expect(checkAttachments([], [{ name: "a", size: 9 * mb }, { name: "b", size: 8 * mb }, { name: "c", size: 8 * mb }, { name: "d", size: 8 * mb }, { name: "e", size: 1 }]))
      .toEqual({ accepted: [1, 2, 3], errors: [expect.stringContaining("larger than 8 MB"), expect.stringContaining("24 MB")] });
    const nine = Array.from({ length: ATTACH_LIMITS.files + 1 }, (_, i) => ({ name: `f${i}`, size: 1 }));
    expect(checkAttachments([], nine)).toMatchObject({ accepted: nine.slice(0, 8).map((_, i) => i), errors: ["At most 8 attachments per message."] });
  });
});

describe("agent git data", () => {
  it("normalizes a malformed status instead of throwing", () => {
    expect(toGitStatus(null)).toEqual({ isRepo: false, branch: null, files: [], error: "" });
    expect(toGitStatus({ isRepo: true, branch: "main", files: [{ path: "a.ts", status: "Z", staged: true }, { status: "M" }] }).files).toEqual([{ path: "a.ts", status: "M", staged: true }]);
  });
  it("numbers diff lines per hunk and keeps header lines unnumbered", () => {
    const { lines, clipped } = parseDiff("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3,2 +3,3 @@\n keep\n-old\n+new\n+more\n\\ No newline at end of file\n");
    expect(clipped).toBe(false);
    expect(lines.map((l) => [l.kind, l.oldNo, l.newNo])).toEqual([["meta", undefined, undefined], ["meta", undefined, undefined], ["meta", undefined, undefined], ["hunk", undefined, undefined],
      ["ctx", 3, 3], ["del", 4, undefined], ["add", undefined, 4], ["add", undefined, 5], ["meta", undefined, undefined]]);
    expect(parseDiff("@@ -1 +1 @@\n+a\n+b\n+c", 3).clipped).toBe(true);
  });
});

describe("agent UI persistence", () => {
  it("accepts only well-formed saved state", () => {
    expect(parseAgentUi('{"projectId":"p","sessionId":3,"collapsed":["a",1]}')).toEqual({ projectId: "p", sessionId: null, collapsed: ["a"], changes: false });
    expect(parseAgentUi("not json").collapsed).toEqual([]);
  });
  it("never throws when storage is blocked", () => {
    const blocked = { getItem: () => { throw new Error("denied"); }, setItem: vi.fn(() => { throw new Error("denied"); }) };
    expect(loadAgentUi(blocked).sessionId).toBeNull();
    expect(() => saveAgentUi({ projectId: null, sessionId: null, collapsed: [], changes: true }, blocked)).not.toThrow();
  });
});

describe("agent sub-agents and provider kinds", () => {
  const child = (id: string, parent: string | null, status: AgentSession["status"] = "idle", updatedAt = 1): AgentSession => ({ ...session(id, status, updatedAt), parentSessionId: parent });
  const sessions = [session("root", "idle", 5), child("a", "root", "running", 3), child("b", "root", "idle", 4), child("a1", "a", "running", 2), child("orphan", "gone", "idle", 1)];

  it("nests sub-agents under their parent, newest first, and shows orphans as roots", () => {
    const tree = sessionTree(sessions);
    expect(tree.map((n) => n.session.id)).toEqual(["root", "orphan"]);
    expect(tree[0].children.map((n) => n.session.id)).toEqual(["b", "a"]);
    expect(tree[0].children[1].children.map((n) => n.session.id)).toEqual(["a1"]);
  });
  it("counts running direct children and lists every descendant of a session", () => {
    expect(runningChildren(sessions, "root")).toBe(1);
    expect(runningChildren(sessions, "b")).toBe(0);
    expect(descendantIds(sessions, "root").sort()).toEqual(["a", "a1", "b"]);
  });
  it("keeps the parents of a session that matches the search", () => {
    const p = project("p", "Proj", sessions.map((s) => ({ ...s, title: s.id === "a1" ? "deep fix" : s.id })));
    expect(filterProjects([p], "deep")[0].sessions.map((s) => s.id)).toEqual(["root", "a", "a1"]);
  });
  it("carries childSessionId from a delegation tool event onto the message", () => {
    const tool = (state: "started" | "done", childSessionId?: string): AgentEvent => ({ kind: "tool", toolUseId: "delegate-c1", name: "Sub-agent · Work", input: {}, state, output: null, ...(childSessionId && { childSessionId }) });
    const t = run([tool("started", "c1"), tool("done")]);
    expect(t.messages).toHaveLength(1);
    expect(t.messages[0]).toMatchObject({ childSessionId: "c1", tool: { state: "done" } });
  });
  it("summarizes a delegation and the child's newest line", () => {
    expect(delegateTask({ prompt: "\n Fix the login bug\nthen test" })).toBe("Fix the login bug");
    expect(delegateTask("x".repeat(200), 10)).toBe(`${"x".repeat(9)}…`);
    const t = run([{ kind: "text", messageId: "m", delta: "Reading files\nEditing auth.ts\n" }]);
    expect(lastTextLine(t.messages)).toBe("Editing auth.ts");
    expect(lastTextLine([])).toBe("");
  });
  it("defaults an old backend's providers to Claude, groups them by kind and flips allowSubAgent immutably", () => {
    const legacy = { id: "p1", label: "Main", profileDir: null, createdAt: 1 } as unknown as AgentProvider;
    const codex: AgentProvider = { id: "p2", kind: "codex", label: "Work", profileDir: "/x", allowSubAgent: false, createdAt: 2 };
    const state = toAgentState({ projects: [], providers: [codex, legacy] });
    expect(state.providers[1]).toMatchObject({ kind: "claude", allowSubAgent: false });
    expect(groupProviders(state.providers).map((g) => [g.kind, g.items.map((p) => p.id)])).toEqual([["claude", ["p1"]], ["codex", ["p2"]]]);
    const next = setProviderSubAgent(state, "p2", true);
    expect(next.providers[0].allowSubAgent).toBe(true);
    expect(state.providers[0].allowSubAgent).toBe(false);
  });
});

it("combines account, model, and effort changes from adjacent submitted turns", () => {
  const prior: TurnConfiguration = {
    providerKind: "codex", providerId: "work", accountLabel: "Work account", model: "gpt-5", effort: "low",
  };
  const next = { ...prior, providerId: "personal", accountLabel: "Personal account", model: "gpt-5-mini", effort: "high" };
  expect(configurationChanges(prior, next)).toEqual([
    "Work account → Personal account", "Model: gpt-5 → gpt-5-mini", "Thinking: Low → High",
  ]);
  expect(configurationChanges(prior, prior)).toEqual([]);
  expect(configurationChanges(undefined, prior)).toEqual([]);
  expect(configurationChanges(prior, undefined)).toEqual([]);
});

it("uses the first substantive topic in Polish or English", async () => {
  const { titleFromPrompt } = await import("./agentModel");
  expect(titleFromPrompt("Hej! Proszę napisz mi plan podróży do Gdańska")).toBe("plan podróży do Gdańska");
  expect(titleFromPrompt("Hello, can you help me with encrypted drafts? More details")).toBe("encrypted drafts");
  expect(titleFromPrompt("Hej!")).toBe("New chat");
});
