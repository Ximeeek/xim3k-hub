import type { Progress } from "./model";

export type McpAction =
  | "install_mcp"
  | "update_mcp"
  | "uninstall_mcp"
  | "rollback_mcp";

const stages: Record<string, string> = {
  starting: "Preparing…",
  waiting: "Waiting…",
  queued: "Waiting…",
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
  removing: "Uninstalling…",
  rollback: "Restoring…",
};

export function operationLabel(progress?: Progress, action?: string): string {
  if (action === "uninstall_mcp") return "Uninstalling…";
  if (action === "rollback_mcp") return "Restoring…";
  return stages[progress?.stage ?? "starting"] ?? "Working…";
}

export function progressFraction(percent?: number): number | undefined {
  return percent === undefined || !Number.isFinite(percent)
    ? undefined
    : Math.max(0, Math.min(100, percent)) / 100;
}

/** A synchronous admission gate also covers double clicks before React renders. */
export function beginOperation(active: Set<string>, id: string): boolean {
  if (active.has(id)) return false;
  active.add(id);
  return true;
}
