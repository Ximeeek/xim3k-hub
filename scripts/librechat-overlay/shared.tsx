import { forwardRef, useEffect, useState } from 'react';
import type { ComponentProps } from 'react';
import { Code2, Compass, Feather, Layers, MousePointer, Terminal } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { ProviderIcon, useToastContext } from '@librechat/client';
import { providerBrand } from './agentModel';

export const field = 'border-border-medium bg-surface-primary text-text-primary rounded-theme-control w-full border px-3 py-2 text-sm';
export const card = 'border-border-light bg-surface-primary rounded-xl border p-3';
export const tile = card + ' hover:bg-surface-hover focus-visible:outline-2 motion-safe:transition-colors';
export const dropZone = 'border-border-medium bg-surface-secondary rounded-xl border border-dashed motion-safe:transition-colors';

const localMarks: Record<string, LucideIcon> = {
  api: Terminal, cursor: MousePointer, opencode: Code2, pi: Compass, kiro: Layers, fx: Terminal, muse: Feather,
};

export function Mark({ kind, size = 20 }: { kind?: string; size?: number }) {
  const Icon = kind ? localMarks[kind] : undefined;
  if (Icon) return <Icon size={size} className="shrink-0" aria-hidden="true" />;
  const provider = providerBrand(kind);
  if (provider === 'custom') return <Terminal size={size} aria-hidden="true" />;
  return <ProviderIcon provider={provider} size={size} className="shrink-0" />;
}

Object.assign(globalThis, { __xim3kMark: Mark });

export const Action = forwardRef<HTMLButtonElement, ComponentProps<'button'> & {
  label: string; icon: LucideIcon;
}>(function Action({ label, icon: Icon, className = '', ...props }, ref) {
  return <button ref={ref} type="button" aria-label={label} title={label}
    className={'text-text-secondary hover:bg-surface-hover hover:text-text-primary inline-flex size-10 shrink-0 items-center justify-center rounded-lg focus-visible:outline-2 disabled:opacity-40 motion-safe:transition-colors ' + className}
    {...props}><Icon size={17} aria-hidden="true" /></button>;
});

export function Empty({ icon: Icon, children }: { icon: LucideIcon; children: string }) {
  return <div className="text-text-secondary flex flex-col items-center gap-2 p-5 text-center text-sm">
    <Icon size={30} strokeWidth={1.5} aria-hidden="true" />{children}
  </div>;
}
export const note = 'text-text-secondary text-xs';
export const code = 'bg-surface-secondary max-h-60 overflow-auto rounded-lg p-3 text-xs whitespace-pre-wrap';

export async function api<T>(route: string, body?: object): Promise<T> {
  const response = await fetch('/api/xim3k/' + route, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || 'The workspace request failed.');
  return result;
}

export function useOperation() {
  const { showToast } = useToastContext();
  const [busy, setBusy] = useState(false);
  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    try { await operation(); }
    catch (error) { showToast({ message: String(error), status: 'error' }); }
    finally { setBusy(false); }
  };
  return { busy, run };
}

export function useData<T>(route: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let active = true;
    api<T>(route).then(
      (value) => { if (active) setData(value); },
      (failure) => { if (active) setError(String(failure)); },
    );
    return () => { active = false; };
  }, [route, version]);
  return { data, setData, error, reload: () => { setError(''); setVersion((n) => n + 1); } };
}
