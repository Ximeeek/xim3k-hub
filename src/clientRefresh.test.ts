import { describe, expect, it } from "vitest";
import { clientRefreshInstruction, clientRefreshLabel, clientRefreshNeedsAction, clientRefreshPending } from "./clientRefresh";

describe("client MCP refresh states", () => {
  it("distinguishes automatic watchers from a pending manual refresh", () => {
    const automatic = { refreshRequired: true, refresh: { mode: "automatic" as const, label: "Automatic refresh", instructions: "Watcher active." } };
    expect(clientRefreshPending(automatic)).toBe(true);
    expect(clientRefreshNeedsAction(automatic)).toBe(false);
    expect(clientRefreshLabel(automatic)).toBe("Automatic refresh");
  });

  it("keeps new-session and client-action guidance separate from an app restart", () => {
    const nextSession = { refreshRequired: true, restartRequired: false, refresh: { mode: "new-session" as const, label: "New session needed", instructions: "Start a new conversation." } };
    expect(clientRefreshNeedsAction(nextSession)).toBe(true);
    expect(clientRefreshLabel(nextSession)).toBe("New session needed");
    expect(clientRefreshInstruction(nextSession)).toBe("Start a new conversation.");
  });

  it("reads old native responses conservatively", () => {
    const legacy = { restartRequired: true };
    expect(clientRefreshPending(legacy)).toBe(true);
    expect(clientRefreshNeedsAction(legacy)).toBe(true);
    expect(clientRefreshLabel(legacy)).toBe("Restart required");
  });

  it("does not retain a notice after the native generation is clear", () => {
    expect(clientRefreshPending({ refreshRequired: false, restartRequired: false })).toBe(false);
  });
});
