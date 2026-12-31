import { PolicyMenu, Choices, type AccessOptions } from "./HubControls";
import { useReading, refresh as readQuota } from './Quota';
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import { Bot, LogIn, Plus, Trash2, X } from 'lucide-react';
import { Button, Switch, useToastContext } from '@librechat/client';
import type { AgentProvider, ProviderKindInfo, ProviderSignIn, ProviderStatus } from './agentModel';
import { Limits } from './Usage';
import ProviderUpdates, { InstallDialog } from './ProviderUpdates';
import './motion.css';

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

type SignInData = ProviderData & { signIn: ProviderSignIn | null };

function Defaults({id,kind}:{id:string;kind:string}) {
  const [state,set]=useState<AccessOptions>();
  const [error,fail]=useState(false);
  const load=(save?:string)=>api<AccessOptions>('providers/access',{id,save}).then(set).catch(()=>fail(true));
  useEffect(()=>{void load();},[id]);
  return <div className="flex items-center justify-between gap-2 text-xs">
    New chats in this workspace
    {error ? 'Access unavailable' : state && <PolicyMenu defaults options={state} kind={kind} change={load}/>}
  </div>;
}

function AccountQuota({ id, refresh }: { id: string; refresh: number }) {
  const usage = useReading(id);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const previous = useRef({ refresh, retry });

  useEffect(() => {
    let current = true;
    const force = previous.current.refresh !== refresh || previous.current.retry !== retry;
    previous.current = { refresh, retry };
    setLoading(true);
    setError('');
    void readQuota(id,force).then(result => {
      if (!current) return;

      setError(result?.error ?? (!result?.windows.length ? result?.unavailable ?? '' : ''));
    }, () => {
      if (current) setError('Could not read quota from this provider.');
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [id, refresh, retry]);

  if (loading && !usage) return <p role="status" className={note}>Loading quota…</p>;
  return <>
    <Limits usage={usage} lastKnown={Boolean(error)} animate />
    {loading && <span className="xim-quota-refresh" role="status">Refreshing quota…</span>}
    {error && (usage?.windows.length || !usage?.unavailable || usage.error) ? <div role="alert" className={note}>
      {error} <button type="button" className="underline" onClick={() => setRetry(n => n + 1)}>Retry quota</button>
    </div> : !usage?.windows.length && <p className={note}>{usage?.unavailable ?? 'Quota unavailable.'}</p>}
  </>;
}

export default function Providers() {
  const [quotaRefresh, setQuotaRefresh] = useState(0);
  const [removing, setRemoving] = useState('');
  const { data, setData, error, reload } = useData<ProviderData>('providers');
  const client = useQueryClient();
  const refreshModels = () => {
    void client.invalidateQueries([QueryKeys.endpoints]);
    void client.invalidateQueries([QueryKeys.models]);
  };
  const { busy, run } = useOperation();
  const [install, setInstall] = useState('');
  const [kind, setKind] = useState('');
  const [base, setBase] = useState('');
  const [key, setKey] = useState('');
  const [editing, setEditing] = useState('');
  const [editingLabel, setEditingLabel] = useState('');
  const [thinking, setThinking] = useState<Record<string,string>>({});
  const [models, setModels] = useState('');
  const [attempt, setAttempt] = useState<ProviderSignIn | null>(null);
  const [starting, setStarting] = useState(false);
  const [signInError, setSignInError] = useState('');
  const [signInCode, setSignInCode] = useState('');
  const [retryKind, setRetryKind] = useState('');
  const mutating = useRef(false);
  const reset = () => {
    setEditing(''); setEditingLabel(''); setThinking({}); setKind(''); setBase(''); setKey(''); setModels('');
  };
  const { showToast } = useToastContext();

  useEffect(() => {
    let mounted = true;
    let checking = false;
    const recheck = async () => {
      if (checking || mutating.current) return;
      checking = true;
      try {
        const { signIn, ...next } = await api<SignInData>('providers/sign-in');
        if (!mounted || mutating.current) return;
        if (signIn?.state === 'pending') {
          setAttempt(current => current?.state === 'pending' &&
            current.attemptId === signIn.attemptId && current.needsCode === signIn.needsCode &&
            current.canResume === signIn.canResume ? current : signIn);
          return;
        }
        setAttempt(null);
        if (!signIn) return;
        if (signIn.state === 'connected') {
          setData(next);
          reset();
          void client.invalidateQueries([QueryKeys.endpoints]);
          void client.invalidateQueries([QueryKeys.models]);
        } else {
          setSignInError(signIn.message);
          setRetryKind(signIn.kind);
        }
        await api('providers/sign-in/close', { attemptId: signIn.attemptId });
      } catch {
        if (mounted) setSignInError('Could not check sign-in. Return to Providers or try again.');
      } finally { checking = false; }
    };
    void recheck();
    const poll = attempt?.state === 'pending' ? setInterval(recheck, 750) : undefined;
    window.addEventListener('focus', recheck);
    if (window.parent !== window) window.parent.addEventListener('focus', recheck);
    return () => {
      mounted = false;
      clearInterval(poll);
      window.removeEventListener('focus', recheck);
      if (window.parent !== window) window.parent.removeEventListener('focus', recheck);
    };
  }, [attempt?.state, client, setData]);

  if (error) return <p role="alert">{error} <Button onClick={reload}>Retry</Button></p>;
  if (!data) return <p role="status">Loading providers…</p>;
  const changeAccount = (operation: string, body: object) =>
    run(async () => {
      setData(await api<ProviderData>('providers/' + operation, body));
      if (operation === 'configure') refreshModels();
      if (operation === 'remove') { setRemoving(''); refreshModels(); }
    });
  const groups = new Map<string, AgentProvider[]>();
  const kinds = new Map(data.kinds.map((entry) => [entry.kind, entry]));
  for (const provider of data.providers) {
    if (provider.kind !== 'api' && provider.profileDir == null && !kinds.get(provider.kind)?.installed) continue;
    const accounts = groups.get(provider.kind) ?? [];
    accounts.push(provider);
    groups.set(provider.kind, accounts);
  }

  const signIn = async (name: string) => {
    if (mutating.current) return;
    mutating.current = true;
    setStarting(true);
    setSignInError('');
    setRetryKind('');
    setSignInCode('');
    try {
      const result = await api<SignInData>('providers/sign-in', { kind: name });
      setAttempt(result.signIn);
    } catch (failure) {
      setRetryKind(name);
      setSignInError(failure instanceof Error ? failure.message : 'Could not start sign-in.');
    } finally {
      mutating.current = false;
      setStarting(false);
    }
  };

  const cancel = async () => {
    if (!attempt || mutating.current) return;
    mutating.current = true;
    try {
      await api('providers/sign-in/close', { attemptId: attempt.attemptId });
      setAttempt(null);
      setSignInCode('');
      setSignInError('Sign-in cancelled.');
      setRetryKind(attempt.kind);
    } catch {
      setSignInError('Could not cancel sign-in. Try again.');
    } finally { mutating.current = false; }
  };
  const apiForm = kind === 'api';
  const popular = Object.keys(names);
  return <div className="space-y-3">
    {install && <InstallDialog key={install} kind={install} label={kinds.get(install)?.label || install}
      close={() => setInstall('')} refresh={reload} connect={() => {
        setInstall('');
        if (popular.includes(install)) void signIn(install);
        else setKind(install);
      }}/>}
    <section className={card + ' xim-panel space-y-3'} aria-label="Add account">
      <header className="flex items-center justify-between">
        <h4 className="font-medium">Connect Provider</h4>
        {(attempt || kind) && <Action icon={X} label={attempt ? 'Cancel sign-in' : 'Close account form'} disabled={busy}
          onClick={() => attempt ? void cancel() : reset()} />}
      </header>
      {signInError && <p role="alert" className={note}>{signInError}</p>}
      {!attempt && retryKind && <Button variant="outline" type="button" disabled={starting}
        onClick={() => void signIn(retryKind)}>Retry sign-in</Button>}
      {attempt?.state === 'pending' && <div className="space-y-2">
        <p role="status" className={note}>{attempt.canResume
          ? 'Sign-in is pending. You can reopen the same authorization page.'
          : 'Waiting for the provider. A sign-in link is currently unavailable.'}</p>
        <div className="flex flex-wrap gap-2">
          {attempt.canResume ? <>
            <Button type="button" variant="outline" disabled={busy} onClick={() => void run(async () => {
              const url = await api<string>('providers/sign-in/link', { attemptId: attempt.attemptId });
              await navigator.clipboard.writeText(url);
              showToast({ message: 'Sign-in link copied.', status: 'success' });
            })}>Copy sign-in link</Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => void run(async () => {
              await api('providers/sign-in/open', { attemptId: attempt.attemptId });
            })}>Open browser again</Button>
          </> : <Button type="button" variant="outline" disabled={busy} onClick={() => void cancel()}>Cancel and retry</Button>}
        </div>
      </div>}
      {attempt?.state === 'pending' && attempt.needsCode ? <form className="space-y-2" onSubmit={event => {
        event.preventDefault();
        void run(async () => {
          await api('providers/sign-in/code', { attemptId: attempt.attemptId, code: signInCode });
          setSignInCode('');
          setSignInError('');
        });
      }}>
        <input className={field} type="password" autoComplete="off" maxLength={1024}
          aria-label="Google authorization code" placeholder="Google authorization code"
          value={signInCode} onChange={event => setSignInCode(event.target.value)} />
        <Button type="submit" disabled={busy || !signInCode.trim()}>Finish sign-in</Button>
      </form> : starting ? <p role="status" className={note}>Starting sign-in…</p>
       : attempt ? null : editing ? <form className="xim-panel space-y-3" onSubmit={event => {
        event.preventDefault();
        void run(async () => {
          setData(await api<ProviderData>('providers/configure', { id: editing, models, thinking }));
          refreshModels();
          reset();
        });
      }}>
        <h4>{label} · Models and deployments</h4>
        <p className={note}>One ID per line. Text chat only. Choose a thinking override only when your gateway documents the field.</p>
        <textarea required rows={5} aria-label="Model and deployment IDs" className={field} value={models} onChange={e => setModels(e.target.value)} />
        {[...new Set(models.split(/[,\n]/).map(s => s.trim()).filter(Boolean))].map(id =>
          <label key={id} className="block break-all">{id}
            <Choices label="Thinking override" value={thinking[id] || ''} onChange={value => setThinking({...thinking,[id]:value})}
              options={[{"value": "", "label": "Automatic \u00b7 Provider default if unknown"}, {"value": "unknown", "label": "Provider default"}, {"value": "unsupported", "label": "Unsupported"}, {"value": "always", "label": "Always on"}, {"value": "effort", "label": "reasoning_effort \u00b7 Low / Medium / High"}, {"value": "enabled", "label": "thinking.type \u00b7 Enabled"}, {"value": "disabled", "label": "thinking.type \u00b7 Disabled"}, {"value": "budget1024", "label": "thinking.budget_tokens \u00b7 1024"}, {"value": "budget4096", "label": "thinking.budget_tokens \u00b7 4096"}]}/>
          </label>)}
        <Button type="submit" disabled={busy}>Save models</Button>
        <Button type="button" variant="outline" onClick={reset}>Back</Button>
      </form> : kind ? <form className="xim-panel space-y-3" onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          const route = apiForm ? 'api' : 'add';
          const label = apiForm ? 'API account' : 'Account';
          setData(await api<ProviderData>('providers/' + route, apiForm ? { base, key, models, label } : { kind, label }));
          refreshModels();
          reset();
          showToast({ message: 'Account saved. Start a new chat to choose a model.', status: 'success' });
        });
      }}>
        <p className={note}>{apiForm ? 'API key' : kinds.get(kind)?.label}</p>
        {apiForm && <>
          <p className={note}>OpenAI-compatible text chat · Only use endpoints you trust with your key and chat history.</p>
          <input className={field} type="url" aria-label="Base URL" placeholder="https://example.com/v1" required
            value={base} onChange={(e) => { setBase(e.target.value); setKey(''); setModels(''); }} />
          <input className={field} type="password" autoComplete="off" aria-label="API key" placeholder="API key" required
            value={key} onChange={(e) => setKey(e.target.value)} />
          <Button type="button" variant="outline" disabled={busy || !key || !base}
            onClick={() => void run(async () => {
              const ids = await api<string[]>('providers/discover', { base, key, models: '' });
              setModels([...new Set([...models.split(/[,\n]/).map(s => s.trim()).filter(Boolean), ...ids])].join('\n'));
            })}>{busy ? 'Connecting…' : 'Detect models'}</Button>
          <textarea className={field} rows={4} required aria-label="Model IDs" placeholder="Or enter model IDs, one per line"
            value={models} onChange={(e) => setModels(e.target.value)} />
        </>}
        <div className="flex gap-2">
          <Button type="submit" disabled={busy}>Save account</Button>
          <Button variant="outline" type="button" disabled={busy} onClick={reset}>Back</Button>
        </div>
      </form> : <>
        <div className="grid gap-2 sm:grid-cols-2">
          {popular.map((name) => {
            const installed = kinds.get(name)?.installed;
            return <button key={name} type="button" className={tile + ' xim-tile flex items-center gap-3 text-left'} disabled={busy}
              onClick={() => installed ? void signIn(name) : setInstall(name)}>
              <span aria-hidden="true"><Mark kind={name} size={30} /></span>
              <span>{names[name]}<small className={note + ' block'}>
                {installed ? 'Sign in with browser' : 'Install ' + cliNames[name] + ' CLI'}
              </small></span>
            </button>;
          })}
        </div>
        <h5 className={note}>API keys</h5>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" className={tile + ' flex items-center gap-2'} onClick={() => {
            setBase('https://api.openai.com/v1'); setKind('api');
          }}><Mark kind="codex" />OpenAI API</button>
          <button type="button" className={tile + ' flex items-center gap-2'} onClick={() => setKind('api')}><Plus size={18} />Custom endpoint</button>
        </div>
        <details><summary className="cursor-pointer text-sm">Other CLI providers</summary>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {data.kinds.filter((entry) => !popular.includes(entry.kind) && entry.kind !== 'api').map((entry) =>
              <button key={entry.kind} type="button" className={tile + ' flex items-center gap-2'} onClick={() => entry.installed ? setKind(entry.kind) : setInstall(entry.kind)}>
                <Mark kind={entry.kind} />{entry.label}{!entry.installed && ' · Install CLI'}
              </button>)}
          </div>
        </details>
      </>}
    </section>
    <div className="flex items-center justify-between">
      <h4 className="font-medium">Connected providers</h4>
      <button className={note + ' hover:underline'} onClick={() => setQuotaRefresh(n => n + 1)}>Refresh limits</button>
    </div>
    {[...groups].map(([group, accounts]) => <section key={group} className="space-y-2">
      <h4 className="flex items-center gap-2 font-medium">
        <Mark kind={group} />
        {group === 'api' ? 'Custom endpoints' : names[group] ?? kinds.get(group)?.label ?? group}
        <span className={note}>{accounts.length}</span>
      </h4>
      <div className="grid gap-3 sm:grid-cols-2">
      {accounts.map((provider) => {
        const { id } = provider;
        const entry = kinds.get(provider.kind);
        const status = data.status[id];
        const installed = provider.kind === 'api' || (status?.installed ?? entry?.installed);
        const statusLabel = status?.error || (installed ? status?.version || 'Installed' : 'Not installed');
        return <article key={id} className={card + ' xim-provider-card flex min-w-0 flex-col gap-2'}>
          <div className="flex items-start gap-2">
            <Mark kind={provider.kind} size={20} />
            <div className="min-w-0 flex-1">
              <h4 className="truncate font-medium">{provider.kind === 'api' ? 'API key' : entry?.label ?? provider.kind}</h4>
              <p className={note + ' truncate'} title={provider.label}>{provider.label}</p>
            </div>
            <span className={'mt-1.5 size-2.5 shrink-0 rounded-full ' +
              (status?.error ? 'bg-status-error' : installed ? 'bg-status-success' : 'bg-text-tertiary')}
              role="img" aria-label={statusLabel} title={statusLabel} />
          </div>
          {provider.kind !== 'api' && <Defaults id={id} kind={provider.kind}/>}
          <div className="flex flex-wrap items-center gap-1">
            {provider.kind === 'api' ? <>
              <Switch aria-label={'Enable ' + provider.label} checked={provider.enabled !== false} disabled={busy}
                onCheckedChange={enabled => void changeAccount('configure', { id, enabled })} />
              {provider.enabled === false ? 'Off' : 'On'}
              <Button variant="outline" disabled={busy} onClick={() => void run(async () => {
                const config = await api<{models:string[],thinking:Record<string,string>}>('providers/settings',{id});
                setModels(config.models.join('\n')); setThinking(config.thinking); setEditingLabel(provider.label); setEditing(id);
              })}>Edit models</Button>
            </> : <div className="flex min-h-10 items-center gap-1 rounded-lg" title="Allow as sub-agent">
              <Bot size={17} aria-hidden="true" />
              <Switch aria-label={`Allow ${provider.label} as sub-agent`} checked={provider.allowSubAgent} disabled={busy}
                onCheckedChange={(allow) => void changeAccount('sub-agent', { id, allow })} />
            </div>}
            {provider.kind !== 'api' && <Action icon={LogIn} label="Log in" disabled={busy} onClick={() => void run(async () => {
              if (popular.includes(provider.kind)) return signIn(provider.kind);
              await api('providers/login', { id });
              showToast({ message: loginHint[provider.kind] || 'Sign in in the console window.', status: 'success' });
            })} />}
            <Action className="xim-delete" icon={Trash2} label={'Remove ' + provider.label} disabled={busy}
              onClick={() => setRemoving(id)} />
          </div>
          {removing === id && <div className="xim-panel space-y-2">
            <p className={note}>Remove {provider.label} from this workspace? Chats stay available. Any hub-managed login or API key for this provider will be deleted.</p>
            <div className="flex gap-2">
              <Button variant="destructive" disabled={busy} onClick={() => void changeAccount('remove', { id })}>Remove</Button>
              <Button variant="outline" disabled={busy} onClick={() => setRemoving('')}>Cancel</Button>
            </div>
          </div>}
          <div className="xim-quota-row"><AccountQuota id={id} refresh={quotaRefresh} /></div>
          {status?.error && <p role="alert" className={note + ' break-words'}>{status.error}</p>}
        </article>;
      })}
    </div>
    </section>)}
    <ProviderUpdates install={setInstall} kinds={data.kinds.filter(entry => entry.kind !== 'api')} />
  </div>;
}
