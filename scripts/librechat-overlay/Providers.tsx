import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import { Bot, LogIn, Plus, Trash2, X } from 'lucide-react';
import { Button, Switch, useToastContext } from '@librechat/client';
import type { AgentProvider, ProviderKindInfo, ProviderStatus } from './agentModel';
import { Limits } from './Usage';
import type { ProviderUsage } from './agentModel';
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

const names: Record<string, string> = { codex: 'OpenAI', claude: 'Claude', gemini: 'Antigravity', grok: 'Grok' };
const cliNames: Record<string, string> = { codex: 'Codex', claude: 'Claude Code', gemini: 'agy', grok: 'Grok' };

export default function Providers() {
  const limits = useData<{ usage: Record<string, ProviderUsage> }>('usage');
  const [removing, setRemoving] = useState('');
  const { data, setData, error, reload } = useData<ProviderData>('providers');
  const client = useQueryClient();
  const refreshModels = () => {
    void client.invalidateQueries([QueryKeys.endpoints]);
    void client.invalidateQueries([QueryKeys.models]);
    limits.reload();
  };
  const { busy, run } = useOperation();
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState('');
  const [adding, setAdding] = useState(true);
  const [account, setAccount] = useState('');
  const [base, setBase] = useState('');
  const [key, setKey] = useState('');
  const [models, setModels] = useState('');
  const [waiting, setWaiting] = useState('');
  const reset = () => {
    setKind(''); setAccount(''); setLabel(''); setBase(''); setKey(''); setModels('');
  };
  const { showToast } = useToastContext();
  if (error) return <p role="alert">{error} <Button onClick={reload}>Retry</Button></p>;
  if (!data) return <p role="status">Loading providers…</p>;
  const changeAccount = (operation: string, body: object) =>
    run(async () => {
      setData(await api<ProviderData>('providers/' + operation, body));
      if (operation === 'remove') { setRemoving(''); refreshModels(); }
    });
  const kinds = new Map(data.kinds.map((entry) => [entry.kind, entry]));

  const signIn = (name: string) => void run(async () => {
    setWaiting(name);
    try {
      const result = await api<ProviderData & { id: string }>('providers/sign-in', { kind: name });
      setData(result);
      setAccount(result.id);
      setKind(name);
      setLabel(names[name]);
    } finally { setWaiting(''); }
  });
  const apiForm = kind === 'api';
  const popular = Object.keys(names);
  return <div className="space-y-3">
    {adding && <section className={card + ' xim-panel space-y-3'} aria-label="Add account">
      <header className="flex items-center justify-between">
        <h4 className="font-medium">{account ? 'Connected · Name this account' : apiForm ? 'API key' : kind ? kinds.get(kind)?.label : 'Connect a provider'}</h4>
        <Action icon={X} label="Close" disabled={busy} onClick={() => { reset(); setAdding(false); }} />
      </header>
      {waiting ? <p role="status" className={note}>Finish signing in in your browser. This window will update automatically.</p>
      : kind ? <form className="xim-panel space-y-3" onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          const route = account ? 'rename' : apiForm ? 'api' : 'add';
          setData(await api<ProviderData>('providers/' + route, apiForm ? { base, key, models, label } : { kind, label, id: account }));
          refreshModels();
          reset(); setAdding(false);
          showToast({ message: 'Account saved. Start a new chat to choose a model.', status: 'success' });
        });
      }}>
        <input autoFocus className={field} aria-label="Account name" placeholder="Account name" required
          maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} />
        {apiForm && <>
          <p className={note}>OpenAI-compatible text chat · Only use endpoints you trust with your key and chat history.</p>
          <input className={field} type="url" aria-label="Base URL" placeholder="https://example.com/v1" required
            value={base} onChange={(e) => { setBase(e.target.value); setKey(''); setModels(''); }} />
          <input className={field} type="password" autoComplete="off" aria-label="API key" placeholder="API key" required
            value={key} onChange={(e) => setKey(e.target.value)} />
          <Button type="button" variant="outline" disabled={busy || !key || !base}
            onClick={() => void run(async () => {
              const ids = await api<string[]>('providers/discover', { base, key, models: '' });
              setModels([...new Set(ids)].join('\n'));
            })}>{busy ? 'Connecting…' : 'Detect models'}</Button>
          <textarea className={field} rows={4} required aria-label="Model IDs" placeholder="Or enter model IDs, one per line"
            value={models} onChange={(e) => setModels(e.target.value)} />
        </>}
        <div className="flex gap-2">
          <Button type="submit" disabled={busy || !label.trim()}>Save account</Button>
          <Button variant="outline" type="button" disabled={busy} onClick={reset}>Back</Button>
        </div>
      </form> : <>
        <div className="grid gap-2 sm:grid-cols-2">
          {popular.map((name) => {
            const installed = kinds.get(name)?.installed;
            return <button key={name} type="button" className={tile + ' xim-tile flex items-center gap-3 text-left'} disabled={busy || !installed}
              onClick={() => signIn(name)}>
              <span aria-hidden="true"><Mark kind={name} size={30} /></span>
              <span>{names[name]}<small className={note + ' block'}>
                {installed ? 'Sign in with browser' : 'Requires ' + cliNames[name] + ' CLI'}
              </small></span>
            </button>;
          })}
        </div>
        <h5 className={note}>API keys</h5>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" className={tile + ' flex items-center gap-2'} onClick={() => {
            setBase('https://api.openai.com/v1'); setLabel('OpenAI API'); setKind('api');
          }}><Mark kind="codex" />OpenAI API</button>
          <button type="button" className={tile + ' flex items-center gap-2'} onClick={() => setKind('api')}><Plus size={18} />Custom endpoint</button>
        </div>
        <details><summary className="cursor-pointer text-sm">Other CLI providers</summary>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {data.kinds.filter((entry) => !popular.includes(entry.kind) && entry.kind !== 'api').map((entry) =>
              <button key={entry.kind} type="button" className={tile + ' flex items-center gap-2'} onClick={() => setKind(entry.kind)}>
                <Mark kind={entry.kind} />{entry.label}{!entry.installed && ' · Install CLI'}
              </button>)}
          </div>
        </details>
      </>}
    </section>}
    <div className="flex items-center justify-between">
      <h4 className="font-medium">Connected providers</h4>
      <button className={note + ' hover:underline'} onClick={limits.reload}>Refresh limits</button>
    </div>
    <div className="grid gap-3 sm:grid-cols-2">
      {data.providers.filter((p) => p.profileDir != null || kinds.get(p.kind)?.installed).map((provider) => {
        const { id } = provider;
        const entry = kinds.get(provider.kind);
        const status = data.status[id];
        const installed = provider.kind === 'api' || (status?.installed ?? entry?.installed);
        const statusLabel = status?.error || (installed ? status?.version || 'Installed' : 'Not installed');
        const update = installed && status?.outdated && status.latest ? status.latest : '';
        return <article key={id} className={card + ' xim-provider-card flex min-w-0 flex-col gap-2'}>
          <div className="flex items-start gap-2">
            <Mark kind={provider.kind} size={26} />
            <div className="min-w-0 flex-1">
              <h4 className="truncate font-medium">{provider.kind === 'api' ? 'API key' : entry?.label ?? provider.kind}</h4>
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
                onCheckedChange={(allow) => void changeAccount('sub-agent', { id, allow })} />
            </div>
            {provider.kind !== 'api' && <Action icon={LogIn} label="Log in" disabled={busy} onClick={() => void run(async () => {
              await api('providers/login', { id });
              showToast({ message: loginHint[provider.kind] || 'Sign in in the console window.', status: 'success' });
            })} />}
            <Action icon={Trash2} label={'Remove ' + provider.label} disabled={busy}
              onClick={() => setRemoving(id)} />
          </div>
          {removing === id && <div className="xim-panel space-y-2">
            <p className={note}>Remove {provider.label} from this workspace? Chats stay available. Any hub-managed login or API key for this provider will be deleted.</p>
            <div className="flex gap-2">
              <Button disabled={busy} onClick={() => void changeAccount('remove', { id })}>Remove</Button>
              <Button variant="outline" disabled={busy} onClick={() => setRemoving('')}>Cancel</Button>
            </div>
          </div>}
          <Limits usage={limits.data?.usage[id]} />
          {status?.error && <p role="alert" className={note + ' break-words'}>{status.error}</p>}
          {update && <p role="status" className={note + ' break-words text-yellow-600 dark:text-yellow-400'}>
            ⚠ Update available: {update} (installed {status?.version}). Update the CLI to get the latest models and fixes.
          </p>}
        </article>;
      })}
      {!adding && <Button variant="outline" onClick={() => setAdding(true)}><Plus size={16} /> Add account</Button>}
    </div>
  </div>;
}
