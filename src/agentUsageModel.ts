import type { ProviderUsage, UsageTotals, UsageWindow } from "./agentModel";

/** T3 colours a window from 80% (warning) and 95% (critical). */
export const WARN_PERCENT = 80;
export const CRITICAL_PERCENT = 95;
export type UsageLevel = "ok" | "warn" | "critical";

export const clampPercent = (value: number) => (Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : 0);
export const usageLevel = (percent: number): UsageLevel => (percent >= CRITICAL_PERCENT ? "critical" : percent >= WARN_PERCENT ? "warn" : "ok");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** "2d 4h", "3h 12m", "9m" (T3 formatDuration). */
export function formatDuration(ms: number) {
  const left = Math.max(0, ms);
  const days = Math.floor(left / DAY);
  const hours = Math.floor((left % DAY) / HOUR);
  const minutes = Math.floor((left % HOUR) / MINUTE);
  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

/** "Resets in 3h 12m"; null when the provider reports no reset time. */
export function formatResetsIn(resetsAt: string | undefined, now: number) {
  const at = resetsAt ? Date.parse(resetsAt) : NaN;
  if (Number.isNaN(at)) return null;
  const left = at - now;
  return left <= 0 ? "Resets now" : left < MINUTE ? "Resets momentarily" : `Resets in ${formatDuration(left)}`;
}

/** Compact chip copy: "↻ 2h 43m". */
export function formatRefill(resetsAt: string | undefined, now: number) {
  const at = resetsAt ? Date.parse(resetsAt) : NaN;
  return Number.isNaN(at) ? null : `↻ ${formatDuration(at - now)}`;
}

/** Length of a window: session is 5h, weekly 7d, otherwise read from a label like "5-hour" or "7-day". */
export function windowSpan(w: Pick<UsageWindow, "kind" | "label">): number | null {
  if (w.kind === "session") return 5 * HOUR;
  if (w.kind === "weekly") return 7 * DAY;
  const [, n, unit] = /(\d+)\s*-?\s*(hour|day)/i.exec(w.label) ?? [];
  return n ? Number(n) * (unit.toLowerCase() === "hour" ? HOUR : DAY) : null;
}

/** How much of the window has elapsed (0-100) at `now`; null when length or reset time is unknown. */
export function elapsedPercent(w: UsageWindow, now: number) {
  const span = windowSpan(w);
  const at = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
  return span === null || Number.isNaN(at) ? null : clampPercent(100 - ((at - now) / span) * 100);
}

export type Pace = "ahead" | "on" | "under";
/** Spending faster (ahead), about as fast (on) or slower (under) than the window elapses, with 5 points of slack. */
export function paceOf(w: UsageWindow, now: number): Pace | null {
  const elapsed = elapsedPercent(w, now);
  if (elapsed === null) return null;
  const gap = clampPercent(w.usedPercent) - elapsed;
  return gap > 5 ? "ahead" : gap < -5 ? "under" : "on";
}

/** Windows grouped by the label part before " · ", keeping order. */
export function groupWindows(windows: readonly UsageWindow[]) {
  const groups: { name: string; items: UsageWindow[] }[] = [];
  for (const w of windows) {
    const cut = w.label.indexOf(" · ");
    const name = cut > 0 ? w.label.slice(0, cut) : "";
    const last = groups.find((g) => g.name === name);
    if (last) last.items.push(w); else groups.push({ name, items: [w] });
  }
  return groups;
}

/** Absolute reset time for tooltips: the time today, a weekday within a week, otherwise the date. */
export function formatResetsAt(resetsAt: string | undefined, now: number) {
  const at = resetsAt ? Date.parse(resetsAt) : NaN;
  if (Number.isNaN(at)) return null;
  const time = { hour: "numeric", minute: "2-digit" } as const;
  const date = new Date(at);
  if (new Date(now).toDateString() === date.toDateString()) return date.toLocaleTimeString(undefined, time);
  return date.toLocaleString(undefined, Math.abs(at - now) < 7 * DAY ? { weekday: "short", ...time } : { month: "short", day: "numeric", ...time });
}

/** "Updated just now" / "Updated 5m ago"; null for an unparsable stamp. */
export function formatUpdated(checkedAt: string, now: number) {
  const at = Date.parse(checkedAt);
  if (Number.isNaN(at)) return null;
  const age = now - at;
  return age < MINUTE ? "Updated just now" : `Updated ${formatDuration(age)} ago`;
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
/** 842, 12.4K, 3.1M. */
export const formatTokens = (count: number) => (count < 1000 ? String(Math.max(0, Math.round(count))) : compact.format(count));

/** Token kinds of a provider's totals, in display order. */
export const tokenSegments = (t: UsageTotals | undefined): [label: string, tokens: number][] =>
  [["Input", t?.inputTokens ?? 0], ["Output", t?.outputTokens ?? 0], ["Cache read", t?.cacheReadTokens ?? 0], ["Cache write", t?.cacheWriteTokens ?? 0]];
export const totalTokens = (t: UsageTotals | undefined) => tokenSegments(t).reduce((sum, [, tokens]) => sum + tokens, 0);

export function formatCost(costUsd: number | null) {
  if (costUsd === null || !Number.isFinite(costUsd)) return "-";
  return costUsd > 0 && costUsd < 0.01 ? "<$0.01" : `$${costUsd.toFixed(2)}`;
}

/** Highest used percentage across a provider's windows, or null when it reports none. */
export const peakWindow = (usage: Pick<ProviderUsage, "windows"> | undefined): UsageWindow | null =>
  usage?.windows.reduce<UsageWindow | null>((peak, w) => (!peak || clampPercent(w.usedPercent) > clampPercent(peak.usedPercent) ? w : peak), null) ?? null;

export const nearLimit = (usage: ProviderUsage | undefined) => {
  const peak = peakWindow(usage);
  return peak !== null && clampPercent(peak.usedPercent) >= WARN_PERCENT;
};

/** UTC dates match the keys written when the native usage ledger finalizes a turn. */
export function usageDays(now: number) {
  const end = Math.floor(now / DAY) * DAY;
  return Array.from({ length: 7 }, (_, index) =>
    new Date(end - (6 - index) * DAY).toISOString().slice(0, 10));
}

export function dailyUsage(usage: ProviderUsage, days: readonly string[]) {
  const history = usage.history ?? [];
  const datedRuns = history.reduce((count, row) =>
    count + Object.values(row.days).reduce((runs, day) => runs + day.runs, 0), 0);
  return {
    incomplete: datedRuns < usage.totals.runs,
    values: days.map(day => {
      const entries = history.flatMap(row => row.days[day] ? [row.days[day]] : []);
      return entries.length || datedRuns >= usage.totals.runs
        ? entries.reduce((sum, entry) => sum + totalTokens(entry), 0)
        : null;
    }),
  };
}

/** A reset timestamp identifies the quota window. Unknown boundaries cannot be compared. */
export function quotaDeduction(previous: UsageWindow, next: UsageWindow, checkedAt: string) {
  if (previous.id !== next.id || !previous.resetsAt || previous.resetsAt !== next.resetsAt ||
      !(Date.parse(checkedAt) < Date.parse(next.resetsAt))) return 0;
  return Math.max(0, clampPercent(next.usedPercent) - clampPercent(previous.usedPercent));
}

export function quotaState(id: string, usage?: ProviderUsage, model?: string | null, now = Date.now()) {
  const unknown = { status: "unknown", reason: "", five: undefined as UsageWindow | undefined };
  if (!usage || usage.providerId !== id || usage.unavailable) return unknown;
  const age = now - Date.parse(usage.checkedAt);
  const applicable = usage.windows.filter(w => (w.scope?.type === "account" ||
    (model && w.scope?.type === "model" && model === w.scope.id)) &&
    Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100);
  const five = applicable.find(w => w.durationMinutes === 300);
  const stale = !!usage.error || !(age >= 0 && age < 60000);
  if(!stale && usage.ordinary===false)return {status:"exhausted",reason:"Included usage unavailable on this account",five};
  if(!stale && usage.ordinary===true)return {status:"available",reason:"",five};
  if (!applicable.length) return unknown;
  const active = applicable.filter(w => !w.resetsAt || Date.parse(w.resetsAt) > now);
  const reasons = active.filter(w => w.usedPercent === 100 && !stale).map(w =>
    w.label + " · " + (w.resetsAt ? "Resets " + new Date(w.resetsAt).toLocaleString() : "Reset time unavailable"));
  if (stale && !reasons.length) return { ...unknown, status: "stale", five };
  return {
    status: reasons.length ? "exhausted" : active.length < applicable.length ? "reset pending" : "available",
    reason: reasons.length ? (stale ? "Last known quota exhausted · " : "Quota exhausted · ") + reasons.join(", ") : "",
    five,
  };
}
