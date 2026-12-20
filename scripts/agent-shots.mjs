/**
 * Dev tooling: renders the Agent UI in Edge or Chrome with a fake Tauri backend (mock data) and saves screenshots.
 * Usage: node scripts/agent-shots.mjs [outDir]
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";

const PORT = Number(process.env.AGENT_SHOTS_PORT) || 14321;
const URL = `http://127.0.0.1:${PORT}/`;
const outDir = path.resolve(process.argv[2] || "agent-shots");
await mkdir(outDir, { recursive: true });

/** Runs in the page before the app loads: fake Tauri runtime plus fixtures. Unknown commands return null. */
function installMock({ appearance, ui }) {
  localStorage.setItem("xim3k-hub:app-updates", "off");
  localStorage.setItem("xim3k-hub:appearance", JSON.stringify(appearance));
  localStorage.setItem("xim3k-hub:agent-ui:v1", JSON.stringify(ui));
  window.isTauri = true;

  const now = Date.now();
  const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const ahead = (minutes) => new Date(now + minutes * 60_000).toISOString();
  const session = (id, projectId, providerInstanceId, title, status, minutes, extra = {}) =>
    ({ id, projectId, providerInstanceId, title, providerSessionId: null, createdAt: ago(minutes + 90), updatedAt: ago(minutes), status, model: null, effort: null, mode: "chat", parentSessionId: null, ...extra });
  const providers = [
    { id: "claude-1", kind: "claude", label: "Personal", profileDir: null, allowSubAgent: false, createdAt: ago(9000) },
    { id: "claude-2", kind: "claude", label: "Work", profileDir: "C:/Users/example/.xim3k/profiles/work", allowSubAgent: true, createdAt: ago(8000) },
    { id: "codex-1", kind: "codex", label: "Personal", profileDir: null, allowSubAgent: true, createdAt: ago(7000) },
    { id: "gemini-1", kind: "gemini", label: "Antigravity", profileDir: null, allowSubAgent: false, createdAt: ago(6000) },
  ];
  const sessions = [
    session("s-main", "p1", "claude-1", "Add usage limits to agent settings", "idle", 12, { effort: "high" }),
    session("s-child", "p1", "codex-1", "Write usage model unit tests", "idle", 14, { parentSessionId: "s-main" }),
    session("s-run", "p1", "claude-1", "Fix sidebar hover jitter", "running", 1),
    session("s-err", "p1", "gemini-1", "Investigate flaky webview smoke", "error", 95),
    session("s-old", "p1", "claude-2", "Refactor git status panel", "idle", 60 * 30),
    session("s-o1", "p2", "claude-1", "Spawn points for the obby", "idle", 60 * 5),
    session("s-o2", "p2", "codex-1", "Checkpoint DataStore saving", "idle", 60 * 50),
  ];
  const projects = [
    { id: "p1", name: "xim3k_hub", path: "C:/Users/example/Desktop/xim3k_hub", createdAt: ago(20000), sessions: sessions.filter((s) => s.projectId === "p1") },
    { id: "p2", name: "roblox-obby", path: "C:/Users/example/Games/roblox-obby", createdAt: ago(19000), sessions: sessions.filter((s) => s.projectId === "p2") },
  ];
  const tool = (n, name, input, state, output, extra = {}) =>
    ({ id: `tool:${n}`, role: "tool", text: "", createdAt: ago(20 - n), tool: { toolUseId: `t${n}`, name, input, state, output }, ...extra });
  const text = (id, role, body, minutes) => ({ id, role, text: body, createdAt: ago(minutes) });
  const transcripts = {
    "s-main": [
      text("m1", "user", "Add usage limits to the agent settings page. Show Session and Weekly bars per provider account, and a gauge in the composer.", 20),
      text("m2", "assistant", "I'll start by looking at how the settings sections are wired, then add a `ProviderUsage` model and the UI on top of it.", 19),
      tool(1, "Grep", { pattern: "SettingsSectionId", path: "src" }, "done", "src/AgentSettings.tsx:12\nsrc/Agent.tsx:9"),
      tool(2, "Read", { file_path: "src/AgentSettings.tsx" }, "done", "export type SettingsSectionId = ..."),
      tool(3, "Bash", { command: "cargo test usage:: --manifest-path src-tauri/Cargo.toml" }, "done", "running 6 tests\ntest usage::tests::parses_windows ... ok\ntest result: ok. 6 passed; 0 failed"),
      tool(4, "Edit", { file_path: "src/AgentUsage.tsx", old_string: "...", new_string: "..." }, "done", "The file src/AgentUsage.tsx has been updated."),
      tool(5, "Bash", { command: "npx vitest run src/agentUsageModel.test.ts" }, "error", "FAIL src/agentUsageModel.test.ts\nAssertionError: expected 'on' to be 'ahead'"),
      tool(6, "Sub-agent · Personal", { task: "Write unit tests for agentUsageModel: pace, reset formatting and window grouping." }, "done", "Added 14 tests covering paceOf, formatDuration and groupWindows. All pass.",
        { childSessionId: "s-child" }),
      text("m3", "assistant", "## Usage limits\n\nDone. Here is what changed:\n\n- **Model**: `ProviderUsage` with `windows` and `totals` in `src/agentModel.ts`\n- **Settings**: a Usage page with one card per account\n- **Composer**: a gauge showing the peak window, opening a popover\n\nSteps to verify:\n\n1. Open **Settings** and pick Usage\n2. Check the reset chips and the pace icon\n3. Run the tests:\n\n```bash\nnpm test\nnpx tsc -b\n```\n\nThe pace marker uses `paceOf` with five points of slack, see [the model](src/agentUsageModel.ts).", 11),
      text("m4", "user", "Looks great. Can you also warn when a window passes 80%?", 5),
      text("m5", "assistant", "Yes. `UsageBanner` already appears at 80% and goes critical at 95%, so nothing else is needed.", 4),
    ],
    "s-run": [
      text("r1", "user", "The session rows jitter when I hover them, the action buttons shift the time label.", 3),
      text("r2", "assistant", "Let me find the row styles first.", 2),
      tool(1, "Grep", { pattern: "agent-row-actions", path: "src" }, "done", "src/agent.css:210"),
      tool(2, "Read", { file_path: "src/agent.css" }, "started", null),
    ],
    "s-child": [
      text("c1", "user", "Write unit tests for agentUsageModel: pace, reset formatting and window grouping.", 16),
      text("c2", "assistant", "Added 14 tests covering paceOf, formatDuration and groupWindows. All pass.", 14),
    ],
    "s-err": [
      text("e1", "user", "Why does the webview smoke test fail every few runs?", 100),
      { id: "e2", role: "assistant", text: "Process exited with code 1: Gemini quota exceeded.", createdAt: ago(95), error: true },
    ],
  };
  const effortLevels = ["low", "medium", "high", "xhigh", "max"];
  const model = (id, name, description, supportsEffort = true) => ({ id, name, description, supportsEffort, effortLevels: supportsEffort ? effortLevels : [] });
  const models = {
    claude: [model("default", "Default (recommended)", "Opus 4.7 with 1M context for complex work"), model("opus", "Opus", "Most capable for complex work"),
      model("sonnet", "Sonnet", "Best for everyday tasks"), model("haiku", "Haiku", "Fastest for quick answers", false)],
    codex: [model("gpt-5.5", "GPT-5.5", "Frontier model for coding and agentic tasks"), model("gpt-5.5-mini", "GPT-5.5 mini", "Faster, lower cost")],
    gemini: [{ ...model("gemini-4-hydrogen", "Gemini 4 Hydrogen", "Thinking levels", true), effortLevels: ["low", "medium", "high", "xhigh"] }, model("gemini-3-flash", "Gemini 3 Flash", "Fast and cheap", false)],
  };
  const totals = (input, output, cacheRead, cacheWrite, costUsd, runs) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, costUsd, runs });
  const win = (id, kind, label, usedPercent, minutes) => ({ id, kind, label, usedPercent, resetsAt: ahead(minutes) });
  const usage = {
    "claude-1": { providerId: "claude-1", checkedAt: ago(1), plan: "Max 5x", windows: [win("session", "session", "Session", 34, 120), win("weekly", "weekly", "Weekly", 61, 60 * 52)], totals: totals(1_820_400, 412_900, 38_200_000, 2_100_000, 41.27, 63) },
    "claude-2": { providerId: "claude-2", checkedAt: ago(2), plan: "Pro", windows: [win("session", "session", "Session", 9, 230), win("weekly", "weekly", "Weekly", 18, 60 * 100)], totals: totals(210_000, 52_000, 3_400_000, 300_000, 5.1, 12) },
    "codex-1": { providerId: "codex-1", checkedAt: ago(1), plan: "Plus", windows: [win("5h", "session", "5-hour", 12, 200), win("weekly", "weekly", "Weekly", 40, 60 * 90)], totals: totals(940_000, 188_000, 9_000_000, 0, null, 31) },
    "gemini-1": { providerId: "gemini-1", checkedAt: ago(3), windows: [win("g5", "other", "Gemini \u00b7 5-hour", 1, 280), win("gw", "other", "Gemini \u00b7 Weekly", 10, 60 * 120)], totals: totals(120_000, 30_000, 0, 0, null, 7) },
  };
  for (const [id, reading] of Object.entries(usage)) {
    const session = sessions.find(item => item.providerInstanceId === id);
    if (!session) continue;
    const day = new Date(session.updatedAt).toISOString().slice(0, 10);
    reading.history = [{
      sessionId: session.id, model: "model-" + id, totals: reading.totals,
      days: { [day]: reading.totals },
    }];
  }
  const git = { isRepo: true, branch: "roblox-mcps", files: [
    { path: "src/AgentUsage.tsx", status: "M", staged: false }, { path: "src/agentUsageModel.ts", status: "A", staged: true },
    { path: "src/agent.css", status: "M", staged: false }, { path: "src-tauri/src/usage.rs", status: "?", staged: false }, { path: "docs/old-notes.md", status: "D", staged: false } ], error: "" };
  const diff = [
    "diff --git a/src/AgentUsage.tsx b/src/AgentUsage.tsx", "index 3f1c2a1..9b7e4d0 100644", "--- a/src/AgentUsage.tsx", "+++ b/src/AgentUsage.tsx",
    "@@ -81,9 +81,12 @@ export function AgentUsagePage({ store }: { store: AgentStore }) {",
    "   const { state, usage } = useSyncExternalStore(store.subscribe, store.getSnapshot);",
    "-  const [busy, setBusy] = useState(false);", "+  const [busy, setBusy] = useState(false);", "+  const [error, setError] = useState(\"\");",
    "   const refresh = () => { setBusy(true); void store.refreshUsage().finally(() => setBusy(false)); };",
    "-  useEffect(refresh, []);", "+  useEffect(refresh, [store]);", "   return (", "     <section className=\"agent-usage-page\" aria-label=\"Usage\">",
    "+      {error && <p role=\"alert\">{error}</p>}", "       <header className=\"agent-usage-head\">",
    "diff --git a/src/agent.css b/src/agent.css", "--- a/src/agent.css", "+++ b/src/agent.css",
    "@@ -210,6 +210,7 @@ .agent-row-actions {", "   display: flex;", "   gap: 2px;", "+  position: absolute;", "   opacity: 0;", "   transition: opacity 120ms;" ].join("\n");

  let sequence = 0;
  const restored = new Set();
  const callbacks = new Map();
  const listeners = new Map();
  window.mockVaultDrop = (x, y, paths) => {
    const id = listeners.get("tauri://drag-drop");
    if (!id) throw new Error("Missing native drop listener");
    callbacks.get(id)?.({ payload: { paths, position: { x, y } } });
  };
  const dashboard = { catalog: [], preferences: { autoUpdate: false }, runtime: { ready: true, nodeVersion: "v22" }, activity: [], busy: [] };
  const skillJobs = new Map();
  window.finishMockSkillPick = () => {
    for (const [jobId, progress] of skillJobs) {
      if (progress.status !== "running") continue;
      const result = { ...progress, status: "done", done: 2, selected: [...progress.selected, "notes/architecture.md"] };
      skillJobs.set(jobId, result);
      callbacks.get(listeners.get("agent-skill-suggest"))?.({ payload: result });
    }
  };
  let projectSettings = {
    orchestrator: { prompt: "Follow existing codebase conventions and keep changes minimal.", providerId: "claude-1", model: "default", effort: "high" },
    vaults: [{ path: "C:/Users/example/Vaults/engineering", label: "engineering", selected: ["skills/"] }],
  };
  const handlers = {
    get_dashboard: () => dashboard, get_mcp_usage: () => [], agent_state: () => ({ projects, providers }),
    agent_get_session: ({ id }) => ({ session: sessions.find((s) => s.id === id), messages: restored.has(id) ? [] : transcripts[id] ?? [] }),
    agent_models: ({ providerInstanceId }) => ({ models: models[providers.find((p) => p.id === providerInstanceId)?.kind] ?? [], error: "" }),
    agent_meter: ({ sessionId }) => {
      const row = (id, providerId, providerKind, model, totals) =>
        ({ sessionId: id, title: sessions.find((session) => session.id === id).title, providerId, providerKind, model, totals });
      const project = [
        row("s-main", "claude-1", "claude", "claude-sonnet-4-6", totals(7000, 3400, 1500, 500, 0.08, 1)),
        row("s-child", "codex-1", "codex", "gpt-5.3-codex", { ...totals(2400, 200, 200, 0, 0.007, 1), estimatedCost: true }),
      ];
      return { chat: project.filter((row) => row.sessionId === sessionId), project,
        active: sessionId === "s-main", rate: { mid: 3.8, effectiveDate: "2026-12-11" },
        pricingPath: "C:/Users/example/AppData/Roaming/xim3k-hub/agent/pricing.json" };
    },
    agent_usage: ({ providerId }) => Object.values(usage).filter((u) => !providerId || u.providerId === providerId),
    agent_git_status: () => git, agent_git_diff: ({ path }) => ({ diff: path && !path.includes("AgentUsage") ? "" : diff, truncated: false, error: "" }),
    agent_drafts: () => ({}), agent_save_drafts: () => null,
    agent_remove_provider: ({ id }) => {
      const index = providers.findIndex(p => p.id === id);
      if (index < 0) throw new Error("Missing provider");
      providers.splice(index, 1);
    },
    agent_sign_in: () => ({ attemptId: "fixture", kind: "claude", state: "pending" }),
    agent_sign_in_status: () => null,
    agent_sign_in_close: () => null,
    agent_provider_update_status: ({ kind }) => ({
      installed: kind === "codex" ? "0.171.0" : null,
      available: kind === "codex" ? "0.177.3" : null,
      canUpdate: kind === "codex",
      outdated: kind === "codex",
      instructions: true,
    }),
    agent_api_models: () => ["alpha-chat", "beta-reasoning"],
    agent_provider_kinds: () => [
      { kind: "claude", label: "Claude", installed: true },
      { kind: "codex", label: "ChatGPT", installed: true },
      { kind: "gemini", label: "Antigravity", installed: true },
      { kind: "cursor", label: "Cursor", installed: false },
    ],
    agent_provider_status: ({ id }) => id === "codex-1"
      ? { installed: true, version: "codex-cli 0.167.0", error: null, latest: "0.177.3", outdated: true }
      : { installed: true, version: "2.1.0", error: null, latest: "2.1.0", outdated: false },
    agent_project_settings: () => projectSettings,
    agent_set_project_settings: ({ settings }) => (projectSettings = settings),
    agent_default_orchestrator_rules: () => "Keep edits scoped and run tests before reporting.",
    agent_pick_folder: () => "C:/Users/example/Vaults/reference",
    agent_register_skill_vault: () => null,
    agent_suggest_skills: () => {
      const jobId = crypto.randomUUID();
      skillJobs.set(jobId, { jobId, status: "running", phase: "ai", done: 1, total: 2, selected: ["skills/review.md"] });
      return { jobId };
    },
    agent_skill_suggest_status: ({ jobId }) => skillJobs.get(jobId),
    agent_cancel_skill_suggest: ({ jobId }) => {
      const progress = skillJobs.get(jobId);
      if (progress?.status === "running") skillJobs.set(jobId, { ...progress, status: "cancelled" });
    },
    agent_scan_vault: ({ path }) => path.endsWith("readme.md") ? Promise.reject(new Error("Choose a folder.")) : ({
      notes: [
        { path: "skills/review.md", title: "Code Review", description: "Check diffs carefully" },
        { path: "notes/architecture.md", title: "Architecture", description: "System overview" },
      ],
      truncated: false,
    }),
    "plugin:agent-checkpoints|revert": ({ sessionId }) => { restored.add(sessionId); },
    "plugin:agent-checkpoints|list": ({ sessionId }) => restored.has(sessionId) ? [] : [
      { messageId: "m1", prompt: "Add usage limits to agent settings", hasDiff: true },
      { messageId: "m4", prompt: "Warn when a window passes 80%", hasDiff: true },
    ],
    "plugin:agent-checkpoints|diff": () => ({
      files: "M src/AgentSettings.tsx\nM src/AgentUsage.tsx",
      patch: "@@ -1,2 +1,3 @@\n-export type SettingsSectionId = OldSettings;\n+export type SettingsSectionId = ...\n",
    }),
    "plugin:window|show": () => null,
    restore_app_update: () => null, "plugin:event|unlisten": () => null, "plugin:window|is_focused": () => true, "plugin:window|is_maximized": () => false, "plugin:event|listen": ({ event, handler }) => { listeners.set(event, handler); return ++sequence; },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {}, registerListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback(callback) { const id = ++sequence; callbacks.set(id, callback); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    convertFileSrc: (file) => file,
    async invoke(command, args = {}) {
      const handler = handlers[command];
      if (handler) return handler(args);
      console.log(`[mock] unhandled invoke: ${command}`);
      return null;
    },
  };
}

