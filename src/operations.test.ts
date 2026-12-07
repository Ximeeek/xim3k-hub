import { describe, expect, it } from "vitest";
import { beginOperation, operationLabel, progressFraction } from "./operations";

describe("parallel tool operations", () => {
  it("admits different tools together and rejects duplicate in-flight clicks", () => {
    const active = new Set<string>();
    expect(beginOperation(active, "reddit")).toBe(true);
    expect(beginOperation(active, "elhacker")).toBe(true);
    expect(beginOperation(active, "reddit")).toBe(false);
    expect([...active]).toEqual(["reddit", "elhacker"]);
    active.delete("reddit");
    expect(beginOperation(active, "reddit")).toBe(true);
  });

  it("names actual stages without presenting waiting as a completed operation", () => {
    expect(
      operationLabel({ id: "reddit", stage: "waiting", message: "Runtime" }),
    ).toBe("Waiting…");
    expect(
      operationLabel({ id: "reddit", stage: "downloading", message: "Source" }),
    ).toBe("Downloading…");
    expect(operationLabel(undefined, "uninstall_mcp")).toBe("Uninstalling…");
    expect(operationLabel(undefined, "rollback_mcp")).toBe("Restoring…");
  });

  it("uses bounded genuine progress, including zero, and rejects invalid values", () => {
    expect(progressFraction()).toBeUndefined();
    expect(progressFraction(Number.NaN)).toBeUndefined();
    expect(progressFraction(0)).toBe(0);
    expect(progressFraction(-5)).toBe(0);
    expect(progressFraction(35)).toBe(0.35);
    expect(progressFraction(150)).toBe(1);
  });
});
