import { describe, expect, it } from "vitest";
import { beginOperation, cancellationToken, installProgress, operationLabel, progressFraction, smoothProgressStep } from "./operations";
import { PREVIEW } from "./model";

describe("parallel tool operations", () => {
  it("cancels only a live native generation and never activation or an unrelated newer job", () => {
    const current = { id: "reddit", stage: "downloading", message: "Receiving bytes", operationId: "old", cancellable: true };
    expect(cancellationToken(current)).toBe("old");
    for (const stage of ["activating", "connecting", "cancelled", "cancelling", "confirmed", "error"]) {
      expect(cancellationToken({ ...current, stage })).toBeUndefined();
    }
    expect(cancellationToken({ ...current, operationId: undefined })).toBeUndefined();
    expect(cancellationToken({ ...current, cancelRequested: true })).toBeUndefined();
    const fresh = installProgress("reddit", { ...current, cancelRequested: true }, {
      ...PREVIEW, busy: [{ id: "reddit", stage: "queued", operationId: "new", cancellable: true }],
    });
    expect(cancellationToken(fresh)).toBe("new");
    expect(fresh?.stage).toBe("queued");
    expect(fresh?.cancelRequested).toBe(false);
    expect(installProgress("reddit", current, PREVIEW)).toEqual(current);
    const finishing = installProgress("reddit", { ...current, stage: "activating", cancellable: false }, {
      ...PREVIEW, busy: [{ id: "reddit", operationId: "old", cancellable: true }],
    });
    expect(cancellationToken(finishing)).toBeUndefined();
    const activated = installProgress("reddit", current, {
      ...PREVIEW, busy: [{ id: "reddit", stage: "activating", operationId: "old", cancellable: false }],
    });
    expect(cancellationToken(activated)).toBeUndefined();
  });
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

  it("smooths sparse events monotonically without exceeding actual progress", () => {
    const first = smoothProgressStep(0.1, 0.6, 16);
    expect(first).toBeGreaterThan(0.1);
    expect(first).toBeLessThan(0.6);
    expect(smoothProgressStep(first, 0.2, 16)).toBeGreaterThanOrEqual(first);
    expect(smoothProgressStep(0.8, 0.2, 16)).toBe(0.8);
    expect(smoothProgressStep(0.4, 1, 0)).toBe(0.4);
    expect(smoothProgressStep(0.4, 1, 500)).toBeLessThan(1);
    expect(smoothProgressStep(0.4, 0.8, 32)).toBeCloseTo(
      smoothProgressStep(smoothProgressStep(0.4, 0.8, 16), 0.8, 16), 10,
    );
  });
});
