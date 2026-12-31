import { confirmHub } from "./HubControls";
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, FileText, Folder, FolderOpen, Minus, Plus, RefreshCw, Sparkles, X } from 'lucide-react';
import type { DragEvent } from 'react';
import type { SkillSuggestProgress, Vault, VaultScan } from './agentModel';
import { buildVaultTree, coveringEntry, mergeSkillSuggestions, selectAll, serializeSelected, toggleSelection } from './projectSettingsModel';
import type { VaultFolder } from './projectSettingsModel';
import { Action, Empty, api, card, dropZone, field, note, useOperation } from './shared';

export default function VaultSettings({ projectId, vault, initialScan, autoPick, onAutoPick, providerName, onSelect, onRemove }: {
  projectId: string; vault: Vault; initialScan?: VaultScan; autoPick: boolean; onAutoPick: () => void; providerName?: string;
  onSelect: (selected: string[]) => void; onRemove: () => void;
}) {
  const [scan, setScan] = useState(initialScan);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(!initialScan);
  const [query, setQuery] = useState('');
  const [dragging, setDragging] = useState<'notes' | 'skills'>();
  const drag = useRef<{ from: 'notes' | 'skills'; path: string }>();
  const { busy, run } = useOperation();
  useEffect(() => {
    if (initialScan) return;
    let active = true;
    api<VaultScan>('vault/scan', { projectId, path: vault.path }).then(
      (value) => { if (active) setScan(value); },
      (failure) => { if (active) setError(String(failure)); },
    ).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [projectId, vault.path, initialScan]);

  const [picking, setPicking] = useState(false);
  const [undo, setUndo] = useState(false);
  const [progress, setProgress] = useState<SkillSuggestProgress>();
  const [pickError, setPickError] = useState('');
  const selection = useRef(vault.selected);
  selection.current = vault.selected;
  const select = useRef(onSelect);
  select.current = onSelect;
  const applySelection = (paths: string[]) => {
    selection.current = paths;
    select.current(paths);
  };
  const lastPick = useRef(new Set<string>());
  const excluded = useRef(new Set<string>());
  const activeJob = useRef<{ id?: string; stop: () => void; wake: () => void }>();
  const startPicking = async () => {
    if (activeJob.current) return;
    let stopped = false;
    let wake = () => {};
    const job = {
      id: undefined as string | undefined,
      wake: () => wake(),
      stop: () => {
        stopped = true;
        wake();
        if (job.id) void api('vault/suggest/cancel', { projectId, jobId: job.id }).catch(() => {});
      },
    };
    activeJob.current = job;
    setPicking(true);
    setProgress(undefined);
    setPickError('');
    const additions = new Set<string>();
    const seen = new Set<string>();
    try {
      const { jobId } = await api<{ jobId: string }>('vault/suggest', { projectId, path: vault.path });
      job.id = jobId;
      if (stopped) { job.stop(); return; }
      while (!stopped) {
        const value = await api<SkillSuggestProgress>('vault/suggest/poll', { projectId, jobId });
        if (stopped) return;
        setProgress(value);
        const fresh = value.selected?.filter((path) => {
          if (seen.has(path)) return false;
          seen.add(path);
          return true;
        }) ?? [];
        const merged = mergeSkillSuggestions(selection.current, fresh, excluded.current);
        if (merged.added.length) {
          for (const path of merged.added) additions.add(path);
          lastPick.current = additions;
          setUndo(true);
          applySelection(merged.selected);
        }
        if (value.status !== 'running') break;
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, 750);
          wake = () => { window.clearTimeout(timer); resolve(); };
        });
      }
    } catch (failure) {
      if (!stopped) setPickError(String(failure));
    } finally {
      if (activeJob.current === job) activeJob.current = undefined;
      if (!stopped) setPicking(false);
    }
  };

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const job = activeJob.current;
      if (job?.id && event.source === window.parent && event.origin === window.location.origin &&
        event.data?.type === 'xim3k-skill-suggest' && event.data.progress?.jobId === job.id) job.wake();
    };
    window.addEventListener('message', receive);
    const timer = autoPick ? window.setTimeout(() => { onAutoPick(); void startPicking(); }, 0) : undefined;
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('message', receive);
      activeJob.current?.stop();
      activeJob.current = undefined;
    };
    // These callbacks use refs for edits and are scoped to this vault's mount.
  }, [projectId]);

  const notes = scan?.notes;
  const tree = useMemo(() => buildVaultTree(notes ?? []), [notes]);
  const search = query.trim().toLowerCase();
  const visible = useMemo(() => search
    ? buildVaultTree(notes?.filter(({ path, title, description }) =>
      [path, title, description].some((value) => value.toLowerCase().includes(search))) ?? [])
    : tree, [notes, search, tree]);
  const selected = useMemo(() => new Set(vault.selected), [vault.selected]);
  const titles = useMemo(() => new Map(notes?.map(({ path, title }) => [path, title])), [notes]);
  const count = notes?.filter(({ path }) => coveringEntry(selected, path) !== undefined).length ?? 0;
  const name = (path: string) => titles.get(path) || path.split('/').filter(Boolean).at(-1) || path;
  const manual = (next: string[], removed?: string) => {
    const old = new Set(selection.current);
    const selected = new Set(next);
    if (removed) excluded.current.add(removed);
    for (const { path } of notes ?? []) {
      if (coveringEntry(selected, path) === undefined && coveringEntry(old, path) !== undefined) {
        excluded.current.add(path);
      }
    }
    for (const path of lastPick.current) {
      const entry = coveringEntry(selected, path);
      if (entry !== path) lastPick.current.delete(path);
    }
    setUndo(lastPick.current.size > 0);
    applySelection(next);
  };
  const change = (path: string, add: boolean) =>
    manual(toggleSelection(tree, selection.current, path, add), add ? undefined : path);
  const stop = () => { drag.current = undefined; setDragging(undefined); };
  const dragProps = (from: 'notes' | 'skills', path: string) => ({
    draggable: !busy,
    onDragStart: (event: DragEvent) => {
      // LibreChat's global drag backend cancels unregistered drag sources.
      event.stopPropagation();
      drag.current = { from, path };
      setDragging(from);
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-xim3k-skill', path);
    },
    onDragEnd: (event: DragEvent) => { event.stopPropagation(); stop(); },
  });
  const target = (to: 'notes' | 'skills') => ({
    onDragOver: (event: DragEvent) => {
      if (drag.current && drag.current.from !== to) {
        event.stopPropagation();
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
      }
    },
    onDrop: (event: DragEvent) => {
      const item = drag.current;
      if (!item || item.from === to) return;
      event.stopPropagation();
      event.preventDefault();
      change(item.path, to === 'skills');
      stop();
    },
  });
  const action = (path: string, title: string) => {
    const entry = coveringEntry(selected, path);
    const inherited = scan?.truncated && entry !== undefined && entry !== path;
    return <Action icon={inherited ? Check : entry === undefined ? Plus : Minus}
      label={inherited ? `Included: ${title}` : `${entry === undefined ? 'Add' : 'Remove'} ${title}`}
      disabled={busy || inherited} onClick={() => change(path, entry === undefined)} />;
  };
  const branch = (folder: VaultFolder) => <ul className="ps-3">
    {folder.folders.map((child) => <li key={child.path} className="relative">
      <details className="group/folder" key={child.path + (search ? ':search' : '')} open={search ? true : undefined}>
        <summary {...dragProps('notes', child.path)} title={child.path}
          className="hover:bg-surface-hover flex min-h-10 cursor-grab list-none select-none items-center gap-2 rounded-lg pe-11 ps-1">
          <ChevronRight size={13} className="shrink-0 group-open/folder:rotate-90 motion-safe:transition-transform" aria-hidden="true" />
          <Folder size={16} className="shrink-0" aria-hidden="true" /><span className="truncate">{child.name}</span>
        </summary>
        {branch(child)}
      </details>
      <div className="absolute end-0 top-0">{action(child.path, child.name)}</div>
    </li>)}
    {folder.notes.map((item) => <li key={item.path} {...dragProps('notes', item.path)}
      className="hover:bg-surface-hover flex cursor-grab select-none items-center gap-2 rounded-lg ps-1" title={item.description || item.path}>
      <FileText size={16} className="shrink-0" aria-hidden="true" />
      <span className="flex-1 truncate">{item.title || item.path}</span>{action(item.path, name(item.path))}
    </li>)}
  </ul>;
  return <section className={card + ' space-y-2'} aria-label={vault.label}>
    <header className="flex items-center gap-2">
      <FolderOpen size={20} className="shrink-0" aria-hidden="true" />
      <h4 className="min-w-0 flex-1 truncate font-medium" title={vault.path}>{vault.label}</h4>
      <Action icon={RefreshCw} label="Rescan vault" disabled={busy || loading} onClick={() => void run(async () => {
        setScan(await api('vault/scan', { projectId, path: vault.path }));
        setError('');
      })} />
      {picking
        ? <Action icon={X} label="Cancel skill picking" onClick={() => {
          const jobId = activeJob.current?.id;
          if (jobId) void api('vault/suggest/cancel', { projectId, jobId }).catch((failure) => setPickError(String(failure)));
          else {
            activeJob.current?.stop();
            setPicking(false);
          }
        }} />
        : <Action icon={Sparkles} label="Pick skills automatically"
            title={providerName ? `Sends note titles to ${providerName}` : 'Picks skills using local rules'}
            onClick={() => void startPicking()} />}
      <Action icon={Minus} label="Detach vault" onClick={async () => {
        if (await confirmHub(`Detach ${vault.label}?`)) onRemove();
      }} />
    </header>
    {picking && <p className={note + ' flex items-center gap-2'} role="status">
      <Sparkles size={14} className="motion-safe:animate-spin" aria-hidden="true" />
      Picking skills{progress?.total ? ` · ${progress.done}/${progress.total}` : '…'}
    </p>}
    {(pickError || progress?.error) && <p className={note} role="alert">{pickError || progress?.error}</p>}
    {progress?.hint && <p className={note}>{progress.hint}</p>}
    {undo && !picking && <button type="button" className={note + ' underline'} onClick={() => {
      applySelection(selection.current.filter((path) => !lastPick.current.has(path)));
      lastPick.current.clear();
      setUndo(false);
    }}>Undo<span className="sr-only"> last auto-pick</span></button>}
    {loading && <p role="status">Scanning vault…</p>}
    {error && <p role="alert">{error}</p>}
    {scan?.truncated && <p className={note} title="Remove a selected folder before changing notes inherited from it.">Scan truncated</p>}
    <div className="grid gap-2 sm:grid-cols-2">
      <section aria-label="Vault notes" {...target('notes')}
        className={'min-w-0 rounded-xl border p-2 ' + (dragging === 'skills' ? 'border-text-primary bg-surface-hover' : 'border-border-light')}>
        <div className="flex items-center gap-1">
          <input className={field} type="search" aria-label="Search notes" placeholder="Search notes"
            value={query} onChange={(event) => setQuery(event.target.value)} />
          <Action icon={Plus} label="Add all notes" disabled={busy || !notes?.length}
            onClick={() => { lastPick.current.clear(); manual(serializeSelected([...selection.current, ...selectAll(tree)])); }} />
        </div>
        {visible.notes.length || visible.folders.length
          ? <div className="max-h-44 overflow-auto text-sm">{branch(visible)}</div>
          : !loading && <Empty icon={FileText}>{search ? 'No matching notes.' : 'No notes yet.'}</Empty>}
      </section>
      <section aria-label="Orchestrator skills" {...target('skills')}
        className={dropZone + ' min-w-0 p-2 ' + (dragging === 'notes' ? 'border-text-primary bg-surface-hover' : '')}>
        <header className="flex min-h-10 items-center gap-2 px-1 text-sm font-medium">
          <Sparkles size={16} aria-hidden="true" />Skills
          <span className={note + ' flex-1'} aria-label={`${count} selected notes`}>{count}</span>
          {selected.size > 0 && <Action icon={X} label="Clear skills" onClick={() => { for (const { path } of notes ?? []) excluded.current.add(path); manual([]); }} />}
        </header>
        {selected.size ? <ul className="flex max-h-44 flex-wrap content-start gap-1 overflow-auto">
          {serializeSelected(vault.selected).map((path) => {
            const Icon = path.endsWith('/') ? Folder : FileText;
            return <li key={path} {...dragProps('skills', path)} title={path}
              className="border-border-light bg-surface-primary flex max-w-full cursor-grab select-none items-center gap-1 rounded-lg border ps-2 text-sm">
              <Icon size={15} className="shrink-0" aria-hidden="true" /><span className="truncate">{name(path)}</span>
              <Action icon={X} label={`Remove skill ${name(path)}`} onClick={() => change(path, false)} />
            </li>;
          })}
        </ul> : <Empty icon={Sparkles}>Drop notes here</Empty>}
      </section>
    </div>
  </section>;
}
