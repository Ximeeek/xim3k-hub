import { Toggle } from "./HubControls";
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useGetEndpointsQuery } from '~/data-provider';
import { quotaState, quotaDeduction } from './agentUsageModel';
import type { ProviderUsage, UsageWindow } from './agentModel';
import { api } from './shared';

const preference = 'xim3k-live-five-hour';
const readings = new Map<string, ProviderUsage>();
const pending = new Map<string, Promise<ProviderUsage | null>>();
const listeners = new Set<() => void>();
let visible = true;
let live = localStorage.getItem(preference) === '1';
const notify = () => listeners.forEach(fn => fn());
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
function record(item: ProviderUsage) {
  const prior = readings.get(item.providerId);
  if (!prior || Date.parse(item.checkedAt) >= Date.parse(prior.checkedAt)) readings.set(item.providerId,item);
}
window.addEventListener('message', event => {
  if (event.origin !== location.origin || event.source !== parent || event.data?.type !== 'xim3k-usage') return;
  visible = event.data.visible;
  event.data.usage.forEach(record);
  notify();
});
export function refresh(id: string, force=false) {
  const request = pending.get(id);
  if (request) return request;
  const next = api<ProviderUsage | null>('providers/quota',{id,force}).then(item => {
    if (item?.providerId === id) { record(item); notify(); }
    return item;
  }).finally(()=>pending.delete(id));
  pending.set(id,next);
  return next;
}
export function useReading(id: string) {
  return useSyncExternalStore(subscribe,()=>readings.get(id));
}
export function LiveSetting() {
  const enabled = useSyncExternalStore(subscribe,()=>live);
  return <label className="flex items-center justify-between gap-3">Show live 5-hour quota
    <Toggle label="Show live quota" checked={enabled} onChange={value=>{
      live = value;
      localStorage.setItem(preference,live?'1':'0');
      notify();
    }}/>
  </label>;
}
const queue = new Set<string>();
let running = 0;
function drain() {
  while (running < 3 && queue.size) {
    const id = queue.values().next().value!;
    queue.delete(id);
    running++;
    void refresh(id).catch(()=>{}).finally(()=>{running--; drain()});
  }
}
type Account = {ximGroup?:string; ximGroupStart?:boolean; ximQuota?:ProviderUsage; ximAccount?:string; ximModels?:Record<string,string>};
export function quotaDenied(data:unknown, endpoint:string, model?:string) {
  const account = (data as Record<string,Account> | undefined)?.[endpoint];
  const id = account?.ximAccount;
  return id && quotaState(id,readings.get(id) ?? account?.ximQuota,account?.ximModels?.[model ?? ''] ?? model).reason;
}

