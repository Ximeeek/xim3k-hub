import { describe, expect, it } from "vitest";
import { readMcpUsageEntries, summarizeMcpUsage, usageSummaryText } from "./mcpUsageModel";
import type { McpSessionUsage, McpUsageEntry } from "./mcpUsageModel";

const session = (overrides: Partial<McpSessionUsage> = {}): McpSessionUsage => ({
  sessionId: "session-a", clientId: "codex", clientName: "Codex", activeRequests: 0, phase: "idle", ...overrides,
});
const entry = (...sessions: McpSessionUsage[]): McpUsageEntry => ({ id: "reddit", sessions, untrackedSession: false });

describe("actual MCP client activity", () => {
  it("rejects incomplete or unsupported IPC snapshots instead of keeping stale activity", () => {
    for (const value of [null, undefined, {}, [entry({ ...session(), activeRequests: -1 })], [{ id: "reddit", sessions: [] }]])
      expect(() => readMcpUsageEntries(value)).toThrow("MCP activity could not be read.");
    expect(readMcpUsageEntries([entry(session())])).toEqual([entry(session())]);
    expect(readMcpUsageEntries([])).toEqual([]);
  });
  it("does not describe an open idle client as actively using the MCP", () => {
    const usage = entry(session());
    expect(summarizeMcpUsage(usage).active).toEqual([]);
    expect(usageSummaryText({ status: "ready", entries: [usage] }, "reddit")).toBe("No active calls");
  });
  it("groups multiple live sessions while keeping concurrent request counts", () => {
    const usage = entry(session({ phase: "working", activeRequests: 2 }), session({ sessionId: "session-b", phase: "working", activeRequests: 1 }), session({ sessionId: "session-c" }));
    expect(summarizeMcpUsage(usage).active).toEqual([{
      key: "codex", clientId: "codex", name: "Codex", sessions: 3, activeRequests: 3, starting: false, untracked: false,
    }]);
  });
  it("shows only working clients and drops completed calls on the next sample", () => {
    const working = entry(session({ phase: "working", activeRequests: 1 }), session({ sessionId: "session-b", clientId: "claude", clientName: "Claude", phase: "working", activeRequests: 2 }));
    expect(usageSummaryText({ status: "ready", entries: [working] }, "reddit")).toBe("Using now · Claude +1");
    const completed = entry(...working.sessions.map((value) => ({ ...value, phase: "idle" as const, activeRequests: 0 })));
    expect(summarizeMcpUsage(completed).activeRequests).toBe(0);
    expect(usageSummaryText({ status: "ready", entries: [completed] }, "reddit")).toBe("No active calls");
  });
  it("never treats startup, untracked sessions or invalid counts as active calls", () => {
    for (const value of [session({ phase: "starting", activeRequests: 1 }), session({ phase: "untracked", activeRequests: 1 }), session({ phase: "working", activeRequests: NaN }), session({ phase: "working", activeRequests: -1 }), session({ phase: "working", activeRequests: 0.5 })])
      expect(summarizeMcpUsage(entry(value)).activeRequests).toBe(0);
  });
  it("keeps old-launcher uncertainty explicit instead of declaring activity or idleness", () => {
    const usage = { ...entry(), untrackedSession: true };
    expect(usageSummaryText({ status: "ready", entries: [usage] }, "reddit")).toBe("Activity unknown · restart client");
  });
  it("cannot display stale activity after a failed read, in previews or for another MCP", () => {
    const active = entry(session({ phase: "working", activeRequests: 1 }));
    expect(usageSummaryText({ status: "unavailable", entries: [active] }, "reddit")).toBe("Activity unavailable");
    expect(usageSummaryText({ status: "preview", entries: [active] }, "reddit")).toBe("Live activity in desktop app");
    expect(usageSummaryText({ status: "ready", entries: [active] }, "elhacker")).toBe("No active calls");
  });
});
