import { describe, expect, it, vi } from "vitest";
import type { ProjectSettings, VaultNote } from "./agentModel";
import { AgentStore } from "./agentStore";
import { chatSessionId, settingsProjectId } from "./librechatSettingsContext";
import { buildVaultTree, mergeSkillSuggestions, selectAll, selectionStates, serializeSelected, settingsDirty, toggleSelection } from "./projectSettingsModel";

const note = (path: string, title: string): VaultNote => ({ path, title, description: "" });
const notes = [
  note("skills/review/check.md", "Check"),
  note("skills/review/report.md", "Report"),
  note("skills/quick.md", "Quick"),
  note("skills-other/reference.md", "Reference"),
  note("welcome.md", "Welcome"),
];
const tree = buildVaultTree(notes);
const settings: ProjectSettings = {
  orchestrator: { prompt: "Follow project conventions", providerId: null, model: null, effort: null },
  vaults: [{ path: "/vault", label: "Notes", selected: ["skills/", "welcome.md"] }],
};

describe("project settings model", () => {
  it("builds a tree from every note path and selects top-level folders as prefixes", () => {
    expect(tree.folders.find(({ path }) => path === "skills/")).toMatchObject({
      notes: [notes[2]], folders: [{ path: "skills/review/", notes: notes.slice(0, 2) }],
    });
    expect(tree.notes).toEqual([notes[4]]);
    expect(selectAll(tree)).toEqual(["skills/", "skills-other/", "welcome.md"]);
  });

  it("shows checked, mixed and unchecked folders and preserves sibling selections", () => {
    const selected = toggleSelection(tree, ["skills/", "welcome.md"], notes[0].path, false);
    expect(selected).toEqual(["skills/quick.md", "skills/review/report.md", "welcome.md"]);
    const states = selectionStates(tree, new Set(selected));
    expect(states.get("skills/")).toBe("mixed");
    expect(states.get("skills/review/")).toBe("mixed");
    expect(states.get("skills-other/")).toBe(false);
    expect(states.get("welcome.md")).toBe(true);
    expect(states.get(notes[0].path)).toBe(false);
    const wholeFolder = toggleSelection(tree, selected, "skills/review/", true);
    expect(wholeFolder).toEqual(["skills/quick.md", "skills/review/", "welcome.md"]);
    expect(selectionStates(tree, new Set(wholeFolder)).get("skills/")).toBe(true);
  });

  it("retains sibling folder prefixes when splitting an inherited selection", () => {
    const extra = note("skills/write/guide.md", "Guide");
    expect(toggleSelection(buildVaultTree([...notes, extra]), ["skills/", "unseen.md"], "skills/review/", false))
      .toEqual(["skills/quick.md", "skills/write/", "unseen.md"]);
  });

  it("deduplicates selections without conflating similarly named folders", () => {
    expect(serializeSelected(["missing.md", "skills/", "skills/review/", notes[0].path, "skills/", notes[3].path]))
      .toEqual(["missing.md", "skills-other/reference.md", "skills/"]);
  });

  it("detects edits to prompts and vaults while ignoring redundant selection ordering", () => {
    const draft = structuredClone(settings);
    draft.vaults[0].selected = ["welcome.md", notes[0].path, "skills/"];
    expect(settingsDirty(settings, draft)).toBe(false);
    draft.orchestrator.prompt += " ";
    expect(settingsDirty(settings, draft)).toBe(true);
    draft.orchestrator.prompt = settings.orchestrator.prompt;
    draft.vaults[0].selected = ["skills/"];
    expect(settingsDirty(settings, draft)).toBe(true);
    draft.vaults = [];
    expect(settingsDirty(settings, draft)).toBe(true);
  });
});

describe("project settings transport", () => {
  it("uses the Tauri command and camel-case arguments for each operation", async () => {
    const scan = { notes, truncated: true };
    const call = vi.fn()
      .mockResolvedValueOnce(settings)
      .mockResolvedValueOnce(settings)
      .mockResolvedValueOnce("/vault")
      .mockResolvedValueOnce(scan)
      .mockResolvedValueOnce("Built-in rules");
    const store = new AgentStore({ call, listen: vi.fn(), usage: vi.fn(), listenUsage: vi.fn() });

    await expect(store.projectSettings("p")).resolves.toEqual(settings);
    await expect(store.setProjectSettings("p", settings)).resolves.toEqual(settings);
    await expect(store.pickVaultFolder()).resolves.toBe("/vault");
    await expect(store.scanVault("/vault")).resolves.toEqual(scan);
    await expect(store.defaultOrchestratorRules()).resolves.toBe("Built-in rules");
    expect(call.mock.calls).toEqual([
      ["agent_project_settings", { projectId: "p" }],
      ["agent_set_project_settings", { projectId: "p", settings }],
      ["agent_pick_folder"],
      ["agent_scan_vault", { path: "/vault" }],
      ["agent_default_orchestrator_rules"],
    ]);
  });

  it("propagates a failed save so the dialog can keep the draft and report the error", async () => {
    const call = vi.fn().mockRejectedValue(new Error("Cannot save settings"));
    const store = new AgentStore({ call, listen: vi.fn(), usage: vi.fn(), listenUsage: vi.fn() });
    await expect(store.setProjectSettings("p", settings)).rejects.toThrow("Cannot save settings");
    expect(store.getSnapshot().error).toBe("");
  });
});

describe("project & session location resolution", () => {
  it("extracts chat session ids from path or query while ignoring new chats", () => {
    expect(chatSessionId({ pathname: "/librechat/c/s-1", search: "" })).toBe("s-1");
    expect(chatSessionId({ pathname: "/librechat/c/new", search: "" })).toBe("");
    expect(chatSessionId({ pathname: "/librechat/index.html", search: "?conversation=s%2D2" })).toBe("s-2");
    expect(chatSessionId(undefined)).toBe("");
  });

  it("resolves project ids from open chat sessions or falls back safely", async () => {
    const call = vi.fn().mockResolvedValue({
      projects: [{
        id: "p1", name: "Example", path: "C:/Users/example/project", createdAt: 1,
        sessions: [{ id: "s-1", projectId: "p1", providerInstanceId: "claude-1", title: "Chat",
          providerSessionId: null, createdAt: 1, updatedAt: 1,
          status: "idle", model: null, effort: null, mode: "chat", parentSessionId: null }],
      }],
      providers: [],
    });
    const store = new AgentStore({ call, listen: vi.fn(), usage: vi.fn(), listenUsage: vi.fn() });
    await store.load();
    await expect(settingsProjectId(store, null, { pathname: "/librechat/c/s-1", search: "", origin: "http://127.0.0.1" })).resolves.toBe("p1");
    await expect(settingsProjectId(store, null, { pathname: "/librechat/c/new", search: "", origin: "http://127.0.0.1" })).resolves.toBe("");
  });
});

it("adds only fresh suggestions without changing manual selections or exclusions", () => {
  const manual = ["skills/", "notes/manual.md"];
  const excluded = new Set(["personal/", "notes/rejected.md"]);
  const result = mergeSkillSuggestions(manual,
    ["skills/review.md", "notes/manual.md", "personal/entry.md", "notes/rejected.md", "new.md", "new.md"], excluded);
  expect(result).toEqual({ selected: [...manual, "new.md"], added: ["new.md"] });
  expect(result.selected.filter((entry) => !result.added.includes(entry))).toEqual(manual);
});
