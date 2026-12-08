import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionKey, WorkspaceStore } from "./workspaceStore";
import type { ConnectionIntent } from "./workspaceStore";
import type { WorkspaceChange, WorkspaceGraph } from "./workspaceModel";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture(count = 6) {
  const data: WorkspaceGraph = { clients: [{ id: "codex", name: "Codex", running: true, restartRequired: false, problem: null,
    edges: Array.from({ length: count }, (_, i) => ({ mcpId: `source-${i}`, enabled: true, connected: true, removable: true, conflict: false, problem: null })) }] };
  const read = vi.fn(async () => structuredClone(data));
  const commit = (intent: ConnectionIntent): WorkspaceChange => {
    const edge = data.clients[0].edges.find((edge) => edge.mcpId === intent.mcpId)!;
    Object.assign(edge, { enabled: intent.enabled, connected: intent.enabled, removable: intent.enabled });
    return { ...intent, changed: true, message: "Saved." };
  };
  const write = vi.fn(async (intent: ConnectionIntent) => commit(intent));
  const reportError = vi.fn();
  const store = new WorkspaceStore({ read, write, reportError });
  const toggle = (index: number, enabled: boolean) => store.change("codex", `source-${index}`, enabled);
  return { store, data, read, write, commit, toggle, reportError };
}
afterEach(() => vi.useRealTimers());

describe("workspace save queue", () => {
  it("updates all six switches synchronously while saving serially with one final scan", async () => {
    vi.useFakeTimers();
    const f = fixture(); await f.store.refresh();
    let active = 0, peak = 0;
    f.write.mockImplementation(async (intent) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      --active; return f.commit(intent);
    });
    for (let i = 0; i < 6; ++i) f.toggle(i, false);
    expect(f.store.getSnapshot().graph.clients[0].edges.every((edge) => !edge.connected)).toBe(true);
    expect(Object.keys(f.store.getSnapshot().pending)).toHaveLength(6);
    expect(f.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6100);
    await f.store.whenIdle();
    expect(f.write).toHaveBeenCalledTimes(6);
    expect(peak).toBe(1);
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.store.getSnapshot().pending).toEqual({});
  });
  it("coalesces rapid edits and skips changes returned to their original state", async () => {
    vi.useFakeTimers();
    const f = fixture(); await f.store.refresh();
    f.toggle(0, false); f.toggle(0, true);
    f.toggle(1, false); f.toggle(1, true); f.toggle(1, false);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.write.mock.calls.map(([intent]) => intent)).toEqual([{ clientId: "codex", mcpId: "source-1", enabled: false }]);
  });
  it("keeps the newest intent while an opposite write is in flight", async () => {
    vi.useFakeTimers();
    const f = fixture(); await f.store.refresh();
    const gate = deferred<WorkspaceChange>();
    f.write.mockImplementationOnce(() => gate.promise);
    f.toggle(0, false); await vi.advanceTimersByTimeAsync(100);
    f.toggle(0, true);
    expect(f.store.getSnapshot().graph.clients[0].edges[0].connected).toBe(true);
    gate.resolve(f.commit({ clientId: "codex", mcpId: "source-0", enabled: false }));
    await f.store.whenIdle();
    expect(f.write).toHaveBeenCalledTimes(2);
    expect(f.data.clients[0].edges[0].connected).toBe(true);
    expect(f.store.getSnapshot().pending).toEqual({});
  });
  it("rolls back rejected writes while unrelated queued edits still finish", async () => {
    vi.useFakeTimers();
    const f = fixture(); await f.store.refresh();
    f.write.mockRejectedValueOnce(new Error("Config changed outside the hub."));
    f.toggle(0, false); f.toggle(1, false);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.store.getSnapshot().graph.clients[0].edges.map((edge) => edge.connected).slice(0, 2)).toEqual([true, false]);
    expect(f.reportError).toHaveBeenCalledWith("Config changed outside the hub.");
    expect(f.store.getSnapshot().feedbackError).toBe(true);
  });
  it("handles a committed write followed by an error without discarding a newer opposite intent", async () => {
    vi.useFakeTimers();
    const f = fixture(); await f.store.refresh();
    const gate = deferred<WorkspaceChange>(); f.write.mockImplementationOnce(() => gate.promise);
    f.toggle(0, false); await vi.advanceTimersByTimeAsync(100); f.toggle(0, true);
    f.commit({ clientId: "codex", mcpId: "source-0", enabled: false });
    gate.reject(new Error("Selection receipt failed after commit."));
    await f.store.whenIdle();
    expect(f.data.clients[0].edges[0].connected).toBe(true);
    expect(f.write).toHaveBeenCalledTimes(2);
  });
  it("ignores stale scans started before a click and coalesces simultaneous refreshes", async () => {
    vi.useFakeTimers();
    const f = fixture(); await f.store.refresh();
    const gate = deferred<WorkspaceGraph>(); f.read.mockImplementationOnce(() => gate.promise);
    const scan = f.store.refresh(); void f.store.refresh();
    f.toggle(0, false); await vi.advanceTimersByTimeAsync(100);
    expect(f.write).not.toHaveBeenCalled();
    gate.resolve(structuredClone(f.data)); await scan; await f.store.whenIdle();
    expect(f.store.getSnapshot().graph.clients[0].edges[0].connected).toBe(false);
    expect(f.read).toHaveBeenCalledTimes(3);
  });
  it("finishes writes even after the graph unsubscribes for navigation", async () => {
    vi.useFakeTimers();
    const f = fixture(); await f.store.refresh();
    const listener = vi.fn(), remove = f.store.subscribe(listener);
    f.toggle(0, false); remove(); listener.mockClear();
    await vi.advanceTimersByTimeAsync(100); await f.store.whenIdle();
    expect(f.data.clients[0].edges[0].connected).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    expect(f.store.getSnapshot().pending[connectionKey("codex", "source-0")]).toBeUndefined();
  });
  it("refuses protected, conflicting, missing-client and scan-error changes", async () => {
    vi.useFakeTimers();
    const f = fixture(); f.data.clients[0].edges[0].removable = false;
    f.data.clients[0].edges[1].conflict = true; await f.store.refresh();
    f.toggle(0, false); f.toggle(1, false); f.store.change("missing", "source-0", false);
    f.read.mockRejectedValueOnce(new Error("Config cannot be read.")); await f.store.refresh(); f.toggle(2, false);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.write).not.toHaveBeenCalled(); expect(f.store.getSnapshot().pending).toEqual({});
  });
});
