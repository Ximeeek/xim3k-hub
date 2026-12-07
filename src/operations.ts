import type { Dashboard, Progress } from "./model";

export type McpAction =
  | "install_mcp"
  | "update_mcp"
  | "uninstall_mcp"
  | "rollback_mcp";

const stages: Record<string, string> = {
  starting: "Preparing…",
  waiting: "Waiting…",
  queued: "Waiting…",
  cancelling: "Cancelling…",
  cancelled: "Cancelled",
  checking: "Checking…",
  downloading: "Downloading…",
  download: "Downloading…",
  runtime: "Setting up runtime…",
  dependencies: "Installing dependencies…",
  installing: "Installing…",
  building: "Building…",
  verifying: "Verifying…",
  testing: "Verifying…",
  activating: "Activating…",
  connecting: "Connecting AI…",
  "client-sync-warning": "Review AI clients…",
  removing: "Uninstalling…",
  rollback: "Restoring…",
};

/** A cancel request always names the native generation, never just a card ID. */
export function installProgress(id: string, progress: Progress | undefined, dashboard: Dashboard): Progress | undefined {
  const job = dashboard.busy.find((entry) => typeof entry !== "string" && entry.id === id);
  if (!job || typeof job === "string" || !job.operationId) return progress;
  const same = progress?.operationId === job.operationId;
  return {
    ...(same ? progress : undefined), id,
    stage: job.cancelRequested ? "cancelling" : same ? progress.stage : job.stage || "starting",
    message: same ? progress.message : "Preparing your MCP…",
    operationId: job.operationId,
    // Either native observation can close the cancellation gate. An older
    // progress event must never reopen activation reported by the dashboard.
    cancellable: job.cancellable === false || (same && progress.cancellable === false)
      ? false : same && progress.cancellable !== undefined ? progress.cancellable : job.cancellable,
    cancelRequested: job.cancelRequested || (same && progress?.cancelRequested) || false,
  };
}

export function cancellationToken(progress?: Progress): string | undefined {
  return progress?.cancellable && !progress.cancelRequested &&
    !["confirmed", "complete", "done", "error", "failed", "cancelled", "cancelling", "activating", "connecting"].includes(progress.stage)
    ? progress.operationId : undefined;
}

export function operationLabel(progress?: Progress, action?: string): string {
  if (progress?.stage === "confirmed") {
    return action === "uninstall_mcp" ? "Uninstalled" :
      action === "rollback_mcp" ? "Restored" : "Ready";
  }
  if (action === "uninstall_mcp") return "Uninstalling…";
  if (action === "rollback_mcp") return "Restoring…";
  return stages[progress?.stage ?? "starting"] ?? "Working…";
}

export function progressFraction(percent?: number): number | undefined {
  return percent === undefined || !Number.isFinite(percent)
    ? undefined
    : Math.max(0, Math.min(100, percent)) / 100;
}

/** Monotonic, frame-rate-independent interpolation that never invents bytes. */
export function smoothProgressStep(current: number, target: number, elapsedMs: number): number {
  const bounded = Math.max(current, Math.max(0, Math.min(1, target)));
  const step = Math.min(1000, Math.max(0, elapsedMs));
  const next = current + (bounded - current) * (1 - Math.exp(-step / 170));
  return bounded - next < 0.0001 ? bounded : next;
}

/** A synchronous admission gate also covers double clicks before React renders. */
export function beginOperation(active: Set<string>, id: string): boolean {
  if (active.has(id)) return false;
  active.add(id);
  return true;
}
