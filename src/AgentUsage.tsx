import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, KeyboardEvent } from "react";
import { Gauge, LoaderCircle, RefreshCw, TrendingDown, TrendingUp, X } from "lucide-react";
import { groupProviders, providerName } from "./agentModel";
import type { AgentProvider, ProviderUsage, UsageWindow } from "./agentModel";
import type { AgentStore } from "./agentStore";
import { closeOnBackdrop, useModal } from "./AgentDialog";
import { ProviderMark } from "./AgentChat";
import { Select } from "./Select";
import { clampPercent, elapsedPercent, formatCost, formatRefill, formatResetsAt, formatResetsIn, formatTokens, formatUpdated, groupWindows, nearLimit, paceOf, peakWindow, tokenSegments, totalTokens, usageLevel } from "./agentUsageModel";
import type { Pace } from "./agentUsageModel";

/** Re-renders every `ms` so "resets in" and "updated" copy ages without a new reading. */
function useNow(ms = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(id); }, [ms]);
  return now;
}

const PACE: Record<Pace, { label: string; Icon: typeof Gauge }> = {
  ahead: { label: "Ahead of pace: spending faster than the window elapses", Icon: TrendingUp },
  on: { label: "On pace with the window", Icon: Gauge },
  under: { label: "Under pace: headroom left for the rest of the window", Icon: TrendingDown },
};

/** Limit-window card: title and "% left" on the left, a pill bar with the reset chip and a now-marker on the right. */
function WindowCard({ window: w, title, now }: { window: UsageWindow; title: string; now: number }) {
  const used = clampPercent(w.usedPercent);
  const left = 100 - used;
  const elapsed = elapsedPercent(w, now);
  const pace = paceOf(w, now);
  const chip = formatRefill(w.resetsAt, now);
  const resetsIn = formatResetsIn(w.resetsAt, now);
  const at = formatResetsAt(w.resetsAt, now);
  const detail = [`${left}% left`, elapsed !== null && `${100 - elapsed}% of the window left`, resetsIn && (at ? `${resetsIn.replace(/^Resets in/, "resets in")} (${at})` : resetsIn.toLowerCase())].filter(Boolean).join(", ");
  return (
    <div className="agent-usage-win" data-level={usageLevel(used)}>
      <div className="agent-usage-info">
        <span className="agent-usage-title" title={title}>{title}</span>
        <span className="agent-usage-left"><strong>{left}%</strong><small>left</small>
          {pace && (() => { const { label, Icon } = PACE[pace]; return <span role="img" className="agent-usage-pace" aria-label={label} title={label}><Icon size={13} aria-hidden="true" /></span>; })()}
        </span>
      </div>
      <div className="agent-usage-bar" role="img" aria-label={`${title}: ${detail}`} title={at ? `${resetsIn} - ${at}` : detail}>
        <i className="agent-usage-fill" style={{ width: `${left}%` }} />
        {elapsed !== null && <i className="agent-usage-mark" style={{ left: `${100 - elapsed}%` }} aria-hidden="true" />}
        {chip && <span className="agent-usage-chip">{chip}</span>}
      </div>
    </div>
  );
}

/** Limit windows of one provider instance. Grouped by the label part before " · " when there are several groups. */
export function UsageBars({ usage, compact = false }: { usage: ProviderUsage | undefined; compact?: boolean }) {
  const now = useNow();
  if (!usage) return <p className="agent-usage-note">No usage reported yet.</p>;
  const groups = groupWindows(usage.windows);
  const headed = groups.length > 1;
  const updated = formatUpdated(usage.checkedAt, now);
  return (
    <div className="agent-usage-bars" data-compact={compact || undefined}>
      {usage.windows.length === 0
        ? <p className="agent-usage-note">{usage.unavailable ?? "This account exposes no usage limits."}</p>
        : groups.map((group) => (
          <div key={group.name} className="agent-usage-group">
            {headed && group.name && <h4 className="agent-usage-group-name">{group.name}</h4>}
            {group.items.map((w) => <WindowCard key={w.id} window={w} now={now} title={headed && group.name ? w.label.slice(group.name.length + 3) : w.label} />)}
          </div>))}
      {updated && <p className="agent-usage-updated">{updated}</p>}
    </div>
  );
}

