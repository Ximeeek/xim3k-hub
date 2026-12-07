import { describe, expect, it } from "vitest";
import { optionIndex, searchShortcut } from "./selectNavigation";

describe("custom select keyboard navigation", () => {
  it("wraps arrow movement and supports first/last options", () => {
    expect(optionIndex("ArrowDown", 2, 3)).toBe(0);
    expect(optionIndex("ArrowUp", 0, 3)).toBe(2);
    expect(optionIndex("Home", 2, 3)).toBe(0);
    expect(optionIndex("End", 0, 3)).toBe(2);
    expect(optionIndex("ArrowDown", 0, 1)).toBe(0);
  });
  it("does not turn selection, dismissal, or empty lists into movement", () => {
    for (const key of ["Enter", " ", "Escape", "Tab", "a"])
      expect(optionIndex(key, 0, 3)).toBeNull();
    expect(optionIndex("ArrowDown", 0, 0)).toBeNull();
  });
  it("labels the actual platform modifier", () => {
    expect(searchShortcut("Win32")).toBe("Ctrl K");
    expect(searchShortcut("Linux x86_64")).toBe("Ctrl K");
    expect(searchShortcut("MacIntel")).toBe("⌘ K");
  });
});
