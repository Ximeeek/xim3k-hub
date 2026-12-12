import { useEffect, useState } from 'react';
import { Popover, PopoverContent, PopoverPortal, PopoverTrigger } from '@librechat/client';
import { useIsSubmitting } from '@librechat/chat/react';
import { useChatContext } from '~/Providers';
import type { AgentMeter } from './agentMeterModel';
import { meterMoney, meterQuality, summarizeMeter } from './agentMeterModel';
import { formatTokens, tokenSegments, totalTokens } from './agentUsageModel';
import { api, Mark, note } from './shared';

function UsageMeter({ busy }: { busy: boolean }) {
  const [data, setData] = useState<AgentMeter>();
  const [project, setProject] = useState(false);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      let active = busy;
      try {
        const value = await api<AgentMeter>('meter');
        if (stopped) return;
        active ||= value.active;
        setData(value);
      } catch {
        // The route may still be loading or the session may have been deleted.
      }
      if (!stopped) timer = setTimeout(read, active ? 250 : 1500);
    }
    void read();
    return () => { stopped = true; clearTimeout(timer); };
  }, [busy]);

  if (!data) return null;
  const chat = summarizeMeter(data.chat);
  if (!totalTokens(chat)) return null;
  const scope = project ? data.project : data.chat;
  const totals = project ? summarizeMeter(scope) : chat;
  const label = `${chat.estimatedTokens ? '≈' : ''}${formatTokens(totalTokens(chat))} tok`;
  return <Popover>
    <PopoverTrigger asChild>
      <button type="button" aria-label="Token and cost usage"
        className="text-text-secondary hover:text-text-primary hover:bg-surface-active-alt rounded-md px-1.5 py-0.5 text-xs font-normal tabular-nums">
        {label}{chat.costUsd != null && <> · <span className="whitespace-nowrap">{meterMoney(chat, data.rate)}</span></>}
      </button>
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent align="start" sideOffset={8} aria-label="Token and cost usage"
        className="w-[min(22rem,calc(100vw-1rem))] space-y-3 p-3 text-sm">
        <div role="group" aria-label="Usage scope" className="bg-surface-hover flex gap-1 rounded-lg p-1">
          {(['This chat', 'Whole project'] as const).map((label, index) =>
            <button key={label} type="button" aria-pressed={project === Boolean(index)}
              onClick={() => setProject(Boolean(index))}
              className="aria-pressed:bg-surface-primary hover:bg-surface-active-alt flex-1 rounded-md px-2 py-1">{label}</button>)}
        </div>
        <div className="flex flex-wrap justify-between gap-1 font-medium tabular-nums">
          <span>{formatTokens(totalTokens(totals))} tok</span><span>{meterMoney(totals, data.rate)}</span>
        </div>
        <dl className="grid grid-cols-2 gap-1 text-xs tabular-nums">
          {tokenSegments(totals).map(([label, amount]) => <div key={label} className="flex justify-between gap-2 pe-2">
            <dt className={note}>{label}</dt><dd>{amount.toLocaleString()}</dd>
          </div>)}
        </dl>
        <ul className="max-h-48 space-y-2 overflow-auto">
          {scope.map(({ sessionId, title, providerId, providerKind, model, totals }) =>
            <li key={JSON.stringify([sessionId, providerId, model])} className="border-border-light flex items-start gap-2 border-t pt-2">
              <Mark kind={providerKind} size={16} />
              <div className="min-w-0 flex-1">
                <p className="truncate" title={title}>{title}</p>
                <p className={note + ' break-all'}>{model || 'Default model'}</p>
                <p className={note}>{meterQuality(totals)}</p>
              </div>
              <div className="shrink-0 text-end tabular-nums">{formatTokens(totalTokens(totals))} tok
                <p className={note}>{meterMoney(totals, data.rate)}</p>
              </div>
            </li>)}
        </ul>
        <p className={note}>API-equivalent for subscriptions. {data.rate ? `NBP rate · ${data.rate.effectiveDate}` : 'PLN rate unavailable.'}</p>
        <details className={note}>
          <summary className="cursor-pointer">Pricing overrides</summary>
          <p className="break-all">{data.pricingPath}</p>
          <p>USD per million tokens. Restart to reload. Use * at the end for a model prefix.</p>
          <code className="break-all">{'{"model-id":{"input":1,"output":2,"cacheRead":0.1,"cacheWrite":1.25}}'}</code>
        </details>
      </PopoverContent>
    </PopoverPortal>
  </Popover>;
}

/** The meter sits on the newest assistant reply, so it follows the turn that is running. */
function AuthorMeter({ messageId }: { messageId: string }) {
  const { latestMessageId } = useChatContext();
  const busy = useIsSubmitting(0);
  return messageId === latestMessageId ? <UsageMeter busy={busy} /> : null;
}

(globalThis as { __xim3kAuthorMeter?: typeof AuthorMeter }).__xim3kAuthorMeter = AuthorMeter;

export default AuthorMeter;
