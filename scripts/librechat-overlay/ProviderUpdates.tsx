import { useEffect, useRef, useState } from 'react';
import { OGDialog, OGDialogContent, OGDialogHeader, OGDialogTitle } from '@librechat/client';
import { Download, ExternalLink, LoaderCircle } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, useToastContext } from '@librechat/client';
import type { ProviderKindInfo, ProviderUpdate } from './agentModel';
import { Mark, api, card, note } from './shared';

type Job = { stage: string; cancellable: boolean; operationId: string };
function useJob(kind: string, active: boolean) {
  return useQuery<Job | null>(['xim3k', 'cli-job', kind], () => api('providers/job', { kind }),
    { retry: false, refetchOnMount: 'always', refetchInterval: job => active || job ? 750 : false });
}
function Progress({ kind, job }: {kind: string; job?: Job | null}) {
  const cancel = useMutation(() => api('providers/cancel', {kind, operationId: job?.operationId}));
  return <div role="status" className="flex items-center gap-2 text-sm">
    <LoaderCircle size={16} className="motion-safe:animate-spin"/>{job?.stage || 'Preparing…'}
    {job?.cancellable && <Button variant="outline" disabled={cancel.isLoading} onClick={() => cancel.mutate()}>Cancel</Button>}
  </div>;
}

export function InstallDialog({kind, label, close, connect, refresh}: {
  kind: string; label: string; close: () => void; connect: () => void; refresh: () => void;
}) {
  const client = useQueryClient();
  const key = ['xim3k','provider-update',kind];
  const [error,setError] = useState('');
  const status = useQuery<ProviderUpdate>(key, () => api('providers/update-status',{kind}), {retry:false});
  const install = useMutation(() => api<ProviderUpdate>('providers/install',{kind}), {
    onMutate: () => setError(''),
    onSuccess: result => { client.setQueryData(key,result); refresh(); },
    onError: (e:Error) => setError(e.message),
  });
  const job = useJob(kind,install.isLoading);
  const previous=useRef(false);
  useEffect(()=>{
    if(previous.current && job.data===null) { void status.refetch(); refresh(); }
    previous.current=!!job.data;
  },[job.data]);
  const info = status.data;
  return <OGDialog open onOpenChange={open => {if (!open) close();}}>
    <OGDialogContent className="w-11/12 max-w-md space-y-4 rounded-2xl p-6">
      <OGDialogHeader><OGDialogTitle><span className="flex items-center gap-3"><Mark kind={kind} size={26}/>{label} CLI</span></OGDialogTitle></OGDialogHeader>
      {info?.installed ? <><p role="status">Installed · {info.installed}</p><Button onClick={connect}>Continue to sign-in</Button></> :
        install.isLoading || job.data ? <Progress kind={kind} job={job.data}/> : <>
          {status.isLoading && <p role="status">Checking package…</p>}
          {info?.package && !info.limitation && <>
            <p className="text-sm">Install {info.package} by {info.publisher} for your Windows account using WinGet. WinGet verifies the download and resolves required dependencies.</p>
            <Button className="w-full gap-2" onClick={() => install.mutate()}><Download size={16}/>{error ? 'Retry installation' : 'Install automatically'}</Button>
          </>}
          {(error || info?.limitation || status.isError) && <p role="alert" className={note}>{error || info?.limitation || 'Package lookup failed.'}</p>}
          <Button className="w-full gap-2" variant="outline" onClick={() => void api('providers/instructions',{kind}).catch(() => setError('Could not open instructions.'))}><ExternalLink size={16}/>Install manually</Button>
          <Button variant="outline" onClick={() => {refresh(); void status.refetch();}}>Check again</Button>
        </>}
    </OGDialogContent>
  </OGDialog>;
}

function ProviderVersion({ provider, install }: { provider: ProviderKindInfo; install:(kind:string)=>void }) {
  const { kind, label } = provider;
  const queryKey = ['xim3k', 'provider-update', kind];
  const client = useQueryClient();
  const { showToast } = useToastContext();
  const { data, isFetching, isError, refetch } = useQuery<ProviderUpdate>(
    queryKey,
    () => api('providers/update-status', { kind }),
    { staleTime: 60_000, retry: false },
  );
  const update = useMutation(() => api<ProviderUpdate>('providers/update', { kind }), {
    onSuccess: result => {
      client.setQueryData(queryKey, result);
      if (!result.error) showToast({ message: label + ' version verified.', status: 'success' });
    },
    onError: (error: Error) => showToast({ message: error.message, status: 'error' }),
  });
  const instructions = () => void api('providers/instructions', { kind }).catch(() =>
    showToast({ message: 'Could not open the official update instructions.', status: 'error' }),
  );

  const job = useJob(kind,update.isLoading);
  const previous = useRef(false);
  useEffect(() => {
    if (previous.current && job.data === null) void refetch();
    previous.current = !!job.data;
  }, [job.data,refetch]);
  const current = data?.installed && !data.outdated && !data.error && !data.canUpdate;
  return <li className="flex flex-wrap items-center justify-between gap-2 border-t border-border-light py-2">
    <div className="min-w-0">
      <strong className="text-sm">{label}</strong>
      {isFetching && !data ? <p role="status" className={note}>Checking versions…</p> :
        <p className={note}>
          Installed {data?.installed ?? (provider.installed ? 'version unavailable' : 'CLI missing')}
          {' · '}Available {data?.available ?? 'version unavailable'}
        </p>}
      {(isError || data?.error) && <p role="alert" className={note}>{data?.error ?? 'Could not check versions.'}</p>}
    </div>
    <div className="flex gap-2">
      {update.isLoading ? <span role="status" className={note}>Updating…</span> : <>
        {data?.canUpdate && <Button variant="outline" aria-label={'Update ' + label} onClick={() => update.mutate()}>Update</Button>}
        {current && <span className={note}>{data?.installed === data?.available ? 'Up to date' : 'Installed'}</span>}
        {!provider.installed && !data?.installed && <Button variant="outline" onClick={() => install(kind)}>Install</Button>}
        {data?.instructions && data.installed && data.outdated && !data.canUpdate &&
          <Button variant="outline" aria-label={label + ' update instructions'} onClick={instructions}>Instructions</Button>}
        {(isError || data?.error) && <Button variant="outline" disabled={isFetching} onClick={() => void refetch()}>Check again</Button>}
      </>}
    </div>
  </li>;
}

export default function ProviderUpdates({ kinds, install }: { kinds: ProviderKindInfo[]; install:(kind:string)=>void }) {
  return <section className={card} aria-label="Provider updates">
    <h4 className="mb-2 font-medium">Provider updates</h4>
    <ul>{kinds.map(provider => <ProviderVersion install={install} key={provider.kind} provider={provider} />)}</ul>
  </section>;
}
