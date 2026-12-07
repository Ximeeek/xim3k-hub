export interface McpSessionUsage {
  sessionId: string;
  clientId: string | null;
  clientName: string;
  activeRequests: number;
  phase: "working" | "idle" | "starting" | "untracked";
}

export interface McpUsageEntry {
  id: string;
  sessions: McpSessionUsage[];
  untrackedSession: boolean;
}

export interface McpUsageSnapshot {
  status: "loading" | "ready" | "unavailable" | "preview";
  entries: McpUsageEntry[];
}

export interface McpClientUsage {
  key: string;
  clientId: string | null;
  name: string;
  activeRequests: number;
  sessions: number;
  starting: boolean;
  untracked: boolean;
}

export function readMcpUsageEntries(value: unknown): McpUsageEntry[] {
  if (!Array.isArray(value) || !value.every((entry: unknown) => {
    if (!entry || typeof entry !== "object") return false;
    const item = entry as Partial<McpUsageEntry>;
    return typeof item.id === "string" && typeof item.untrackedSession === "boolean" &&
      Array.isArray(item.sessions) && item.sessions.every((session: unknown) => {
        if (!session || typeof session !== "object") return false;
        const current = session as Partial<McpSessionUsage>;
        return typeof current.sessionId === "string" &&
          (current.clientId === null || typeof current.clientId === "string") &&
          typeof current.clientName === "string" &&
          Number.isSafeInteger(current.activeRequests) && (current.activeRequests ?? -1) >= 0 &&
          ["working", "idle", "starting", "untracked"].includes(current.phase ?? "");
      });
  })) throw new Error("MCP activity could not be read.");
  return value as McpUsageEntry[];
}

/** A configured client or an open transport is never evidence of a call. */
export function summarizeMcpUsage(entry?: McpUsageEntry) {
  const groups = new Map<string, McpClientUsage>();
  for (const session of entry?.sessions ?? []) {
    const key = session.clientId || session.clientName;
    const group = groups.get(key) ?? {
      key, clientId: session.clientId, name: session.clientName,
      activeRequests: 0, sessions: 0, starting: false, untracked: false,
    };
    group.sessions += 1;
    // Unknown/starting phases cannot accidentally light up as "Using now".
    if (session.phase === "working" && Number.isSafeInteger(session.activeRequests) && session.activeRequests > 0)
      group.activeRequests += session.activeRequests;
    group.starting ||= session.phase === "starting";
    group.untracked ||= session.phase === "untracked";
    groups.set(key, group);
  }
  const clients = [...groups.values()].sort((a, b) =>
    Number(b.activeRequests > 0) - Number(a.activeRequests > 0) || a.name.localeCompare(b.name));
  return {
    clients,
    active: clients.filter((client) => client.activeRequests > 0),
    activeRequests: clients.reduce((sum, client) => sum + client.activeRequests, 0),
    untracked: Boolean(entry?.untrackedSession || clients.some((client) => client.untracked)),
  };
}

export function usageSummaryText(snapshot: McpUsageSnapshot, id: string) {
  if (snapshot.status === "loading") return "Checking activity…";
  if (snapshot.status === "unavailable") return "Activity unavailable";
  if (snapshot.status === "preview") return "Live activity in desktop app";
  const summary = summarizeMcpUsage(snapshot.entries.find((entry) => entry.id === id));
  if (summary.active.length) return `Using now · ${summary.active[0].name}${summary.active.length > 1 ? ` +${summary.active.length - 1}` : ""}`;
  if (summary.untracked) return "Activity unknown · restart client";
  return "No active calls";
}
