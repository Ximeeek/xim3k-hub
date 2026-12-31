import { useEffect, useState } from 'react';
import { Popover, PopoverContent, PopoverPortal, PopoverTrigger } from '@librechat/client';
import type { TConversation } from 'librechat-data-provider';
import { contextWindow } from './agentMeterModel';

type Reading = { source:string; effectiveModel?:string; model?:string; used:number; capacity:number|null; at:number };
export default function ContextGauge({conversation}:{conversation:TConversation|null}) {
  const id = conversation?.conversationId;
  const [snapshot, set] = useState<{id:string; context:Reading|null}>();
  useEffect(() => {
    const receive = (e:MessageEvent) => {
      if (e.source === parent && e.origin === location.origin && e.data?.type === 'xim3k-context') set(e.data);
    };
    window.addEventListener('message', receive);
    parent.postMessage({type:'xim3k-context-ready'}, location.origin);
    return () => window.removeEventListener('message', receive);
  }, [id]);
  const reading = id && snapshot?.id === id ? snapshot.context : null;
  const data = reading && contextWindow(reading.used, reading.capacity);
  const count = reading?.used.toLocaleString();
  const overflow = data && data.used > data.capacity;
  const label = data ? data.percent + '% context used' + (overflow ? ' · Over capacity' : '') :
    reading ? count + ' tokens · capacity not reported' : 'No context reading received for this conversation';
  return <Popover>
    <PopoverTrigger asChild>
      <button type="button" aria-label={label} title={label} className="text-text-secondary hover:bg-surface-hover rounded-md px-2 py-1 text-xs tabular-nums">
        {data ? (overflow ? '⚠ ' : '') + data.percent + '%' : reading ? count + ' tokens' : 'Context —'}
      </button>
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent align="end" sideOffset={8} className="w-[min(19rem,calc(100vw-1rem))] space-y-2 p-3 text-sm">
        {data ? <>
          <strong>{data.used.toLocaleString()} / {data.capacity.toLocaleString()} tokens</strong>
          <div role="meter" aria-label="Context used" aria-valuetext={label} aria-valuemin={0} aria-valuemax={data.capacity}
            aria-valuenow={Math.min(data.used,data.capacity)} className="h-1.5 overflow-hidden rounded-full bg-surface-hover">
            <div className={'h-full motion-safe:transition-all ' + (overflow ? 'bg-red-500' : 'bg-green-500')}
              style={{width:Math.min(data.percent,100)+'%'}}/>
          </div>
          {overflow && <strong role="alert">Over capacity</strong>}
          <p>{data.remaining.toLocaleString()} tokens remaining</p>
        </> : <strong>{label}</strong>}
        {reading && <p className="text-text-secondary text-xs">Last observed · {reading.source} · {reading.effectiveModel || reading.model || "default model"} · {new Date(reading.at).toLocaleString()}</p>}
      </PopoverContent>
    </PopoverPortal>
  </Popover>;
}