export function useQuota(endpoint?: string|null, model?:string|null, selected=false) {
  const {data} = useGetEndpointsQuery();
  const config = (data as Record<string,Account> | undefined)?.[endpoint ?? ''];
  const id = config?.ximAccount ?? '';
  const usage = useReading(id) ?? config?.ximQuota;
  const enabled = useSyncExternalStore(subscribe,()=>live);
  const active = useSyncExternalStore(subscribe,()=>visible);
  const [,tick] = useState(0);
  const state = quotaState(id, usage, config?.ximModels?.[model ?? ''] ?? model);
  useEffect(()=>{
    if (!active || !id) return;
    if (!selected) {
      if (!model && !pending.has(id) && (!usage || Date.now()-Date.parse(usage.checkedAt)>=60000)) {
        queue.add(id);
        drain();
      }
      if (!model && usage) {
        const reset = Math.min(...usage.windows.filter(w=>w.usedPercent===100)
          .map(w=>Date.parse(w.resetsAt ?? '')).filter(t=>t>Date.now()));
        if (Number.isFinite(reset) && reset-Date.now()<8*86400000) {
          const timer = window.setTimeout(()=>{
            tick(n=>n+1);
            if (!document.hidden) void refresh(id,true).catch(()=>{});
          },reset-Date.now()+50);
          return ()=>clearTimeout(timer);
        }
      }
      return;
    }
    let timer:number;
    const update = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      tick(n=>n+1);
      const item = readings.get(id);
      const age = item ? Date.now()-Date.parse(item.checkedAt) : Infinity;
      const reset = Math.min(...(item?.windows ?? []).map(w=>Date.parse(w.resetsAt ?? '')).filter(t=>t>Date.now()));
      if (age >= 60000) void refresh(id).catch(()=>{});
      const wait = age >= 60000 ? (item?.error ? 180000 : 61000) : 61000-age;
      if (enabled || item?.windows.some(w=>w.usedPercent===100 && age<60000)) {
        timer = window.setTimeout(()=>{
          if (!document.hidden && Date.now() >= reset) void refresh(id,true).catch(()=>{});
          update();
        },Math.min(wait,reset-Date.now()+50));
      }
    };
    update();
    document.addEventListener('visibilitychange',update);
    return ()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',update)};
  },[selected,id,model,enabled,active,usage?.checkedAt]);
  return {...state,group:config?.ximGroupStart ? config.ximGroup : undefined,id,enabled,usage,account:endpoint};
}
export function QuotaStrip({quota:q}: {quota:ReturnType<typeof useQuota>}) {
  const previous = useRef<{id:string;w:UsageWindow}|undefined>(undefined);
  const [delta,setDelta] = useState(0);
  const w = q.five;
  useEffect(()=>{
    const old = previous.current;
    previous.current = w ? {id:q.id,w} : undefined;
    const change = w && old?.id===q.id && q.status==='available'
      ? quotaDeduction(old.w,w,q.usage!.checkedAt) : 0;
    setDelta(change);
    if (change) {
      const timer = setTimeout(()=>setDelta(0),1400);
      return ()=>clearTimeout(timer);
    }
  },[q.id,w?.id,w?.usedPercent,w?.resetsAt,q.status]);
  const left = w ? 100-w.usedPercent : 0;
  const number = useRef<HTMLSpanElement>(null);
  const identity = [q.id,w?.id,w?.resetsAt].join('/');
  const prior = useRef({identity,left});
  useEffect(()=>{
    const from = prior.current;
    prior.current = {identity,left};
    const node = number.current;
    if (!node) return;
    const show = (value:number) => { node.textContent = value>0 && value<1 ? '<1' : String(Math.round(value)); };
    if (from.identity !== identity || from.left === left || document.documentElement.dataset.motion !== 'full') {
      show(left);
      return;
    }
    const start = performance.now();
    let frame:number;
    const draw = (t:number) => {
      const progress = Math.min(1, Math.max(0,(t-start)/245));
      show(from.left+(left-from.left)*(1-(1-progress)**3));
      if (progress<1) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return ()=>cancelAnimationFrame(frame);
  },[identity,left,q.enabled]);
  if (!q.enabled && !q.reason) return null;
  return <div className="text-text-secondary flex items-center justify-end gap-2 text-xs">
    {q.reason && <button type="button" className="truncate text-red-500" title={q.reason} onClick={()=>void refresh(q.id,true).catch(()=>{})}>{q.reason} · Refresh</button>}
    {q.enabled && <span key={q.id + '/' + w?.id} className="flex h-6 shrink-0 items-center gap-2" tabIndex={0}
      title={q.usage ? q.account+' · '+q.status+' · Updated '+new Date(q.usage.checkedAt).toLocaleString()+' · '+(w?.resetsAt ? 'Resets '+new Date(w.resetsAt).toLocaleString() : 'Reset time unavailable') : undefined}>
      {w ? <>{q.status==='stale' || q.status==='reset pending' ? 'Last known ' : ''}5h · <span><span ref={number}/>% left</span>
        <span role="meter" aria-label="Five-hour quota remaining" aria-valuenow={left} aria-valuemin={0} aria-valuemax={100} className="h-1 w-16 overflow-hidden rounded bg-neutral-500/30">
          <span className="xim-remaining block h-full origin-left bg-emerald-500" style={{transform:'scaleX('+left/100+')'}}/>
        </span>
        {delta>0 && <span>−{delta} pp</span>}
      </> : '5-hour quota unavailable'}
    </span>}
  </div>;
}
