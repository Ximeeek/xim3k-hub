import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '@librechat/client';
import type { AgentProvider, ProviderUsage, UsageTotals } from './agentModel';
import { clampPercent, formatCost, formatResetsIn, formatTokens, formatUpdated, tokenSegments, totalTokens } from './agentUsageModel';
import { meterQuality, summarizeMeter } from './agentMeterModel';
import { Action, Mark, field, note, useData } from './shared';

type Data = { providers: AgentProvider[]; usage: Record<string, ProviderUsage> };
const colors = ['#9985ee', '#41b89b', '#e69c56', '#639be9', '#df7399', '#98b457'];
const sum = (values: UsageTotals[]) => summarizeMeter(values.map(totals => ({ totals })));
const share = (value: number, total: number) => total ? (100 * value / total).toFixed(1) + '%' : '—';

export function Limits({ usage }: { usage?: ProviderUsage }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!usage?.windows.length) return;
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, [usage]);
  if (!usage?.windows.length) return null;
  return <div className="space-y-2">
    {usage.windows.map(limit => {
      const remaining = 100 - clampPercent(limit.usedPercent);
      const reset = formatResetsIn(limit.resetsAt, now);
      return <div key={limit.id} className="space-y-1">
        <div className="flex justify-between gap-2 text-xs"><span>{limit.label}</span><b>{remaining}% left</b></div>
        <div className="bg-surface-hover h-1.5 overflow-hidden rounded-full" role="progressbar"
          aria-label={limit.label + ' remaining'} aria-valuenow={remaining}>
          <div className={'xim-fill h-full rounded-full ' + (remaining <= 20 ? 'bg-status-error' : 'bg-status-success')}
            style={{ width: remaining + '%' }} />
        </div>
        {reset && <p className={note} title={limit.resetsAt}>{reset}</p>}
      </div>;
    })}
    <p className={note}>{[usage.plan, formatUpdated(usage.checkedAt, now), usage.unavailable].filter(Boolean).join(' · ')}</p>
  </div>;
}

function daily(usage: ProviderUsage, day: string) {
  return (usage.history ?? []).reduce((value, row) => value + totalTokens(row.days[day]), 0);
}

