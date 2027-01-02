import type { ProviderUsage } from "./agentModel";

export function hasBudgetWindow(
  usage:
    | Pick<ProviderUsage, "windows" | "checkedAt" | "error" | "unavailable">
    | undefined,
  minutes: number,
  now: number,
) {
  if (!usage || usage.error || usage.unavailable) return false;
  const age = now - Date.parse(usage.checkedAt);
  if (!(age >= 0 && age < 60000)) return false;
  return (
    usage.windows.filter(
      (w) =>
        w.scope?.type === "account" &&
        w.durationMinutes === minutes &&
        w.usedPercent >= 0 &&
        w.usedPercent <= 100 &&
        Date.parse(w.resetsAt ?? "") > now,
    ).length === 1
  );
}

export interface Budget {
  tokens: number;
  points: number;
  minutes: number;
  reserveFive: number;
  reserveWeek: number;
  stopLoops: boolean;
}
export const off: Budget = {
  tokens: 0,
  points: 0,
  minutes: 10080,
  reserveFive: 0,
  reserveWeek: 0,
  stopLoops: false,
};
export interface Reading {
  minutes: number;
  baseline: number;
  used: number;
  reset: string;
  checked: number;
  threshold: number | null;
  invalid: boolean;
  samples: [number, number][];
}
export interface Task {
  id: string;
  session: string;
  account: string;
  kind: string;
  project: string;
  model: string;
  parent: string | null;
  started: number;
  ended: number | null;
  generation: number;
  effort: string | null;
  windows: Reading[];
  budget: Budget;
  status: string;
  warning: boolean;
  loopWarning: boolean;
  tools: number;
  retries: number;
  stopped: boolean;
  estimate: number | null;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd?: number;
    reasoningTokens?: number;
  } | null;
}
export interface Radar {
  defaults: Record<string, Budget>;
  chats: Record<string, Budget>;
  tasks: Task[];
  queue: Record<string, { id: string; preview: string }[]>;
}
export function count(t: Task) {
  const u = t.usage;
  return u
    ? u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens
    : null;
}
export function forecast(r: Reading, now: number) {
  const s = r.samples;
  if (
    r.invalid ||
    now < r.checked ||
    now - r.checked >= 60000 ||
    s.length < 4 ||
    !(Date.parse(r.reset) > now)
  )
    return;
  const [start, base] = s[0],
    [end, last] = s[s.length - 1];
  if (
    end - start < 120000 ||
    last - base < 3 ||
    last >= 100 ||
    now - end >= 60000 ||
    now < end ||
    s.some(
      ([at, value], i) =>
        i &&
        (at <= s[i - 1][0] ||
          at - s[i - 1][0] > 120000 ||
          value <= s[i - 1][1]),
    )
  )
    return;
  const perHour = ((last - base) * 3600000) / (end - start);
  const empty = end + ((100 - last) * 3600000) / perHour;
  if (!Number.isFinite(empty) || empty <= now) return;
  return { perHour, empty: empty < Date.parse(r.reset) ? empty : null };
}
export function summary(b: Budget) {
  return (
    [
      b.tokens ? b.tokens.toLocaleString() + " tokens" : "",
      b.points
        ? "+" + b.points + " pp · " + (b.minutes === 300 ? "5h" : "weekly")
        : "",
    ]
      .filter(Boolean)
      .join(" · ") || "Off"
  );
}
export function receipt(t: Task) {
  const u = t.usage;
  const n = (v?: number | null) => (v == null ? "N/A" : v.toLocaleString());
  return [
    t.kind + " · " + (t.effort || "Default effort") + " · " + t.status,
    new Date(t.started).toLocaleString() +
      " · " +
      Math.round(((t.ended ?? Date.now()) - t.started) / 1000) +
      "s",
    "Task tokens   " + n(count(t)),
    "Uncached input   " +
      n(u?.inputTokens) +
      "     Output   " +
      n(u?.outputTokens),
    "Cache reads   " +
      n(u?.cacheReadTokens || undefined) +
      "     Writes   " +
      n(u?.cacheWriteTokens || undefined),
    "Reasoning within output   " + n(u?.reasoningTokens),
    "Standard API estimate   " +
      (t.estimate == null
        ? "N/A"
        : "$" + t.estimate.toFixed(4) + " · excludes tier adjustments"),
    "Budget   " + summary(t.budget) + (t.stopped ? " · stop requested" : ""),
    ...t.windows.map(
      (r) =>
        (r.minutes === 300 ? "5h" : "Weekly") +
        " account-wide   " +
        (r.invalid
          ? "Window changed"
          : "+" + (r.used - r.baseline).toFixed(1) + " pp observed"),
    ),
    "Completed tools   " +
      n(t.tools || null) +
      "     Retries observed   " +
      n(t.retries || null),
  ];
}
