import { errorText } from "./model";
import { connectionWritable } from "./workspaceModel";
import type { WorkspaceChange, WorkspaceGraph } from "./workspaceModel";

export type ConnectionIntent = { clientId: string; mcpId: string; enabled: boolean };
type Intent = ConnectionIntent & { revision: number };
type Transport = {
  read: () => Promise<WorkspaceGraph>;
  write: (intent: ConnectionIntent) => Promise<WorkspaceChange>;
  reportError: (message: string) => void;
};
export type WorkspaceSnapshot = {
  graph: WorkspaceGraph;
  loading: boolean;
  error: string;
  feedback: string;
  feedbackError: boolean;
  pending: Readonly<Record<string, boolean>>;
};
export const connectionKey = (clientId: string, mcpId: string) => `${clientId}:${mcpId}`;

/** App-owned, not page-owned: navigating away never cancels queued writes.
 * Only one config write runs at once. Unsent edits to the same edge coalesce.
 * The graph shows desired state immediately, explicitly marked as unsaved.
 */
export class WorkspaceStore {
  private base: WorkspaceGraph = { clients: [] };
  private intents = new Map<string, Intent>();
  private listeners = new Set<() => void>();
  private revision = 0;
  private active = false;
  private scan: Promise<void> | null = null;
  private scheduled: ReturnType<typeof setTimeout> | undefined;
  private idle: (() => void)[] = [];
  private snapshot: WorkspaceSnapshot;

  constructor(private transport: Transport, private native = true, private debounceMs = 100) {
    this.snapshot = { graph: this.base, loading: native, error: "", feedback: "", feedbackError: false, pending: {} };
  }
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(patch: Partial<WorkspaceSnapshot> = {}) {
    const pending: Record<string, boolean> = {};
    for (const [key, intent] of this.intents) pending[key] = intent.enabled;
    const graph = { clients: this.base.clients.map((client) => ({ ...client, edges: client.edges.map((edge) => {
      const intent = this.intents.get(connectionKey(client.id, edge.mcpId));
      return intent ? { ...edge, enabled: intent.enabled, connected: intent.enabled, removable: intent.enabled } : edge;
    }) })) };
    this.snapshot = { ...this.snapshot, ...patch, graph, pending };
    for (const listener of this.listeners) listener();
  }
  refresh = async () => {
    if (!this.native || this.active || this.intents.size) return;
    if (this.scan) return this.scan;
    const revision = this.revision;
    const flight = (async () => {
      try {
        const graph = await this.transport.read();
        // A read started before a click must never erase its pending state.
        if (revision !== this.revision) return;
        this.base = graph;
        this.publish({ error: "", loading: false });
      } catch (failure) {
        if (revision === this.revision) this.publish({ error: errorText(failure), loading: false });
      }
    })();
    this.scan = flight;
    try { await flight; } finally { if (this.scan === flight) this.scan = null; }
  };
  change = (clientId: string, mcpId: string, enabled: boolean) => {
    const client = this.snapshot.graph.clients.find((item) => item.id === clientId);
    const edge = client?.edges.find((item) => item.mcpId === mcpId);
    if (!this.native || this.snapshot.loading || this.snapshot.error || !client || !connectionWritable(edge, client, enabled)) return;
    const key = connectionKey(clientId, mcpId);
    this.intents.set(key, { clientId, mcpId, enabled, revision: ++this.revision });
    this.publish({ feedback: "", feedbackError: false });
    if (!this.active && !this.scheduled) this.scheduled = setTimeout(() => {
      this.scheduled = undefined;
      void this.drain();
    }, this.debounceMs);
  };
  whenIdle = () => this.active || this.intents.size
    ? new Promise<void>((resolve) => this.idle.push(resolve)) : Promise.resolve();

  private async drain() {
    if (this.active) return;
    this.active = true;
    // Avoid contending with a read already holding the native operation lock.
    if (this.scan) await this.scan;
    let failed = false;
    let saved = 0;
    let lastMessage = "";
    while (this.intents.size) {
      const [key, intent] = this.intents.entries().next().value!;
      const client = this.base.clients.find((item) => item.id === intent.clientId);
      const edge = client?.edges.find((item) => item.mcpId === intent.mcpId);
      if (edge?.connected === intent.enabled && edge.enabled === intent.enabled) {
        this.intents.delete(key);
        this.publish();
        continue;
      }
      try {
        const result = await this.transport.write({ clientId: intent.clientId, mcpId: intent.mcpId, enabled: intent.enabled });
        lastMessage = result.message;
        this.base = { clients: this.base.clients.map((item) => item.id !== intent.clientId ? item : {
          ...item,
          running: result.runtime?.running ?? item.running,
          restartRequired: result.runtime?.restartRequired ?? item.restartRequired,
          refreshRequired: result.runtime?.refreshRequired ?? item.refreshRequired,
          refresh: result.runtime?.refresh ?? item.refresh,
          refreshMessage: result.runtime?.message ?? item.refreshMessage,
          edges: item.edges.map((current) => current.mcpId !== intent.mcpId ? current : {
            ...current, enabled: intent.enabled, connected: intent.enabled, removable: intent.enabled,
          }),
        }) };
        ++saved;
      } catch (failure) {
        failed = true;
        const message = errorText(failure);
        this.publish({ feedback: message, feedbackError: true });
        this.transport.reportError(message);
        // A native error can follow a committed write. Read its actual state
        // before deciding whether a newer click is a no-op or still needs work.
        try { this.base = await this.transport.read(); }
        catch { this.intents.delete(key); }
      }
      // Preserve a newer click while this write was in flight.
      if (this.intents.get(key)?.revision === intent.revision) this.intents.delete(key);
      this.publish();
    }
    this.active = false;
    if (!failed) this.publish({ feedback: saved ? lastMessage : "Connections are up to date.", feedbackError: false });
    // One authoritative read for a batch, rather than one whole scan per edge.
    const reconciliation = this.refresh();
    for (const resolve of this.idle.splice(0)) resolve();
    await reconciliation;
  }
}
