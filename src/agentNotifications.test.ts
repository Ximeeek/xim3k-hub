import { expect, test } from "vitest";
import { shouldNotify } from "./AgentNotifications";

test("away-only alerts respect focus and the selected chat", () => {
  const event = { sessionId: "a", id: "turn", kind: "done" as const };
  expect(shouldNotify(event, true, true, "a")).toBe(false);
  expect(shouldNotify(event, true, true, "b")).toBe(true);
  expect(shouldNotify(event, true, true, "")).toBe(true);
  expect(shouldNotify(event, true, false, "a")).toBe(true);
  expect(shouldNotify(event, false, true, "a")).toBe(true);
});
