import { describe, it, expect } from "vitest";
import {
  CATALOG,
  selectCatalog,
  isBusy,
  PREVIEW,
  niceDate,
  clientConfigToml,
  allowedEnvKey,
} from "./model";
describe("catalog navigation", () => {
  it("only surfaces the five owned repositories", () => {
    expect(CATALOG).toHaveLength(5);
    expect(
      CATALOG.every((m) =>
        m.repository.startsWith("https://github.com/Ximeeek/"),
      ),
    ).toBe(true);
  });
  it("combines normalized text, category, and install filters", () => {
    const catalog = CATALOG.map((m) => ({
      ...m,
      installed: m.id === "reddit",
      updateAvailable: m.id === "reddit",
    }));
    expect(
      selectCatalog(catalog, "installed", "reversing", "  REDDIT  ").map(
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
