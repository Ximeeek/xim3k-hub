/**
 * Dev tooling: renders the Agent UI in plain Edge with a fake Tauri backend (mock data) and saves screenshots.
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
    gemini: [model("gemini-3-pro", "Gemini 3 Pro", "Best for hard problems", false), model("gemini-3-flash", "Gemini 3 Flash", "Fast and cheap", false)],
  };
  const totals = (input, output, cacheRead, cacheWrite, costUsd, runs) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, costUsd, runs });
  const win = (id, kind, label, usedPercent, minutes) => ({ id, kind, label, usedPercent, resetsAt: ahead(minutes) });
  const usage = {
    "claude-1": { providerId: "claude-1", checkedAt: ago(1), plan: "Max 5x", windows: [win("session", "session", "Session", 34, 120), win("weekly", "weekly", "Weekly", 61, 60 * 52)], totals: totals(1_820_400, 412_900, 38_200_000, 2_100_000, 41.27, 63) },
    "claude-2": { providerId: "claude-2", checkedAt: ago(2), plan: "Pro", windows: [win("session", "session", "Session", 9, 230), win("weekly", "weekly", "Weekly", 18, 60 * 100)], totals: totals(210_000, 52_000, 3_400_000, 300_000, 5.1, 12) },
    "codex-1": { providerId: "codex-1", checkedAt: ago(1), plan: "Plus", windows: [win("5h", "session", "5-hour", 12, 200), win("weekly", "weekly", "Weekly", 40, 60 * 90)], totals: totals(940_000, 188_000, 9_000_000, 0, null, 31) },
    "gemini-1": { providerId: "gemini-1", checkedAt: ago(3), windows: [win("g5", "other", "Gemini \u00b7 5-hour", 1, 280), win("gw", "other", "Gemini \u00b7 Weekly", 10, 60 * 120)], totals: totals(120_000, 30_000, 0, 0, null, 7) },
  };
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
  const callbacks = new Map();
  const dashboard = { catalog: [], preferences: { autoUpdate: false }, runtime: { ready: true, nodeVersion: "v22" }, activity: [], busy: [] };
  const handlers = {
    get_dashboard: () => dashboard, get_mcp_usage: () => [], agent_state: () => ({ projects, providers }),
    agent_get_session: ({ id }) => ({ session: sessions.find((s) => s.id === id), messages: transcripts[id] ?? [] }),
    agent_models: ({ providerInstanceId }) => ({ models: models[providers.find((p) => p.id === providerInstanceId)?.kind] ?? [], error: "" }),
    agent_usage: ({ providerId }) => Object.values(usage).filter((u) => !providerId || u.providerId === providerId),
    agent_git_status: () => git, agent_git_diff: ({ path }) => ({ diff: path && !path.includes("AgentUsage") ? "" : diff, truncated: false, error: "" }),
    agent_provider_status: () => ({ installed: true, version: "2.1.0", error: null }),
    restore_app_update: () => null, "plugin:event|unlisten": () => null, "plugin:window|is_focused": () => true, "plugin:window|is_maximized": () => false, "plugin:event|listen": () => ++sequence,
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

const existing = (client) => openSession(client, "Add usage limits to agent settings");
const shots = [
  ["chat-empty-dark", {}],
  ["chat-dark", {}, existing],
  ["chat-light", light, existing],
  ["chat-dark-1100", {}, existing, narrow],
  ["model-picker-open", {}, async (client) => {
    await client.getByRole("button", { name: "Select a model", exact: true }).click();
  }],
  ["provider-accounts", {}, async (_client, page) => {
    await page.getByRole("button", { name: "Provider accounts", exact: true }).click();
    await page.getByRole("dialog", { name: "Providers", exact: true }).waitFor();
  }],
];

const edge = [path.join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
  path.join(process.env.ProgramFiles || "C:/Program Files", "Microsoft/Edge/Application/msedge.exe")].find(existsSync);
if (!edge) throw new Error("Microsoft Edge not found");

const vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], { stdio: "ignore" });
let browser;
const problems = new Set();
try {
  for (let i = 0; ; i++) {
    if (await fetch(URL).then((r) => r.ok, () => false)) break;
    if (i > 100) throw new Error("Vite did not start");
    await new Promise((r) => setTimeout(r, 200));
  }
  browser = await chromium.launch({ executablePath: edge, headless: true });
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
    await steps?.(client, page);
    await page.screenshot({ path: path.join(outDir, `${name}.png`) });
    console.log(path.join(outDir, `${name}.png`));
    await context.close();
  }
} finally {
  await browser?.close();
  spawnSync("taskkill", ["/PID", String(vite.pid), "/T", "/F"], { stdio: "ignore" });
}
if (problems.size) console.log(`\nConsole problems:\n${[...problems].join("\n")}`);
