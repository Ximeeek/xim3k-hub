import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, useToastContext } from '@librechat/client';
import type { ProviderKindInfo, ProviderUpdate } from './agentModel';
import { api, card, note } from './shared';

function ProviderVersion({ provider }: { provider: ProviderKindInfo }) {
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
        {data?.instructions && (!provider.installed || (data.outdated && !data.canUpdate)) &&
          <Button variant="outline" aria-label={label + ' update instructions'} onClick={instructions}>Instructions</Button>}
        {(isError || data?.error) && <Button variant="outline" disabled={isFetching} onClick={() => void refetch()}>Check again</Button>}
      </>}
    </div>
  </li>;
}

export default function ProviderUpdates({ kinds }: { kinds: ProviderKindInfo[] }) {
  return <section className={card} aria-label="Provider updates">
    <h4 className="mb-2 font-medium">Provider updates</h4>
    <ul>{kinds.map(provider => <ProviderVersion key={provider.kind} provider={provider} />)}</ul>
  </section>;
}
