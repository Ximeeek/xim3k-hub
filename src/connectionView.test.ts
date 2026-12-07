import { describe, expect, it } from "vitest";
import { connectionScopeKey, reconcileClientScan } from "./connectionView";
import type { AiClient } from "./model";

const client = (id: string, detected: boolean): AiClient => ({
  id,
  name: id,
  detected,
  description: "Fixture client",
  surfaces: ["CLI"],
  evidence: [],
  configPath: "/fixture/config.json",
  format: "JSON",
  docsUrl: "",
  restartHint: "Reload the client.",
  added: [],
  connected: [],
  conflicts: [],
  problem: null,
  canConnect: false,
  undoAvailable: false,
  lastConnectedAt: null,
});

describe("connection view stability", () => {
  it("sorts the initial scan, then retains identity order after detection changes", () => {
    const initial = reconcileClientScan(null, {
      clients: [client("Codex", true), client("Claude", true)],
      installedCount: 1,
    });
    expect(initial.clients.map((item) => item.id)).toEqual(["Claude", "Codex"]);
    const next = reconcileClientScan(initial, {
      clients: [client("Codex", true), client("Claude", false)],
      installedCount: 2,
    });
    expect(next.clients.map((item) => item.id)).toEqual(["Claude", "Codex"]);
    expect(next.installedCount).toBe(2);
    expect(next.clients[0].detected).toBe(false);
  });

  it("appends newly discovered identities without moving existing cards", () => {
    const next = reconcileClientScan(
      { clients: [client("Codex", true)], installedCount: 1 },
      {
        clients: [client("Claude", true), client("Codex", true)],
        installedCount: 1,
      },
    );
    expect(next.clients.map((item) => item.id)).toEqual(["Codex", "Claude"]);
  });

  it("refreshes equal-sized scopes when one MCP replaces another", () => {
    expect(connectionScopeKey(["reddit", "elhacker"])).toBe(
      connectionScopeKey(["elhacker", "reddit"]),
    );
    expect(connectionScopeKey(["reddit"])).not.toBe(
      connectionScopeKey(["elhacker"]),
    );
  });
});
