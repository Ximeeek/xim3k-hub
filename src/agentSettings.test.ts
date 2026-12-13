import { describe, expect, it } from "vitest";
import { isSettingsSection } from "./AgentSettings";

describe("agent settings", () => {
  it("accepts only section pages, not the Usage shortcut or unknown ids", () => {
    expect(isSettingsSection("appearance")).toBe(true);
    expect(isSettingsSection("project")).toBe(false);
    expect(isSettingsSection("checkpoints")).toBe(false);
    expect(isSettingsSection("providers")).toBe(true);
    expect(isSettingsSection("about")).toBe(true);
    expect(isSettingsSection("usage")).toBe(false);
    expect(isSettingsSection("toString")).toBe(false);
    expect(isSettingsSection("")).toBe(false);
  });
});
