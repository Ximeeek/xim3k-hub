import type { UsageTotals } from "./agentModel";
import { formatCost } from "./agentUsageModel";

export type MeterRate = { mid: number; effectiveDate: string };
export type MeterRow = {
  sessionId: string;
  title: string;
  providerId: string;
  providerKind: string;
  model: string;
  totals: UsageTotals;
};
export type AgentMeter = {
  chat: MeterRow[];
  project: MeterRow[];
  active: boolean;
  pricingPath: string;
  rate: MeterRate | null;
};

export function summarizeMeter(rows: readonly Pick<MeterRow, "totals">[]): UsageTotals {
  const total: UsageTotals = {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, runs: 0,
  };
  for (const { totals } of rows) {
    total.inputTokens += totals.inputTokens;
    total.outputTokens += totals.outputTokens;
    total.cacheReadTokens += totals.cacheReadTokens;
    total.cacheWriteTokens += totals.cacheWriteTokens;
    total.runs += totals.runs;
    total.estimatedTokens ||= totals.estimatedTokens;
    total.estimatedCost ||= totals.estimatedCost;
    total.unpriced ||= totals.unpriced;
    if (totals.costUsd != null) total.costUsd = (total.costUsd ?? 0) + totals.costUsd;
  }
  return total;
}

const pln = new Intl.NumberFormat("pl-PL", { style: "currency", currency: "PLN" });

export function meterMoney(total: UsageTotals, rate: MeterRate | null) {
  if (total.costUsd == null) return "Price unknown";
  return formatCost(total.costUsd) + (rate ? " (" + pln.format(total.costUsd * rate.mid) + ")" : "");
}

export function meterQuality(total: UsageTotals) {
  return [
    total.estimatedTokens ? "Estimated tokens" : "Reported tokens",
    total.costUsd == null ? "Price unknown" : total.estimatedCost ? "Estimated cost" : "Reported cost",
    total.costUsd != null && total.unpriced ? "Some prices unknown" : null,
  ].filter(Boolean).join(" · ");
}

export function contextWindow(used: number, capacity: number | null) {
  if (!capacity || !Number.isSafeInteger(capacity) || capacity < 1 ||
      !Number.isSafeInteger(used) || used < 0 || used > capacity) return null;
  return { used, capacity, remaining: capacity - used, percent: Math.round(1000 * used / capacity) / 10 };
}