const base = { theme: "dark", motion: "reduced" };
const light = { theme: "light" };
const narrow = { width: 1100, height: 760 };

async function openSession(client, title) {
  await client.getByRole("button", { name: "xim3k_hub", exact: true }).click();
  await client.getByText(title, { exact: true }).filter({ visible: true }).first().click();
  await client.getByRole("heading", { name: title, exact: true }).waitFor();
}

async function openSettings(client, tab) {
  await client.getByRole("button", { name: tab === "Providers" ? "Add provider" : tab, exact: true }).first().click();
  const dialog = client.getByRole("dialog", { name: /^Settings/ });
  await dialog.getByRole("tab", { name: tab, exact: true, selected: true }).waitFor();
  return dialog;
}

const overflow = (client) => client.locator('#export-menu-button:visible, #header-menu-button:visible');

async function chooseProjectAction(client, name) {
  await overflow(client).click();
  await client.getByRole("menuitem", { name, exact: true }).click();
}

async function openProjectDialog(client, name) {
  if (name === "Project settings") await client.getByRole("button", { name, exact: true }).click();
  else await chooseProjectAction(client, name);
  return client.getByRole("dialog", { name, exact: true });
}

const existing = (client) => openSession(client, "Add usage limits to agent settings");
const shots = [
  ["chat-empty-dark", {}, async (client, page) => {
    await page.waitForTimeout(2500);
    if (await client.getByText("Every AI for Everyone").count()) throw new Error("The LibreChat footer text is still shown.");
  }],
  ["chat-dark", {}, existing],
  ["chat-light", light, existing],
  ["chat-dark-1100", {}, existing, narrow],
  ["hydrogen-thinking", {}, async (client) => {
    await openSession(client, "Investigate flaky webview smoke");
    const control = client.getByRole("button", { name: /thinking|reasoning|effort/i }).first();
    await control.waitFor({ timeout: 8000 });
    await control.click();
    await client.getByRole("dialog").first().waitFor({ timeout: 5000 });
    const levels = client.getByRole("radio");
    const names = await levels.evaluateAll((items) => items.map((item) => item.getAttribute("aria-label")));
    if (names.join() !== "Low,Medium,High,Extra High" || names[0] !== "Low") throw new Error("Unexpected thinking levels: " + names.join(", "));
    await levels.last().click();
  }],
  ["header-session-buttons", {}, async (client, page) => {
    await openSession(client, "Fix sidebar hover jitter");
    await page.waitForTimeout(3000);
    const count = await client.locator('[data-testid="header-background-tasks-button"]').count();
    if (count !== 1) throw new Error("Expected one session toggle in the header, found " + count + ".");
  }],
  ["model-picker-open", {}, async (client) => {
    await client.getByRole("button", { name: "Select a model", exact: true }).click();
  }],
  ["provider-remove", {}, async (client) => {
    const dialog = await openSettings(client, "Providers");
    const remove = dialog.getByRole("button", { name: "Remove Antigravity" });
    await remove.click();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await remove.click();
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await remove.waitFor({ state: "detached" });
  }],
  ["provider-accounts", {}, async (client) => {
    const dialog = await openSettings(client, "Providers");
    for (const name of ["OpenAI", "Claude", "Grok", "Antigravity"]) {
      await dialog.getByRole("button", { name: new RegExp("^" + name + " (Sign in|Requires)") }).waitFor();
    }
    for (const name of ["Project", "Checkpoints", "Activity", "Account"]) {
      if (await dialog.getByRole("tab", { name, exact: true }).count()) {
        throw new Error(`The ${name} tab still appears in Settings.`);
      }
    }
  }],
  ...[["dark", {}], ["light", light]].flatMap(([theme, patch]) => [
    [`project-menu-${theme}`, patch, async (client) => {
      await existing(client);
      await client.getByRole("button", { name: "Project settings", exact: true }).waitFor();
      await overflow(client).click();
      if (await client.getByRole("menuitem", { name: "Project settings", exact: true }).count()) {
        throw new Error("Project settings still appears in the overflow menu.");
      }
      for (const name of ["Checkpoints", "Project activity"]) {
        await client.getByRole("menuitem", { name, exact: true }).waitFor();
      }
    }],
    [`project-usage-${theme}`, patch, async (client) => {
      await existing(client);
      await client.getByRole("button", { name: "Project settings", exact: true }).waitFor();
      await client.getByRole("button", { name: "Token and cost usage", exact: true }).click();
      const meter = client.getByRole("dialog", { name: "Token and cost usage" });
      await meter.getByRole("button", { name: "Whole project" }).click();
      await meter.getByText("Write usage model unit tests").waitFor();
    }],
    [`project-settings-${theme}`, patch, async (client, page) => {
      await existing(client);
      const dialog = await openProjectDialog(client, "Project settings");
      const prompt = dialog.getByLabel("Project prompt");
      await prompt.waitFor();
      await prompt.fill("An unsaved draft");
      page.once("dialog", async (confirmation) => {
        if (confirmation.type() === "confirm") await confirmation.dismiss();
      });
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      if (await prompt.inputValue() !== "An unsaved draft") throw new Error("The project draft was lost.");
      await prompt.fill("Follow existing codebase conventions and keep changes minimal.");
      await dialog.getByRole("group", { name: "Add vault" }).waitFor();
      await dialog.getByRole("region", { name: "Orchestrator skills" }).getByText("skills", { exact: true }).waitFor();
    }],
    [`project-model-${theme}`, patch, async (client) => {
      await existing(client);
      const dialog = await openProjectDialog(client, "Project settings");
      await dialog.getByRole("button", { name: "Select a model" }).press("Enter");
      const option = client.getByRole("menuitemradio", { name: "Haiku", exact: true }).first();
      await option.waitFor();
      await option.click();
      await dialog.getByRole("button", { name: "Select a model" }).click();
      await option.waitFor();
    }],
    ...["running", "result"].map((state) => [`skill-picking-${state}-${theme}`, patch, async (client, page) => {
      await existing(client);
      const dialog = await openProjectDialog(client, "Project settings");
      await dialog.getByRole("button", { name: "Browse" }).click();
      const vault = dialog.getByRole("region", { name: "reference" });
      const skills = vault.getByRole("region", { name: "Orchestrator skills" });
      await vault.getByText("Picking skills · 1/2").waitFor();
      await skills.getByText("Code Review").waitFor();
      if (state === "result") {
        await page.evaluate(() => window.finishMockSkillPick());
        await skills.getByText("Architecture").waitFor();
        await vault.getByRole("button", { name: "Undo last auto-pick" }).waitFor();
      }
      await vault.scrollIntoViewIfNeeded();
    }]),
    [`project-skills-${theme}`, patch, async (client, page) => {
      await existing(client);
      const dialog = await openProjectDialog(client, "Project settings");
      const notes = dialog.getByRole("region", { name: "Vault notes" }).first();
      const skills = dialog.getByRole("region", { name: "Orchestrator skills" }).first();
      await notes.getByText("notes", { exact: true }).click();
      await notes.getByRole("button", { name: "Add Architecture" }).press("Enter");
      await skills.getByText("Architecture").waitFor();
      await skills.getByRole("button", { name: "Remove skill Architecture" }).click();
      await notes.getByText("Architecture").dragTo(skills);
      await skills.getByText("Architecture").waitFor();
      await skills.getByText("Architecture").dragTo(notes);
      await skills.getByText("Architecture").waitFor({ state: "hidden" });
      await notes.getByText("notes", { exact: true }).dragTo(skills);
      await skills.getByText("notes", { exact: true }).waitFor();
      const zone = dialog.getByRole("group", { name: "Add vault" });
      await zone.scrollIntoViewIfNeeded();
      const box = await zone.boundingBox();
      await page.evaluate(({ x, y }) => {
        window.mockVaultDrop(x, y, ["C:/Users/example/Vaults/research", "C:/Users/example/readme.md"]);
      }, { x: box.x + 10, y: box.y + 10 });
      await dialog.getByRole("region", { name: "research" }).waitFor();
      if (await dialog.getByRole("region", { name: "readme.md" }).count()) throw new Error("Dropped file was accepted");
      const browse = zone.getByRole("button", { name: "Browse" });
      await browse.click();
      const reference = dialog.getByRole("region", { name: "reference" });
      const referenceSkills = reference.getByRole("region", { name: "Orchestrator skills" });
      await referenceSkills.getByText("Code Review").waitFor();
      await reference.getByText("notes", { exact: true }).click();
      await reference.getByRole("button", { name: "Add Architecture" }).click();
      await reference.getByRole("button", { name: "Cancel skill picking" }).click();
      await reference.getByRole("button", { name: "Undo last auto-pick" }).click();
      await referenceSkills.getByText("Code Review").waitFor({ state: "hidden" });
      await referenceSkills.getByText("Architecture").waitFor();
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await dialog.getByText("Settings saved", { exact: true }).waitFor();
      await dialog.getByText("Choose a folder.", { exact: true }).waitFor({ state: "hidden" });
      await zone.scrollIntoViewIfNeeded();
    }],
    [`settings-usage-${theme}`, patch, async (client) => {
      const dialog = await openSettings(client, "Usage");
      await dialog.getByText("Daily processed tokens").first().waitFor();
      await dialog.getByRole("cell", { name: "model-claude-1" }).waitFor();
      await dialog.getByRole("button", { name: "Day", exact: true }).click();
      await dialog.getByRole("cell", { name: /^20\d\d-/ }).first().waitFor();
      await dialog.getByRole("button", { name: "Model", exact: true }).click();
    }],
    [`project-activity-${theme}`, patch, async (client, page) => {
      await existing(client);
      await chooseProjectAction(client, "Project activity");
      const graph = page.getByRole("dialog", { name: "Project activity" });
      await graph.getByRole("region", { name: "Agent graph" }).waitFor();
    }],
    [`provider-cards-${theme}`, patch, async (client) => {
      const dialog = await openSettings(client, "Providers");
      await dialog.getByText("Available 0.177.3", { exact: false }).waitFor();
      const warnings = await dialog.getByText("Update available", { exact: false }).count();
      if (warnings !== 1) throw new Error("Expected exactly one outdated-CLI warning, found " + warnings + ".");
      await dialog.getByRole("button", { name: "Custom endpoint" }).waitFor();
    }],
    [`provider-login-${theme}`, patch, async (client) => {
      const dialog = await openSettings(client, "Providers");
      await dialog.getByRole("button", { name: /Claude Sign in with browser/ }).click();
      await dialog.getByLabel("Account name").waitFor();
    }],
    [`provider-api-${theme}`, patch, async (client) => {
      const dialog = await openSettings(client, "Providers");
      await dialog.getByRole("button", { name: "Custom endpoint" }).click();
      await dialog.getByLabel("Account name").fill("Example");
      await dialog.getByLabel("Base URL").fill("https://example.com/v1");
      await dialog.getByLabel("API key", { exact: true }).fill("test-only");
      await dialog.getByRole("button", { name: "Detect models" }).click();
      await dialog.getByRole("button", { name: "Save account" }).waitFor();
      if (!(await dialog.getByLabel("Model IDs").inputValue()).includes("beta-reasoning")) throw new Error("Missing model");
    }],
    [`project-checkpoints-${theme}`, patch, async (client) => {
      await existing(client);
      const dialog = await openProjectDialog(client, "Checkpoints");
      await dialog.getByText("Add usage limits to agent settings", { exact: true }).waitFor();
      await dialog.getByRole("button", { name: "View diff" }).first().click();
      await dialog.getByRole("heading", { name: "Changed files" }).waitFor();
    }],
  ]),
  ["project-new-mobile", {}, async (client, page) => {
    await client.getByRole("button", { name: "xim3k_hub", exact: true }).click();
    await client.getByRole("link", { name: /New chat in xim3k_hub/i }).click();
    await page.setViewportSize({ width: 680, height: 900 });
    await client.getByTestId("header-overflow-menu").waitFor();
    const dialog = await openProjectDialog(client, "Checkpoints");
    await dialog.getByText("Open a chat.").waitFor();
  }],
  ["project-revert", {}, async (client) => {
    await existing(client);
    const dialog = await openProjectDialog(client, "Checkpoints");
    await dialog.getByRole("button", { name: "Revert to before" }).first().click();
    await dialog.getByRole("button", { name: "Revert", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await client.getByRole("textbox", { name: "Message input" }).waitFor();
    const reopened = await openProjectDialog(client, "Checkpoints");
    await reopened.getByText("No checkpoints yet.").waitFor();
  }],
  ["back-to-hub", {}, async (client, page) => {
    await client.getByRole("button", { name: "Back to hub" }).first().click();
    await page.locator('iframe[title="LibreChat"]').waitFor({ state: "detached" });
  }],
];

const browserPath = [path.join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
  path.join(process.env.ProgramFiles || "C:/Program Files", "Microsoft/Edge/Application/msedge.exe"),
  path.join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe")].find(existsSync);
if (!browserPath) throw new Error("Install Microsoft Edge or Google Chrome.");

const vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], { stdio: "ignore" });
let browser;
const problems = new Set();
try {
  for (let i = 0; ; i++) {
    if (await fetch(URL).then((r) => r.ok, () => false)) break;
    if (i > 100) throw new Error("Vite did not start");
    await new Promise((r) => setTimeout(r, 200));
  }
  browser = await chromium.launch({ executablePath: browserPath, headless: true });
  for (const [name, patch, steps, viewport = { width: 1440, height: 900 }] of shots) {
    if (process.env.AGENT_SHOTS_ONLY && !new RegExp(process.env.AGENT_SHOTS_ONLY).test(name)) continue;
    const context = await browser.newContext({ viewport, colorScheme: patch.theme === "light" ? "light" : "dark", deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.on("pageerror", (e) => problems.add(`${name}: ${e.message}`));
    page.on("console", (m) => { if (m.type() === "error" || m.text().startsWith("[mock]")) problems.add(`${name}: ${m.text()}`); });
    await page.addInitScript(installMock, { appearance: { ...base, ...patch }, ui: {} });
    await page.goto(URL);
    await page.getByRole("button", { name: "Agent" }).first().click();
    const client = page.frameLocator('iframe[title="LibreChat"]');
    await client.getByRole("textbox", { name: "Message input" }).waitFor();
    await page.locator('iframe[data-ready="true"]').waitFor();
    const frameBox = await page.locator('iframe[title="LibreChat"]').boundingBox();
    if (!frameBox || frameBox.height < viewport.height - 60) throw new Error("Agents does not fill the hub window");
    await page.waitForTimeout(450);
    try { await steps?.(client, page); }
    catch (error) {
      console.error(await client.locator("body").ariaSnapshot());
      if (problems.size) console.error([...problems].join("\n"));
      throw error;
    }
    await page.screenshot({ animations: "disabled", path: path.join(outDir, `${name}.png`) });
    console.log(path.join(outDir, `${name}.png`));
    await context.close();
  }
} finally {
  await browser?.close();
  spawnSync("taskkill", ["/PID", String(vite.pid), "/T", "/F"], { stdio: "ignore" });
}
if (problems.size) console.log(`\nConsole problems:\n${[...problems].join("\n")}`);
