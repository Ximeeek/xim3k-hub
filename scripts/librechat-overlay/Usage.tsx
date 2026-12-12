import { useState } from 'react';
import { ChartNoAxesColumn, Clock, Coins, Layers, RefreshCw } from 'lucide-react';
import { Button } from '@librechat/client';
import { providerName } from './agentModel';
import type { AgentProvider, ProviderKindInfo, ProviderUsage } from './agentModel';
import { clampPercent, formatResetsIn, formatTokens, tokenSegments, totalTokens } from './agentUsageModel';
import { meterMoney, meterQuality } from './agentMeterModel';
import { Action, Empty, Mark, card, field, note, useData } from './shared';

type Data = { providers: AgentProvider[]; kinds: ProviderKindInfo[]; usage: Record<string, ProviderUsage> };

export default function Usage() {
  const { data, error, reload } = useData<Data>('usage');
  const [filter, setFilter] = useState('');
  if (error) return <p role="alert">{error} <Button onClick={reload}>Retry</Button></p>;
  if (!data) return <p role="status">Loading usage…</p>;
  const title = (p: AgentProvider) => providerName(p.kind, data.kinds) + ' · ' + p.label;
  const providers = data.providers.filter((p) => !filter || p.id === filter);
  const now = Date.now();
  return <div className="space-y-3">
    <div className="flex items-center gap-2">
      <select className={field} aria-label="Provider account" value={filter} onChange={(event) => setFilter(event.target.value)}>
        <option value="">All providers</option>
        {data.providers.map((p) => <option key={p.id} value={p.id}>{title(p)}</option>)}
      </select>
      <Action icon={RefreshCw} label="Refresh usage" onClick={reload} />
    </div>
    {!providers.length && <Empty icon={ChartNoAxesColumn}>No accounts yet.</Empty>}
    <div className="grid gap-3 lg:grid-cols-2">{providers.map((provider) => {
      const usage = data.usage[provider.id];
      return <section key={provider.id} className={card + ' min-w-0 space-y-3'} aria-label={title(provider)}>
        <h4 className="flex items-center gap-2 text-sm font-medium">
          <Mark kind={provider.kind} size={18} />
          <span className="min-w-0 flex-1 truncate" title={title(provider)}>{title(provider)}</span>
          {usage?.plan && <span className={note + ' shrink-0'}>{usage.plan}</span>}
        </h4>
        {!usage ? <p className={note}>No usage yet.</p> : <>
          {usage.windows.length ? usage.windows.map((limit) => <div key={limit.id} className="space-y-1">
            <div className="flex justify-between gap-2"><span>{limit.label}</span><span>{100 - clampPercent(limit.usedPercent)}% left</span></div>
            <div role="progressbar" aria-label={limit.label} aria-valuenow={clampPercent(limit.usedPercent)}
              className="bg-surface-hover h-2 overflow-hidden rounded-full">
              <div className={'h-full rounded-full ' + (limit.usedPercent >= 80 ? 'bg-status-error' : 'bg-status-success')}
                style={{ width: `${clampPercent(limit.usedPercent)}%` }} />
            </div>
            <p className={note + ' flex items-center gap-1'}><Clock size={12} aria-hidden="true" />{formatResetsIn(limit.resetsAt, now)}</p>
          </div>) : <p className={note}>{usage.unavailable ?? 'No limits reported.'}</p>}
          <dl className="bg-surface-secondary grid grid-cols-2 gap-2 rounded-lg p-2 text-sm">
            <div><dt className={note + ' flex items-center gap-1'}><Layers size={13} aria-hidden="true" />Total tokens</dt>
              <dd className="font-medium tabular-nums">{formatTokens(totalTokens(usage.totals))}</dd></div>
            <div><dt className={note + ' flex items-center gap-1'}><Coins size={13} aria-hidden="true" />Cost</dt>
              <dd className="font-medium tabular-nums">{usage.totals.runs ? meterMoney(usage.totals, usage.rate ?? null) : '—'}</dd></div>
          </dl>
          {usage.totals.runs > 0 && <p className={note}>{meterQuality(usage.totals)}. API-equivalent for subscriptions.</p>}
          <details className={note}><summary className="cursor-pointer py-2">Token details</summary>
            <dl className="grid grid-cols-2 gap-1">
              {tokenSegments(usage.totals).map(([label, amount]) => <div key={label} className="contents"><dt>{label}</dt><dd>{formatTokens(amount)}</dd></div>)}
            </dl>
          </details>
        </>}
      </section>;
    })}</div>
  </div>;
}

