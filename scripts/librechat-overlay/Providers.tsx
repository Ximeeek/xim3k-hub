import { useState } from 'react';
import { Bot, LogIn, Plus, Trash2, X } from 'lucide-react';
import { Button, Switch, useToastContext } from '@librechat/client';
import type { AgentProvider, ProviderKindInfo, ProviderStatus } from './agentModel';
import { Action, Mark, api, card, field, note, tile, useData, useOperation } from './shared';

export type ProviderData = {
  providers: AgentProvider[];
  kinds: ProviderKindInfo[];
  status: Record<string, ProviderStatus>;
};

const loginHint: Record<string, string> = {
  claude: 'Run /login in the console window.',
  codex: 'Complete codex login in the console window.',
};

export default function Providers() {
  const { data, setData, error, reload } = useData<ProviderData>('providers');
  const { busy, run } = useOperation();
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState('');
  const [adding, setAdding] = useState(false);
  const { showToast } = useToastContext();
  if (error) return <p role="alert">{error} <Button onClick={reload}>Retry</Button></p>;
  if (!data) return <p role="status">Loading providers…</p>;
  const update = (operation: string, body: object) =>
    run(async () => setData(await api<ProviderData>('providers/' + operation, body)));
  const kinds = new Map(data.kinds.map((entry) => [entry.kind, entry]));

  return <div className="space-y-3">
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {data.providers.map((provider) => {
        const { id } = provider;
        const entry = kinds.get(provider.kind);
        const status = data.status[id];
        const installed = status?.installed ?? entry?.installed;
        const statusLabel = status?.error || (installed ? status?.version || 'Installed' : 'Not installed');
        const update = installed && status?.outdated && status.latest ? status.latest : '';
        return <article key={id} className={card + ' flex min-w-0 flex-col gap-2'}>
          <div className="flex items-start gap-2">
            <Mark kind={provider.kind} size={26} />
            <div className="min-w-0 flex-1">
              <h4 className="truncate font-medium">{entry?.label ?? provider.kind}</h4>
              <p className={note + ' truncate'} title={provider.label}>{provider.label}</p>
            </div>
            <span className={'mt-1.5 size-2.5 shrink-0 rounded-full ' +
              (status?.error ? 'bg-status-error' : update ? 'bg-yellow-500' : installed ? 'bg-status-success' : 'bg-text-tertiary')}
              role="img" aria-label={update ? `${statusLabel}, update ${update} available` : statusLabel}
              title={update ? `${statusLabel} · update ${update} available` : statusLabel} />
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <div className="flex min-h-10 items-center gap-1 rounded-lg" title="Allow as sub-agent">
              <Bot size={17} aria-hidden="true" />
              <Switch aria-label={`Allow ${provider.label} as sub-agent`} checked={provider.allowSubAgent} disabled={busy}
                onCheckedChange={(allow) => void update('sub-agent', { id, allow })} />
            </div>
            <Action icon={LogIn} label="Log in" disabled={busy} onClick={() => void run(async () => {
              await api('providers/login', { id });
              showToast({ message: loginHint[provider.kind] || 'Sign in in the console window.', status: 'success' });
            })} />
            {provider.profileDir != null && <Action icon={Trash2} label="Remove account" disabled={busy}
              onClick={() => void update('remove', { id })} />}
          </div>
          {status?.error && <p role="alert" className={note + ' break-words'}>{status.error}</p>}
          {update && <p role="status" className={note + ' break-words text-yellow-600 dark:text-yellow-400'}>
            ⚠ Update available: {update} (installed {status?.version}). Update the CLI to get the latest models and fixes.
          </p>}
        </article>;
      })}
      <button type="button" className={tile + ' flex min-h-28 flex-col items-center justify-center gap-2 border-dashed'}
        aria-expanded={adding} disabled={busy} onClick={() => { setAdding(!adding); setKind(''); }}>
        <Plus size={27} strokeWidth={1.5} aria-hidden="true" />Add account
      </button>
    </div>
    {adding && <section className={card + ' space-y-2'} aria-label="Add account">
      <header className="flex items-center justify-between gap-2">
        <h4 className="font-medium">{kind ? kinds.get(kind)?.label : 'Choose provider'}</h4>
        <Action icon={X} label="Cancel" disabled={busy} onClick={() => setAdding(false)} />
      </header>
      {kind ? <form className="flex flex-wrap gap-2" onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          setData(await api<ProviderData>('providers/add', { kind, label }));
          setLabel('');
          setKind('');
          setAdding(false);
        });
      }}>
        <input autoFocus className={field + ' min-w-36 flex-1'} aria-label="Account label" placeholder="Account name"
          maxLength={60} value={label} onChange={(event) => setLabel(event.target.value)} />
        <Button type="submit" className="min-h-10 gap-2" disabled={busy || !label.trim()}>
          <Plus size={16} aria-hidden="true" />Add
        </Button>
        <Button variant="outline" type="button" disabled={busy} onClick={() => setKind('')}>Back</Button>
      </form> : <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
        {[...data.kinds].sort((a, b) => Number(b.installed) - Number(a.installed)).map((entry) =>
          <button key={entry.kind} type="button" className={tile + ' flex min-h-20 flex-col items-center justify-center gap-2 p-2 text-sm ' +
            (entry.installed ? '' : 'text-text-secondary grayscale')}
            title={entry.installed ? entry.label : 'Not installed'}
            aria-label={entry.installed ? entry.label : `${entry.label}, not installed`} onClick={() => setKind(entry.kind)}>
            <Mark kind={entry.kind} size={25} />{entry.label}
          </button>)}
      </div>}
    </section>}
  </div>;
}
