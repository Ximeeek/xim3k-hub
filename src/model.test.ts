import { describe, it, expect } from "vitest";
import {
  CATALOG,
  selectCatalog,
  categoryCatalog,
  isSystemSource,
  systemStatusLabel,
  isBusy,
  PREVIEW,
  niceDate,
  clientConfigToml,
  allowedEnvKey,
  aiClientStatus,
  sortAiClients,
  clientConfigVscode,
} from "./model";
import type { AiClient } from "./model";

const clientFixture: AiClient = {
  id: "codex",
  name: "Codex",
  description: "Shared configuration",
  surfaces: ["CLI", "IDE", "Desktop"],
  detected: true,
  evidence: ["Configuration exists"],
  configPath: "C:\\example\\.codex\\config.toml",
  format: "TOML",
  docsUrl: "",
  restartHint: "Restart the client.",
  added: ["xim3k-reddit"],
  connected: [],
  conflicts: [],
  problem: null,
  canConnect: true,
  undoAvailable: false,
  lastConnectedAt: null,
};
describe("catalog navigation", () => {
  it("only surfaces the nine admitted owned repositories plus the Roblox Studio system source", () => {
    expect(CATALOG).toHaveLength(10);
    const hacking = categoryCatalog(CATALOG, "catalog");
    expect(hacking).toHaveLength(9);
    expect(
      hacking.every((m) =>
        m.repository.startsWith("https://github.com/Ximeeek/"),
      ),
    ).toBe(true);
  });
  it("keeps Hacking and Roblox libraries separate while Installed lists both", () => {
    const catalog = CATALOG.map((m) => ({ ...m, installed: true }));
    expect(selectCatalog(catalog, "roblox", "all", "").map((m) => m.id)).toEqual(["roblox-studio"]);
    expect(selectCatalog(catalog, "catalog", "all", "").map((m) => m.id)).not.toContain("roblox-studio");
    expect(selectCatalog(catalog, "roblox", "all", "reddit")).toEqual([]);
    expect(selectCatalog(catalog, "catalog", "all", "Roblox")).toEqual([]);
    expect(selectCatalog(catalog, "installed", "all", "")).toHaveLength(10);
    expect(categoryCatalog(catalog, "catalog")).toHaveLength(9);
    expect(categoryCatalog(catalog, "roblox")).toHaveLength(1);
    expect(categoryCatalog([], "roblox")).toEqual([]);
  });
  it("treats Roblox Studio as a never-simulated system source", () => {
    const studio = CATALOG.find((m) => m.id === "roblox-studio")!;
    expect(isSystemSource(studio)).toBe(true);
    expect(isSystemSource(CATALOG[0])).toBe(false);
    expect(studio.installed).toBe(false);
    expect(systemStatusLabel(studio)).toBe("Roblox Studio not found");
    expect(systemStatusLabel({ ...studio, installed: true, systemStatus: "ready" })).toBe("Detected");
  });
  it.each([
    ["nvd", "nvd-mcp", "NVD_"],
    ["githubadvisories", "githubadvisories-mcp", "GITHUBADVISORIES_"],
    ["osvdev", "osvdev-mcp", "OSVDEV_"],
  ])("admits %s for vulnerability research with an isolated environment", (id, repo, prefix) => {
    const source = CATALOG.find((m) => m.id === id)!;
    expect(source.repository).toBe(`https://github.com/Ximeeek/${repo}`);
    expect(source.transport).toBe("stdio");
    expect(selectCatalog(CATALOG, "catalog", "bounty", source.name)).toEqual([source]);
    expect(allowedEnvKey(id, `${prefix}TIMEOUT_MS`)).toBe(true);
    for (const key of ["NODE_OPTIONS", "BBF_TIMEOUT_MS", "GITHUB_TOKEN", `${prefix}bad`]) {
      expect(allowedEnvKey(id, key)).toBe(false);
    }
    const config = clientConfigToml(JSON.stringify({ mcpServers: {
      [`xim3k-${id}`]: { command: "xim3k-hub.exe", args: ["--mcp", id] },
    } }));
    expect(config).toContain(`[mcp_servers."xim3k-${id}"]`);
    expect(config).toContain(`args = ["--mcp","${id}"]`);
  });
  it("keeps Stack Overflow visibly in development and scoped to its namespace", () => {
    const source = CATALOG.find((m) => m.id === "stackoverflow");
    expect(source?.maturity).toBe("development");
    expect(source?.description).toMatch(/may not work as expected/i);
    expect(source?.repository).toBe("https://github.com/Ximeeek/stackoverflow-mcp");
    expect(allowedEnvKey("stackoverflow", "STACKOVERFLOW_SOLVER_URL")).toBe(true);
    expect(allowedEnvKey("stackoverflow", "BBF_TIMEOUT_MS")).toBe(false);
    expect(allowedEnvKey("stackoverflow", "NODE_OPTIONS")).toBe(false);
  });
  it("combines normalized text, category, and install filters", () => {
    const catalog = CATALOG.map((m) => ({
      ...m,
      installed: m.id === "reddit",
      updateAvailable: m.id === "reddit",
    }));
    expect(
      selectCatalog(catalog, "installed", "hacking", "  REDDIT  ").map(
        (m) => m.id,
      ),
    ).toEqual(["reddit"]);
    expect(selectCatalog(catalog, "installed", "all", "Underc0de")).toEqual([]);
    expect(selectCatalog(catalog, "updates", "bounty", "")).toHaveLength(1);
  });
  it("searches tags without inventing installed results", () => {
    expect(selectCatalog(CATALOG, "catalog", "all", "Spanish")).toHaveLength(2);
    expect(selectCatalog(CATALOG, "installed", "all", "")).toEqual([]);
    expect(selectCatalog(CATALOG, "updates", "all", "")).toEqual([]);
  });
  it("recognizes string and structured operation locks", () => {
    expect(
      isBusy({ ...PREVIEW, busy: ["reddit", { id: "elhacker" }] }, "reddit"),
    ).toBe(true);
    expect(
      isBusy({ ...PREVIEW, busy: ["reddit", { id: "elhacker" }] }, "elhacker"),
    ).toBe(true);
    expect(isBusy(PREVIEW, "reddit")).toBe(false);
  });
  it("handles empty and invalid check timestamps", () => {
    expect(niceDate(null)).toBe("Not checked yet");
    expect(niceDate("invalid")).toBe("Just now");
  });
  it("binds advanced configuration to each server namespace", () => {
    expect(allowedEnvKey("unknowncheats", "UC_FUTURE_SETTING")).toBe(true);
    expect(allowedEnvKey("reddit", "REDDIT_USER_AGENT")).toBe(true);
    expect(allowedEnvKey("reddit", "NODE_OPTIONS")).toBe(false);
    expect(allowedEnvKey("reddit", "UC_DATA_DIR")).toBe(false);
    expect(allowedEnvKey("reddit", "REDDIT_lowercase")).toBe(false);
    expect(allowedEnvKey("reddit", "REDDIT_" + "A".repeat(130))).toBe(false);
  });
});
describe("client configuration export", () => {
  it("uses the editor-managed VS Code servers schema without changing launch entries", () => {
    const server = {
      command: "C:\\Program Files\\xim3k hub.exe",
      args: ["--mcp", "reddit"],
      env: { XIM3K_HUB_DATA_DIR: "C:\\hub data" },
    };
    expect(
      JSON.parse(
        clientConfigVscode(
          JSON.stringify({ mcpServers: { "xim3k-reddit": server } }),
        ),
      ),
    ).toEqual({ servers: { "xim3k-reddit": { ...server, type: "stdio" } } });
    expect(() => clientConfigVscode('{"mcpServers":[]}')).toThrow();
    expect(() =>
      clientConfigVscode('{"mcpServers":{"wrong":{"args":[]}}}'),
    ).toThrow();
  });
  it("exports correctly escaped Windows commands and arguments to Codex TOML", () => {
    const text = clientConfigToml(
      JSON.stringify({
        mcpServers: {
          "xim3k.reddit": {
            command: "C:\\Program Files\\xim3k hub\\xim3k-hub.exe",
            args: ["--mcp", "reddit"],
            env: { REDDIT_USER_AGENT: 'Hub "test"\nline' },
          },
        },
      }),
    );
    expect(text).toContain('[mcp_servers."xim3k.reddit"]');
    expect(text).toContain(
      'command = "C:\\\\Program Files\\\\xim3k hub\\\\xim3k-hub.exe"',
    );
    expect(text).toContain('args = ["--mcp","reddit"]');
    expect(text).toContain('[mcp_servers."xim3k.reddit".env]');
    expect(text).toContain('"REDDIT_USER_AGENT" = "Hub \\"test\\"\\nline"');
  });
  it("rejects unsupported shapes instead of inventing a command", () => {
    expect(() => clientConfigToml("{}")).toThrow();
    expect(() =>
      clientConfigToml('{"mcpServers":{"a":{"args":[]}}}'),
    ).toThrow();
    expect(() =>
      clientConfigToml('{"mcpServers":{"a":{"command":"x","args":[{}]}}}'),
    ).toThrow();
  });
});
describe("AI client connection state", () => {
  it("shows refresh state only for a client with a configured MCP", () => {
    const pending = { ...clientFixture, added: [], connected: ["xim3k-reddit"],
      runtime: { running: true, restartRequired: true, canRestart: true, message: "Restart the application.", hosts: ["Codex"] } };
    expect(aiClientStatus(pending, 1)).toEqual({ label: "Restart required", tone: "warning" });
    expect(aiClientStatus({ ...pending, runtime: { ...pending.runtime, canRestart: false } }, 1).label).toBe("Restart required");
    expect(aiClientStatus({ ...pending, runtime: { ...pending.runtime, restartRequired: false } }, 1).label).toBe("Configured");
    expect(aiClientStatus({ ...pending, connected: [], added: ["xim3k-reddit"] }, 1).label).toBe("Ready to connect");
    expect(aiClientStatus({ ...pending, conflicts: ["xim3k-reddit"] }, 1).label).toBe("Name conflict");
    expect(aiClientStatus({ ...pending, problem: "Invalid configuration" }, 1).label).toBe("Needs attention");
  });
  it("labels refresh guidance without turning an automatic watcher into restart-required", () => {
    const configured = { ...clientFixture, added: [], connected: ["xim3k-reddit"] };
    const automatic = {
      ...configured,
      runtime: { running: true, refreshRequired: true, restartRequired: false, canRestart: false, message: "Watcher observed the file.", hosts: ["Cursor"],
        refresh: { mode: "automatic" as const, label: "Automatic refresh", instructions: "Cursor watches its MCP config." } },
    };
    expect(aiClientStatus(automatic, 1)).toEqual({ label: "Auto refresh", tone: "neutral" });
    const session = { ...automatic, runtime: { ...automatic.runtime, refresh: { mode: "new-session" as const, label: "New session needed", instructions: "Open a new conversation." } } };
    expect(aiClientStatus(session, 1)).toEqual({ label: "New session needed", tone: "warning" });
  });
  it("prioritizes blocked and conflicting configurations over a configured badge", () => {
    const configured = {
      ...clientFixture,
      added: [],
      connected: ["xim3k-reddit"],
    };
    expect(aiClientStatus(configured, 1)).toEqual({
      label: "Configured",
      tone: "success",
    });
    expect(
      aiClientStatus({ ...configured, problem: "Invalid JSON" }, 1).label,
    ).toBe("Needs attention");
    expect(
      aiClientStatus({ ...configured, conflicts: ["xim3k-elhacker"] }, 1).label,
    ).toBe("Name conflict");
  });
  it("does not imply detection or an active connection when tools are missing", () => {
    expect(aiClientStatus({ ...clientFixture, detected: false }, 1).label).toBe(
      "Not detected",
    );
    expect(aiClientStatus(clientFixture, 0).label).toBe("Ready to connect");
    expect(aiClientStatus(clientFixture, 1).label).toBe("Ready to connect");
    expect(
      aiClientStatus({ ...clientFixture, connected: ["xim3k-elhacker"] }, 2)
        .label,
    ).toBe("Partly configured");
  });
  it("represents empty enrollment without claiming a running MCP or restart requirement", () => {
    const empty = { ...clientFixture, added: [], connected: [], autoSyncEnabled: true,
      runtime: { running: true, restartRequired: false, canRestart: false, message: "", hosts: ["Codex"] } };
    expect(aiClientStatus(empty, 0)).toEqual({ label: "Auto-connect on", tone: "success" });
    expect(aiClientStatus(empty, 3)).toEqual({ label: "No MCPs selected", tone: "neutral" });
    expect(aiClientStatus({ ...empty, runtime: { ...empty.runtime, restartRequired: true } }, 3).label).toBe("Restart required");
    expect(aiClientStatus({ ...empty, autoSyncEnabled: false }, 0).label).toBe("Ready to connect");
    expect(aiClientStatus({ ...empty, detected: false }, 0).label).toBe("Not detected");
    expect(aiClientStatus({ ...empty, problem: "Invalid config" }, 0).label).toBe("Needs attention");
    const firstInstall = { ...empty, connected: ["xim3k-reddit"], runtime: { ...empty.runtime, restartRequired: true } };
    expect(aiClientStatus(firstInstall, 1).label).toBe("Restart required");
    expect(aiClientStatus({ ...firstInstall, runtime: { ...firstInstall.runtime, restartRequired: false } }, 1).label).toBe("Configured");
  });
  it("shows detected clients first without mutating the discovery result", () => {
    const input = [
      {
        ...clientFixture,
        id: "antigravity",
        name: "Antigravity",
        detected: false,
      },
      clientFixture,
      { ...clientFixture, id: "claude", name: "Claude Code" },
    ];
    expect(sortAiClients(input).map((client) => client.id)).toEqual([
      "claude",
      "codex",
      "antigravity",
    ]);
    expect(input[0].id).toBe("antigravity");
  });
});
