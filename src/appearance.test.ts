import { describe, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE, applyAppearance, effectiveMotion, parseAppearance } from "./appearance";

describe("local appearance preferences", () => {
  it("opens in black with full motion, including on a reduced-motion OS", () => {
    expect(parseAppearance(null)).toEqual({ ...DEFAULT_APPEARANCE, theme: "dark", motion: "full" });
    expect(effectiveMotion(DEFAULT_APPEARANCE.motion, true)).toBe("full");
  });
  it("retains each valid saved choice and recovers independently from damaged values", () => {
    expect(parseAppearance('{"theme":"light","motion":"system"}'))
      .toEqual({ ...DEFAULT_APPEARANCE, theme: "light", motion: "system" });
    expect(parseAppearance('{"theme":"light","motion":"wrong"}'))
      .toEqual({ ...DEFAULT_APPEARANCE, theme: "light", motion: "full" });
    for (const value of ["{", "null", "3", "\"dark\""])
      expect(parseAppearance(value)).toEqual(DEFAULT_APPEARANCE);
  });
  it("supports an explicit reduced preference and a live system preference", () => {
    expect(effectiveMotion("reduced", false)).toBe("reduced");
    expect(effectiveMotion("system", true)).toBe("reduced");
    expect(effectiveMotion("system", false)).toBe("full");
  });
  it("retains light and motion preferences from earlier layouts", () => {
    const saved = parseAppearance('{"theme":"light","motion":"system","gui":"v0-chat"}');
    expect(saved).toEqual({ theme: "light", motion: "system" });
    const root = { dataset: {} as Record<string, string>, style: {} };
    vi.stubGlobal("document", { documentElement: root });
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    try {
      vi.stubGlobal("window", { location: { search: "" } });
      applyAppearance(saved);
      expect(root.dataset).toEqual({ theme: "light", motion: "full" });
      vi.stubGlobal("window", { location: { search: "?window=agent" } });
      applyAppearance(saved);
      expect(root.dataset).toEqual({ gui: "librechat", theme: "light", motion: "full" });
      vi.stubGlobal("window", { location: { search: "" } });
      applyAppearance(saved);
      expect(root.dataset).toEqual({ theme: "light", motion: "full" });
    } finally {
      vi.unstubAllGlobals();
    }

  });
});