const providerTitle = (p: Pick<AgentProvider, "kind" | "label">) => `${providerName(p.kind)} · ${p.label}`;

type Tab = "cost" | "tokens" | "limits";
const TABS: { id: Tab; label: string }[] = [{ id: "cost", label: "Cost" }, { id: "tokens", label: "Tokens" }, { id: "limits", label: "Limits" }];
const ENVIRONMENTS = [{ value: "device", label: "This device" }];

function ShareBar({ usage }: { usage: ProviderUsage | undefined }) {
  const parts = tokenSegments(usage?.totals);
  return (
    <div className="use-share">
      {totalTokens(usage?.totals) > 0 && <div className="use-share-bar" aria-hidden="true">
        {parts.map(([label, value], i) => value > 0 && <i key={label} style={{ flex: `${value} 1 0`, "--seg": i } as CSSProperties} />)}
      </div>}
      <ul aria-label="Token breakdown">
        {parts.map(([label, value], i) => <li key={label}><i style={{ "--seg": i } as CSSProperties} aria-hidden="true" /><span>{label}</span><b>{formatTokens(value)}</b></li>)}
      </ul>
    </div>
  );
}

/** Usage window: provider groups of limit cards, token breakdowns or cost, filtered by provider account. */
export function UsageDialog({ store, onClose }: { store: AgentStore; onClose: () => void }) {
  const modal = useModal(onClose);
  const { state, usage } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const now = useNow();
  const [tab, setTab] = useState<Tab>("limits");
  const [filter, setFilter] = useState("all");
  const [busy, setBusy] = useState(false);
  const refresh = () => { setBusy(true); void store.refreshUsage().finally(() => setBusy(false)); };
  useEffect(refresh, [store]);
  const groups = groupProviders(state.providers.filter((p) => filter === "all" || p.id === filter));
  const costs = groups.flatMap((g) => g.items.map((p) => usage[p.id]?.totals.costUsd ?? null)).filter((c): c is number => c !== null);
  const tokens = groups.reduce((sum, g) => sum + g.items.reduce((inner, p) => inner + totalTokens(usage[p.id]?.totals), 0), 0);
  const options = [{ value: "all", label: "All providers" }, ...state.providers.map((p) => ({ value: p.id, label: providerTitle(p) }))];
  return (
    <dialog {...modal} className="ag-dialog agent-usage-dialog" aria-label="Usage" onClick={closeOnBackdrop(onClose)}>
      <div className="ag-dialog-main">
        <header className="ag-dialog-head">
          <nav className="ag-crumb" aria-label="Usage breadcrumb">
            <h2>Usage</h2><i aria-hidden="true">/</i>
            <Select label="Environment" value="device" options={ENVIRONMENTS} onChange={() => undefined} /><i aria-hidden="true">/</i>
            <Select label="Provider account" value={options.some((o) => o.value === filter) ? filter : "all"} options={options} onChange={setFilter} />
          </nav>
          <div className="ag-dialog-actions">
            <div className="use-tabs" role="tablist" aria-label="Usage view">
              {TABS.map(({ id, label }) => <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>{label}</button>)}
            </div>
            <button type="button" className="icon-btn" aria-label="Refresh usage" title="Refresh" disabled={busy || !state.providers.length} onClick={refresh}>
              {busy ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <RefreshCw size={15} aria-hidden="true" />}
            </button>
            <button type="button" className="icon-btn" aria-label="Close usage" title="Close (Esc)" onClick={onClose}><X size={16} aria-hidden="true" /></button>
          </div>
        </header>
        <div className="ag-dialog-scroll">
          <div className="use-page" role="tabpanel" aria-label={TABS.find((t) => t.id === tab)?.label} aria-busy={busy}>
            {!groups.length ? <p className="use-empty">No provider accounts yet. Add one in Settings, Providers, to see its usage here.</p>
              : <>
                {tab === "cost" && costs.length > 0 && <p className="use-total"><span>Total cost</span><strong>{formatCost(costs.reduce((a, c) => a + c, 0))}</strong></p>}
                {tab === "tokens" && tokens > 0 && <p className="use-total"><span>Total tokens</span><strong>{formatTokens(tokens)}</strong></p>}
                {groups.map((g) => (
                  <section key={g.kind} className="use-group" data-kind={g.kind} aria-label={providerName(g.kind)}>
                    <h3><ProviderMark kind={g.kind} />{providerName(g.kind)}</h3>
                    {g.items.map((p) => {
                      const u = usage[p.id];
                      const name = g.items.length > 1 || tab !== "limits" ? <p className="use-instance">{p.label}{u?.plan && <span>{u.plan}</span>}</p> : null;
                      return (
                        <div key={p.id} className="use-instance-block">
                          {tab === "limits" ? <>
                            {name}
                            {!u ? <p className="use-note">{busy ? "Loading usage..." : "No usage reported yet."}</p>
                              : !u.windows.length ? <p className="use-note">{u.unavailable ?? "This account exposes no usage limits."}</p>
                              : u.windows.map((w) => <WindowCard key={w.id} window={w} now={now} title={w.label} />)}
                          </> : tab === "tokens"
                            ? <div className="use-card">{name}<ShareBar usage={u} /></div>
                            : <div className="use-card use-cost">{name}<strong data-empty={u?.totals.costUsd == null || undefined}>{u?.totals.costUsd == null ? "Not reported" : formatCost(u.totals.costUsd)}</strong></div>}
                        </div>);
                    })}
                  </section>))}
              </>}
          </div>
        </div>
      </div>
    </dialog>
  );
}

