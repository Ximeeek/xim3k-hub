import { confirmHub } from "./HubControls";
import { useEffect, useRef, useState } from 'react';
import { Bot, FolderOpen, FolderPlus, Info, Save } from 'lucide-react';
import { Button, Popover, PopoverContent, PopoverTrigger, useToastContext } from '@librechat/client';
import type { ProjectSettings, VaultScan } from './agentModel';
import { serializeSelected, settingsDirty } from './projectSettingsModel';
import type { ProviderData } from './Providers';
import { Action, Empty, api, card, code, dropZone, field, note, useData, useOperation } from './shared';
import ProjectModel from './ProjectModel';
import VaultSettings from './Vault';

const pendingProjectEdits = new Set<() => boolean>();

export async function canDiscardProjectEdits() {
  return ![...pendingProjectEdits].some((dirty) => dirty()) || confirmHub('Discard unsaved changes?');
}

type ProjectData = ProviderData & {
  id: string;
  name: string;
  settings: ProjectSettings;
  rules: { text?: string; error?: string };
  defaultProviderId?: string;
};

function Editor({ project }: { project: ProjectData }) {
  const [saved, setSaved] = useState(project.settings);
  const [draft, setDraft] = useState(saved);
  const vaultKeys = useRef(new Map<string, string>());
  const autoPick = useRef(new Set<string>());
  const scans = useRef(new Map<string, VaultScan>());
  const { busy, run } = useOperation();
  const { showToast } = useToastContext();
  const dirty = settingsDirty(saved, draft);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    const hasEdits = () => dirtyRef.current;
    const warn = (event: BeforeUnloadEvent) => {
      if (!hasEdits()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    pendingProjectEdits.add(hasEdits);
    window.addEventListener('beforeunload', warn);
    return () => {
      pendingProjectEdits.delete(hasEdits);
      window.removeEventListener('beforeunload', warn);
    };
  }, []);

  const { orchestrator } = draft;
  const update = (patch: Partial<ProjectSettings['orchestrator']>) =>
    setDraft((current) => ({ ...current, orchestrator: { ...current.orchestrator, ...patch } }));

  const addVaults = (paths: string[]) => {
    const added = [...new Set(paths)].filter((path) => !draft.vaults.some((vault) => vault.path === path));
    if (!added.length) return;
    for (const path of added) autoPick.current.add(path);
    setDraft((current) => ({ ...current, vaults: [...current.vaults, ...added.map((path) => ({
      path, label: path.split(/[\\/]/).filter(Boolean).at(-1) ?? path, selected: [],
    }))] }));
  };
  const provider = project.providers.find(({ id }) =>
    id === (saved.orchestrator.providerId ?? project.defaultProviderId)) ?? project.providers[0];

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (busy || event.source !== window.parent || event.origin !== window.location.origin ||
        event.data?.type !== 'xim3k-vault-drop' || typeof event.data.token !== 'string') return;
      void run(async () => {
        const results = await api<{ path: string; scan?: VaultScan; error?: string }[]>('vault/drop', {
          projectId: project.id, token: event.data.token,
        });
        const paths: string[] = [];
        for (const { path, scan, error } of results) {
          if (scan) {
            scans.current.set(path, scan);
            paths.push(path);
          } else if (error) showToast({ message: error, status: 'error' });
        }
        addVaults(paths);
      });
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  });

  return <fieldset disabled={busy} className="min-w-0 space-y-3 px-1 pb-1">
    <div className={card + ' space-y-2'}>
      <div className="flex items-center justify-between gap-2">
        <h4 className="flex min-w-0 items-center gap-2 font-medium">
          <Bot size={19} aria-hidden="true" /><span className="truncate">{project.name}</span>
        </h4>
        <Popover>
          <PopoverTrigger asChild><Action icon={Info} label="Built-in rules" /></PopoverTrigger>
          <PopoverContent align="end" className="w-[min(34rem,82vw)]" aria-label="Built-in rules">
            {project.rules.error ? <p role="alert">{project.rules.error}</p> : <pre className={code}>{project.rules.text}</pre>}
          </PopoverContent>
        </Popover>
      </div>
      <ProjectModel project={project} value={orchestrator} update={update} disabled={busy} />
      <textarea className={field + ' min-h-20 resize-y'} rows={3} value={orchestrator.prompt}
        aria-label="Project prompt" placeholder="Guide your orchestrator…"
        onChange={(event) => update({ prompt: event.target.value })} />
    </div>
    <div data-vault-drop={project.id} className={dropZone + ' flex flex-wrap items-center justify-between gap-3 p-4 data-[drag-over=true]:border-text-primary data-[drag-over=true]:bg-surface-hover'}
      role="group" aria-label="Add vault">
      <div className="flex items-center gap-3">
        <FolderPlus size={32} strokeWidth={1.5} className="text-text-secondary" aria-hidden="true" />
        <span className="text-sm font-medium">Drop folder here</span>
      </div>
      <Button variant="outline" className="min-h-10 gap-2" onClick={() => void run(async () => {
        const path = await api<string | null>('vault/pick', { projectId: project.id });
        if (!path) return;
        if (draft.vaults.some((vault) => vault.path === path)) throw new Error('Vault already added.');
        addVaults([path]);
      })}><FolderOpen size={17} aria-hidden="true" />Browse</Button>
    </div>
    {draft.vaults.map((vault) => <VaultSettings key={vaultKeys.current.get(vault.path) ?? vault.path} projectId={project.id} vault={vault} initialScan={scans.current.get(vault.path)}
      autoPick={autoPick.current.has(vault.path)} onAutoPick={() => autoPick.current.delete(vault.path)}
      providerName={provider && ['claude', 'pi'].includes(provider.kind) && project.status[provider.id]?.installed !== false
        ? provider.label : undefined}
      onRemove={() => {
        autoPick.current.delete(vault.path);
        vaultKeys.current.delete(vault.path);
        setDraft((current) => ({ ...current, vaults: current.vaults.filter((item) => item.path !== vault.path) }));
      }}
      onSelect={(selected) => setDraft((current) => ({ ...current, vaults: current.vaults.map((item) =>
        item.path === vault.path ? { ...item, selected } : item) }))} />)}
    <div className="flex items-center gap-3">
      <Button disabled={!dirty} onClick={() => void run(async () => {
        const settings = { ...draft, vaults: draft.vaults.map((vault) => ({ ...vault, selected: serializeSelected(vault.selected) })) };
        const value = await api<ProjectSettings>('project', { projectId: project.id, settings });
        for (const [index, vault] of value.vaults.entries()) {
          const previous = draft.vaults[index].path;
          if (previous !== vault.path) vaultKeys.current.set(vault.path, vaultKeys.current.get(previous) ?? previous);
        }
        setSaved(value);
        setDraft((current) => ({
          ...value,
          vaults: value.vaults.map((vault, index) => ({ ...vault, selected: current.vaults[index].selected })),
        }));
      })} className="min-h-10 gap-2"><Save size={16} aria-hidden="true" />Save</Button>
      <span className={note} role="status">{busy ? 'Working…' : dirty ? 'Unsaved changes' : 'Settings saved'}</span>
    </div>
  </fieldset>;
}

export default function Project() {
  const { data, error, reload } = useData<ProjectData | null>('project');
  if (error) return <p role="alert">{error} <Button onClick={reload}>Retry</Button></p>;
  if (data === undefined) return <p role="status">Loading project settings…</p>;
  return data ? <Editor key={data.id} project={data} /> : <Empty icon={FolderOpen}>Open a project.</Empty>;
}

