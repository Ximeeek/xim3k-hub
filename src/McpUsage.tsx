import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Activity, CircleHelp } from "lucide-react";
import { ClientMark } from "./ClientMark";
import { readMcpUsageEntries, summarizeMcpUsage, usageSummaryText } from "./mcpUsageModel";
import type { McpUsageSnapshot } from "./mcpUsageModel";
import "./mcp-usage.css";

const native = isTauri();
const initialSnapshot: McpUsageSnapshot = { status: native ? "loading" : "preview", entries: [] };

export function useMcpUsage(visible: boolean): McpUsageSnapshot {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  useEffect(() => {
    if (!native) return;
    if (!visible) {
      setSnapshot(initialSnapshot);
      return;
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastReading: string | undefined;
    const poll = async () => {
      let next: McpUsageSnapshot;
      try {
        const entries = readMcpUsageEntries(await invoke<unknown>("get_mcp_usage"));
        next = { status: "ready", entries };
      } catch {
        // A failed read must never leave a stale "Using now" indication.
        next = { status: "unavailable", entries: [] };
      }
      if (disposed) return;
      const reading = JSON.stringify(next);
      if (reading !== lastReading) {
        lastReading = reading;
        setSnapshot(next);
      }
      // Schedule only after completion: a slow native read cannot overlap.
      timer = setTimeout(() => void poll(), 1000);
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [visible]);
  return snapshot;
}

export function McpUsage({ id, snapshot, expanded = false }: {
  id: string;
  snapshot: McpUsageSnapshot;
  expanded?: boolean;
}) {
  const summary = summarizeMcpUsage(snapshot.entries.find((entry) => entry.id === id));
  const active = snapshot.status === "ready" && summary.active.length > 0;
  const unknown = snapshot.status === "unavailable" || (snapshot.status === "ready" && summary.untracked);
  const text = usageSummaryText(snapshot, id);
  const tooltip = snapshot.status !== "ready" ? text : [
    ...summary.clients.map((client) => `${client.name}: ${client.activeRequests ? `${client.activeRequests} call${client.activeRequests === 1 ? "" : "s"} in progress` : client.untracked ? "activity unknown" : client.starting ? "starting, no tool calls" : "connected, idle"}`),
    summary.untracked ? "An older launcher cannot report calls. Restart its AI client to enable live activity." : "An open connection is not an active MCP call.",
  ].join("\n");
  return (
    <div className={`mcp-usage ${expanded ? "mcp-usage-expanded" : ""}`} data-usage={active ? "working" : unknown ? "unknown" : "idle"} data-usage-mcp={id}>
      {expanded && <div className="mcp-usage-heading">Live MCP activity</div>}
      <div className="mcp-usage-summary" title={tooltip}>
        {unknown ? <CircleHelp size={12} aria-hidden="true" /> : <Activity size={12} aria-hidden="true" />}
        <span>{text}</span>
      </div>
      {expanded && <>
        <p className="mcp-usage-explanation">Only calls in progress count as active. Leaving an AI client open does not count.</p>
        {snapshot.status === "ready" && summary.clients.length > 0 && <div className="mcp-usage-clients">
          {summary.clients.map((client) => <div className="mcp-usage-client" key={client.key} data-client-active={client.activeRequests > 0}>
            <ClientMark id={client.clientId || "unknown"} />
            <span className="mcp-usage-client-name">{client.name}</span>
            <span className="mcp-usage-client-state">{client.activeRequests
              ? `${client.activeRequests} call${client.activeRequests === 1 ? "" : "s"} in progress`
              : client.untracked ? "Activity unknown" : client.starting ? "Starting · no calls" : "Connected · idle"}</span>
          </div>)}
        </div>}
        {snapshot.status === "ready" && summary.untracked && <p className="mcp-usage-unknown">An older launcher cannot report activity. Restart its AI client to enable live tracking; removing its configuration alone does not close an existing connection.</p>}
      </>}
    </div>
  );
}