export default function Usage() {
  const { data, error, reload } = useData<Data>('usage');
  const [filter, setFilter] = useState('');
  const [group, setGroup] = useState<'Model' | 'Day'>('Model');
  const [hover, setHover] = useState<number>();
  if (error) return <p role="alert">{error} <Button onClick={reload}>Retry</Button></p>;
  if (!data) return <p role="status">Loading usage…</p>;
  const providers = data.providers.filter(p => data.usage[p.id]?.totals.runs || data.usage[p.id]?.windows.length);
  const selected = providers.filter(p => !filter || p.id === filter);
  const rows = selected.flatMap(p => data.usage[p.id].history ?? []);
  const totals = sum(selected.map(p => data.usage[p.id].totals));
  const tokens = totalTokens(totals);
  const days = Array.from({ length: 7 }, (_, i) => new Date(Date.now() - (6 - i) * 86400000).toISOString().slice(0, 10));
  const series = selected.map((p, i) => ({
    ...p, color: colors[i % colors.length], usage: data.usage[p.id],
    values: days.map(day => daily(data.usage[p.id], day)),
  }));
  const max = Math.max(3, ...series.flatMap(p => p.values));
  const parts = tokenSegments(totals);
  const groups = new Map<string, UsageTotals[]>();
  for (const row of rows) {
    const entries = group === 'Model' ? [[row.model || 'Default', row.totals] as const] : Object.entries(row.days);
    for (const [label, value] of entries) {
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label)!.push(value);
    }
  }
  const breakdown = [...groups].map(([label, values]) => ({ label, value: sum(values) }))
    .sort((a, b) => group === 'Model' ? totalTokens(b.value) - totalTokens(a.value) : b.label.localeCompare(a.label));
  const savings = selected.map(p => data.usage[p.id].totals.cacheSavingsUsd).filter((n): n is number => n != null);
  const dated = rows.flatMap(row => Object.values(row.days)).reduce((count, t) => count + totalTokens(t), 0);
  return <div className="xim-usage space-y-5">
    <div className="flex items-center gap-2">
      <select className={field} aria-label="Provider" value={filter} onChange={event => setFilter(event.target.value)}>
        <option value="">All providers</option>
        {providers.map(p => <option key={p.id} value={p.id}>{p.label} · {p.kind}</option>)}
      </select>
      <Action icon={RefreshCw} label="Refresh usage" onClick={reload} />
    </div>
    <div className="xim-overview" key={filter}>
      <section className="space-y-3">
        <div><strong className="text-3xl">{formatTokens(tokens)}</strong>
          <p className={note}>{new Set(rows.map(row => row.sessionId)).size} sessions · {totals.runs} runs</p></div>
        {series.map(p => <div key={p.id}>
          <div className="flex items-center gap-2"><i style={{ background: p.color }} /><Mark kind={p.kind} size={16} />
            <span className="flex-1 truncate" title={p.label}>{p.label}</span>
            <b>{formatTokens(hover == null ? totalTokens(p.usage.totals) : p.values[hover])}</b></div>
          <p className={note}>{new Set(p.usage.history?.map(row => row.sessionId)).size} sessions · {share(totalTokens(p.usage.totals), tokens)} · {formatCost(p.usage.totals.costUsd)}</p>
        </div>)}
      </section>
      <section className="min-w-0">
        <h4>Daily processed tokens</h4>
        <p className={note}>{hover == null ? 'Last 7 days · UTC' : days[hover] + ' · UTC'}</p>
        <svg viewBox="0 0 320 144" className="w-full" role="img" aria-label="Daily processed tokens by provider"
          onPointerLeave={() => setHover(undefined)} onPointerMove={event => {
            const rect = event.currentTarget.getBoundingClientRect();
            setHover(Math.max(0, Math.min(6, Math.round(((event.clientX - rect.left) / rect.width * 320 - 42) / 45))));
          }}>
          {[0, 1, 2, 3].map(i => <g key={i}>
            <path d={'M42 ' + (12 + 36 * i) + ' h270'} stroke="currentColor" opacity=".12" />
            <text x="37" y={15 + 36 * i} textAnchor="end">{formatTokens(max * (3 - i) / 3)}</text>
          </g>)}
          {series.map(p => <polyline key={p.id} fill="none" stroke={p.color} strokeWidth="2" strokeLinejoin="round"
            points={p.values.map((n, i) => (42 + i * 45) + ',' + (120 - n / max * 108)).join(' ')} />)}
          {hover != null && <path d={'M' + (42 + hover * 45) + ' 12 v108'} stroke="currentColor" opacity=".35" />}
          {[0, 3, 6].map(i => <text key={i} x={42 + i * 45} y="138" textAnchor={i === 6 ? 'end' : 'middle'}>{days[i].slice(5)}</text>)}
        </svg>
      </section>
    </div>
    {!tokens && <p className={note}>Usage will appear after your first completed chat.</p>}
    {dated < tokens && <p className={note}>Earlier runs without dates are included in totals and model history only.</p>}
    <section className="space-y-2">
      <h4>Tokens by type</h4>
      <div className="flex h-2 overflow-hidden rounded-full">{parts.map(([name, value], i) =>
        <div key={name} style={{ flex: value, background: colors[i] }} />)}</div>
      <div className="flex flex-wrap gap-3">{parts.map(([name, value], i) =>
        <span key={name}><i style={{ background: colors[i] }} /> {name} <b>{formatTokens(value)}</b></span>)}</div>
      <p>{formatCost(totals.costUsd)} · {meterQuality(totals)}</p>
      {!!savings.length && <p className={note}>Estimated cache savings · {formatCost(savings.reduce((a, b) => a + b, 0))} on priced reads</p>}
    </section>
    <section>
      <header className="flex items-center gap-2"><h4 className="flex-1">Breakdown</h4>
        {(['Model', 'Day'] as const).map(mode => <button key={mode} aria-pressed={group === mode} onClick={() => setGroup(mode)}>{mode}</button>)}
      </header>
      <table key={group} className="xim-panel w-full"><thead><tr><th>{group}</th><th>Cost</th><th>Share</th><th>Tokens</th></tr></thead>
        <tbody>{breakdown.map(({ label, value }) => <tr key={label}>
          <td>{label}</td><td>{value.costUsd == null ? 'Unpriced' : formatCost(value.costUsd)}</td>
          <td>{share(totalTokens(value), tokens)}</td><td>{formatTokens(totalTokens(value))}</td>
        </tr>)}</tbody>
      </table>
    </section>
    {series.filter(p => p.usage.windows.length).map(p => <section key={p.id} className="space-y-2">
      <h4>{p.label}</h4><Limits usage={p.usage} />
    </section>)}
  </div>;
}