/** Composer footer gauge: peak window percentage, opening the same popup style as the model picker. */
export function UsageGauge({ store, provider }: { store: AgentStore; provider: AgentProvider }) {
  const usage = useSyncExternalStore(store.subscribe, () => store.getSnapshot().usage[provider.id]);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    void store.refreshUsage(provider.id);
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, store, provider.id]);
  const peak = peakWindow(usage);
  const used = peak ? clampPercent(peak.usedPercent) : null;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus(); }
  };
  return (
    <div className="agent-picker" ref={root}>
      <button ref={trigger} type="button" className="agent-tool-btn agent-usage-gauge" aria-haspopup="dialog" aria-expanded={open} data-level={used === null ? undefined : usageLevel(used)}
        aria-label={used === null ? "Usage limits" : `Usage limits: ${used}% used`} title="Usage limits" onClick={() => setOpen(!open)}>
        <Gauge size={13} aria-hidden="true" />{used !== null && <span>{used}%</span>}
      </button>
      {open && (
        <div className="agent-menu agent-usage-menu" role="dialog" aria-label="Usage limits" onKeyDown={onKeyDown}>
          <p className="agent-usage-menu-title">{providerTitle(provider)}{usage?.plan && ` · ${usage.plan}`}</p>
          <UsageBars usage={usage} compact />
        </div>
      )}
    </div>
  );
}

/** T3 "Usage limits" banner above the composer; shown once a window is 80% used, dismissible per session. */
export function UsageBanner({ store, provider, sessionKey }: { store: AgentStore; provider: AgentProvider; sessionKey: string }) {
  const usage = useSyncExternalStore(store.subscribe, () => store.getSnapshot().usage[provider.id]);
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (!nearLimit(usage) || dismissed === sessionKey) return null;
  return (
    <div className="agent-usage-banner" role="status">
      <Gauge size={14} className="agent-usage-banner-icon" aria-hidden="true" />
      <div className="agent-usage-banner-main">
        <p><strong>Usage limits</strong><span>{providerName(provider.kind)}{usage?.plan && ` · ${usage.plan}`}</span></p>
        <UsageBars usage={usage} compact />
      </div>
      <button type="button" className="agent-usage-banner-x" aria-label="Dismiss usage limits" title="Dismiss usage limits" onClick={() => setDismissed(sessionKey)}><X size={13} aria-hidden="true" /></button>
    </div>
  );
}
