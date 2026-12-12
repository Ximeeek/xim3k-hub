import { useEffect, useState } from 'react';
import { Gauge, RefreshCw } from 'lucide-react';
import { CustomMenu, CustomMenuItem, CustomMenuSeparator } from '~/components/Chat/Menus/Endpoints/CustomMenu';
import { currentChoice, effortLabel, modelChoices, providerName, reconcileEffort } from './agentModel';
import type { ModelsState, ModelChoice, ProjectSettings } from './agentModel';
import type { ProviderData } from './Providers';
import { Action, Mark, api, note } from './shared';

type Settings = ProjectSettings['orchestrator'];
const popup = 'z-[150] pointer-events-auto max-h-[45dvh] sm:max-h-[45dvh]';
const triggerClass = 'disabled:opacity-45';

export default function ProjectModel({ project, value, update, disabled }: {
  project: ProviderData & { defaultProviderId?: string };
  value: Settings;
  update: (patch: Partial<Settings>) => void;
  disabled: boolean;
}) {
  const [accounts, setAccounts] = useState<Record<string, ModelsState>>({});
  const [opened, setOpened] = useState(false);
  const providerId = value.providerId ?? project.defaultProviderId;
  const provider = project.providers.find(({ id }) => id === providerId);
  const state = providerId ? accounts[providerId] : undefined;

  const load = (id: string, force = false) => {
    setAccounts((current) => ({ ...current, [id]: { loading: true, error: '', models: current[id]?.models ?? [] } }));
    void api<ModelsState>('models', { id, force }).then(
      (result) => setAccounts((current) => ({ ...current, [id]: result })),
      (error) => setAccounts((current) => ({ ...current, [id]: { loading: false, models: [], error: String(error) } })),
    );
  };
  useEffect(() => {
    for (const { id } of project.providers) {
      if ((opened || id === providerId) && !accounts[id]) load(id);
    }
  }, [accounts, opened, project.providers, providerId]);

  const choices = modelChoices(state?.models ?? []);
  const selected = value.model === 'default' ? null : value.model;
  const model = selected === null ? currentChoice(choices, null) : choices.find(({ id }) => id === selected);
  const efforts = model?.efforts ?? [];
  const option = (account: string | null, choice?: ModelChoice) => {
    const id = choice?.id ?? null;
    return <CustomMenuItem key={id ?? 'default'} name="model" value={JSON.stringify([account, id])}
      className="min-h-10" onClick={() => update({
        providerId: account, model: id,
        effort: (account ?? project.defaultProviderId) === providerId && choice ? reconcileEffort(value.effort, choice) : null,
      })}>{choice?.name ?? 'Default model'}</CustomMenuItem>;
  };

  return <>
    <div className="flex flex-wrap items-center gap-2">
      <div className="max-w-full min-w-0">
        <CustomMenu dropdown onOpenChange={setOpened} popoverClassName={popup} values={{ model: JSON.stringify([value.providerId, selected]) }}
          trigger={<button type="button" className={triggerClass} aria-label="Select a model" title="Select a model" disabled={disabled} />}
          label={<span className="flex min-w-0 items-center gap-2 text-start">
            <Mark kind={provider?.kind} /><span className="truncate">{provider ? model?.name ?? selected ?? 'Default model' : value.providerId ? 'Unavailable account' : 'Default model'}</span>
          </span>}>
          {option(null)}
          {project.providers.map((account) => {
            const catalog = accounts[account.id];
            const models = modelChoices(catalog?.models ?? []);
            return <div key={account.id} role="group" aria-label={account.label}>
              <CustomMenuSeparator />
              <div className={'flex items-center gap-2 px-2 py-2 ' + note}>
                <Mark kind={account.kind} size={16} />{providerName(account.kind, project.kinds)} · {account.label}
              </div>
              {(!catalog || catalog.loading) ? <p className={note + ' px-2'} role="status">Loading models…</p> : <>
                {!models.some(({ id }) => id === null) && option(account.id)}
                {models.map((choice) => option(account.id, choice))}
              </>}
              {catalog?.error && <CustomMenuItem className="min-h-10" title={catalog.error} onClick={() => load(account.id, true)}>Retry models</CustomMenuItem>}
            </div>;
          })}
        </CustomMenu>
      </div>
      <div>
        <CustomMenu dropdown popoverClassName={popup} values={{ effort: value.effort ?? '' }}
          trigger={<button type="button" className={triggerClass} aria-label="Effort" title="Effort" disabled={disabled || (!efforts.length && !value.effort)} />}
          label={<span className="flex items-center gap-2"><Gauge size={17} aria-hidden="true" />
            {value.effort ? effortLabel(value.effort) : 'Auto effort'}
          </span>}>
          <CustomMenuItem name="effort" value="" className="min-h-10" onClick={() => update({ effort: null })}>Auto effort</CustomMenuItem>
          {[...new Set([...(value.effort ? [value.effort] : []), ...efforts])].map((effort) =>
            <CustomMenuItem key={effort} name="effort" value={effort} className="min-h-10"
              onClick={() => update({ effort })}>{effortLabel(effort)}</CustomMenuItem>)}
        </CustomMenu>
      </div>
    </div>
    {state?.error && <div role="alert" className={'flex items-center gap-2 ' + note}>
      {state.error}<Action icon={RefreshCw} label="Retry models" disabled={disabled} onClick={() => providerId && load(providerId, true)} />
    </div>}
  </>;
}
