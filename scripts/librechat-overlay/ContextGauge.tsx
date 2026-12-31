import { useEffect, useState } from 'react';
import { Popover, PopoverContent, PopoverPortal, PopoverTrigger } from '@librechat/client';
import type { TConversation } from 'librechat-data-provider';
import { contextWindow } from './agentMeterModel';

type Reading = { used:number; capacity:number|null; at:number };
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
  const label = data ? data.percent + '% context used' : 'Context usage unavailable';
  return <Popover>
    <PopoverTrigger asChild>
      <button type="button" aria-label={label} title={label} className="text-text-secondary hover:bg-surface-hover rounded-md px-2 py-1 text-xs tabular-nums">
        {data ? data.percent + '%' : 'Context —'}
      </button>
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent align="end" sideOffset={8} className="w-[min(19rem,calc(100vw-1rem))] space-y-2 p-3 text-sm">
        {data ? <>
          <strong>{data.used.toLocaleString()} / {data.capacity.toLocaleString()} tokens</strong>
          <meter className="block w-full" aria-label="Context used" min={0} max={data.capacity} value={data.used}/>
          <p>{data.remaining.toLocaleString()} tokens remaining</p>
        </> : <strong>{label}</strong>}
        {reading && <p className="text-text-secondary text-xs">Latest Codex request · {new Date(reading.at).toLocaleString()}</p>}
      </PopoverContent>
    </PopoverPortal>
  </Popover>;
}
