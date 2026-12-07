import { describe, expect, it } from "vitest";
import { DEFAULT_APPEARANCE, effectiveMotion, parseAppearance } from "./appearance";

describe("local appearance preferences", () => {
  it("opens in black with full motion, including on a reduced-motion OS", () => {
    expect(parseAppearance(null)).toEqual({ theme: "dark", motion: "full" });
    expect(effectiveMotion(DEFAULT_APPEARANCE.motion, true)).toBe("full");
  });
  it("retains each valid saved choice and recovers independently from damaged values", () => {
    expect(parseAppearance('{"theme":"light","motion":"system"}'))
      .toEqual({ theme: "light", motion: "system" });
    expect(parseAppearance('{"theme":"light","motion":"wrong"}'))
      .toEqual({ theme: "light", motion: "full" });
    for (const value of ["{", "null", "3", "\"dark\""])
      expect(parseAppearance(value)).toEqual(DEFAULT_APPEARANCE);
  });
  it("supports an explicit reduced preference and a live system preference", () => {
    expect(effectiveMotion("reduced", false)).toBe("reduced");
    expect(effectiveMotion("system", true)).toBe("reduced");
    expect(effectiveMotion("system", false)).toBe("full");
  });
});
