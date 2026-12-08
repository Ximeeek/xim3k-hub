import type { ClientRefreshPolicy } from "./model";

interface RefreshState {
  running?: boolean;
  refreshRequired?: boolean;
  restartRequired?: boolean;
  refresh?: ClientRefreshPolicy;
}

export function clientRefreshPending(state?: RefreshState): boolean {
  return Boolean(state?.running !== false && (state?.refreshRequired ?? state?.restartRequired));
}

export function clientRefreshNeedsAction(state?: RefreshState): boolean {
  return clientRefreshPending(state) && state?.refresh?.mode !== "automatic";
}

export function clientRefreshLabel(state?: RefreshState): string {
  return state?.refresh?.label || (state?.restartRequired ? "Restart required" : "Refresh needed");
}

export function clientRefreshInstruction(state?: RefreshState): string {
  return state?.refresh?.instructions || "Use the client's MCP refresh controls first, then a new session if needed. Restart the whole application only as a last resort.";
}
