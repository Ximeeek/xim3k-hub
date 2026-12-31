import { expect, test } from "vitest";
import { contextWindow } from "./agentMeterModel";

test("latest observation can shrink after compaction and needs a real window", () => {
  expect(contextWindow(25000, 100000)).toMatchObject({percent:25, remaining:75000});
  expect(contextWindow(75000, 100000)?.percent).toBe(75);
  expect(contextWindow(12500, 100000)?.percent).toBe(12.5);
  expect(contextWindow(25000, null)).toBeNull();
  expect(contextWindow(999, 1000)?.percent).toBe(99.9);
  expect(contextWindow(0, 1000)?.percent).toBe(0);
  expect(contextWindow(115, 100)).toMatchObject({ percent:115, remaining:0 });
  expect(contextWindow(1, 0)).toBeNull();
});
