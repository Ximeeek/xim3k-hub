/*
 * Agent shell layout adapted from LibreChat client/src:
 * - routes/Root.tsx & components/UnifiedSidebar/UnifiedSidebar.tsx (collapsible rail & mobile drawer)
 * - components/UnifiedSidebar/ExpandedPanel.tsx (header strip, brand slot, NewChatButton, icon rail)
 * - components/Chat/Header.tsx & components/Chat/Menus/OpenSidebar.tsx (compact mobile toolbar)
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, ReactNode } from "react";
import { ArrowLeft, Bot, ChartNoAxesColumn, ChevronDown, Folder, FolderPlus, KeyRound, LoaderCircle, Pencil, Plus, Search, Settings, SquarePen, Trash2, TriangleAlert, X } from "lucide-react";
import { usableProvider, descendantIds, filterProjects, findSession, groupProviders, providerName, resolveProviderKinds, loadAgentUi, loadLastSettings, projectStatus, relativeTime, saveAgentUi,
  saveLastSettings, sessionTree, sortProjects, titleFromPrompt } from "./agentModel";
import type { AgentProject, AgentProvider, AgentUi, ProviderKind, ProviderStatus, SessionNode, SessionSettings } from "./agentModel";
import type { AgentStore, SendOptions } from "./agentStore";
import { Select } from "./Select";
import { Changes } from "./AgentChanges";
import { Chat, InlineName, ProviderMark, StatusDot } from "./AgentChat";
import { useModal } from "./AgentDialog";
import { SettingsDialog } from "./AgentSettings";
import { UsageDialog } from "./AgentUsage";
import type { Appearance } from "./appearance";
import {
  AGENT_SIDEBAR_WIDTH,
  BrandMark,
  COLLAPSED_WIDTH,
  EASING,
  MOBILE_DRAWER_ID,
  MobileDrawerScrim,
  OpenSidebarButton,
  SidebarToggleButton,
  TRANSITION_MS,
  useSidebarController,
} from "./LibreChatShell";
import "./agent.css";

type Back = () => void;

/** Full-window agent app. `onBack` returns to the hub page that was open before. */
export function Agent({ store, native, onBack, appearance, onAppearance, newChatSignal = 0 }: {
  store: AgentStore;
  native: boolean;
  onBack: Back;
  appearance: Appearance;
  onAppearance: (patch: Partial<Appearance>) => void;
  newChatSignal?: number;
}) {
  const [leaving, setLeaving] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const back = () => {
    if (document.documentElement.dataset.motion !== "full") { onBack(); return; }
    setLeaving(true);
    timer.current = setTimeout(onBack, 140);
  };
  return (
    <div className={`agent-app${leaving ? " is-leaving" : ""}`}>
      {native
        ? <AgentWorkspace store={store} onBack={back} appearance={appearance} onAppearance={onAppearance} newChatSignal={newChatSignal} />
        : <div className="agent-empty"><Bot size={26} aria-hidden="true" /><h3>The agent needs the desktop app.</h3>
            <button type="button" className="button light" onClick={back}><ArrowLeft size={14} />Back to hub</button></div>}
    </div>
  );
}

type Confirm = { kind: "project" | "session"; id: string; name: string; subAgents?: number };

function AgentWorkspace({ store, onBack, appearance, onAppearance, newChatSignal = 0 }: {
  store: AgentStore; onBack: Back; appearance: Appearance; onAppearance: (patch: Partial<Appearance>) => void; newChatSignal?: number;
}) {
  const { state, loading, error, transcripts, providerStatus, models, git } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [ui, setUi] = useState<AgentUi>(() => loadAgentUi());
  const [last, setLast] = useState<SessionSettings>(() => loadLastSettings());
  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  useEffect(() => {
    for (const p of state.providers) if (p.enabled !== false) void store.loadModels(p.id, false, true);
  }, [store, state.providers]);
  const [providersOpen, setProvidersOpen] = useState(false);
  const [dialog, setDialog] = useState<"settings" | "usage" | null>(null);
  const openSettings = () => setDialog("settings");
  const openUsage = () => setDialog("usage");
  const closeDialog = () => setDialog(null);
  const [now, setNow] = useState(() => Date.now());
  const sidebar = useSidebarController("xim3k-hub:agent-sidebar-expanded:v1");
  const lastNewChatSignal = useRef(0);
  useEffect(() => { saveAgentUi(ui); }, [ui]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const session = findSession(state, ui.sessionId);
  const project = state.projects.find((p) => p.id === (session?.projectId ?? ui.projectId)) ?? null;
  const projectId = project?.id ?? null;
  const sessionId = session?.id ?? null;
  const transcript = sessionId ? transcripts[sessionId] : undefined;
  useEffect(() => { if (sessionId && !transcript) void store.open(sessionId); }, [sessionId, Boolean(transcript), store]);
  // The header's branch chip and change count need the status even while the panel is closed.
  useEffect(() => { if (projectId) void store.loadGit(projectId); }, [projectId, store]);
  const toggleChanges = () => setUi((u) => ({ ...u, changes: !u.changes }));
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "d") { event.preventDefault(); toggleChanges(); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  const select = (projectId: string, id: string | null) => setUi((u) => ({ ...u, projectId, sessionId: id,
    collapsed: u.collapsed.filter((c) => c !== projectId) }));
  const toggle = (id: string) => setUi((u) => ({ ...u, collapsed: u.collapsed.includes(id) ? u.collapsed.filter((c) => c !== id) : [...u.collapsed, id] }));
  const newProject = async () => {
    const path = await store.pickFolder();
    const id = path ? await store.createProject(path) : null;
    if (id) select(id, null);
  };
  useEffect(() => {
    if (newChatSignal <= lastNewChatSignal.current) return;
    const targetId = projectId ?? state.projects[0]?.id ?? null;
    if (!targetId) {
      if (!loading) {
        lastNewChatSignal.current = newChatSignal;
        setUi((u) => ({ ...u, sessionId: null }));
      }
      return;
    }
    lastNewChatSignal.current = newChatSignal;
    setQuery("");
    select(targetId, null);
  }, [newChatSignal, loading, projectId, state.projects]);
  const startNewChat = () => {
    setQuery("");
    const targetId = projectId ?? state.projects[0]?.id ?? null;
    sidebar.closeOnMobile();
    if (targetId) select(targetId, null);
    else void newProject();
  };
  const send = async (prompt: string, providerId: string, options: SendOptions) => {
    let id = sessionId;
    const title = titleFromPrompt(prompt || options.attachments?.[0]?.name || "");
    if (!id && project) id = await store.createSession(project.id, providerId, title);
    if (!id || !project) return;
    const settings = { model: options.model ?? null, effort: options.effort ?? null, mode: options.mode ?? "chat" } as SessionSettings;
    setLast(settings);
    saveLastSettings(settings);
    void store.send(id, prompt, options);
    select(project.id, id);
  };
  const openSession = (id: string) => {
    const target = findSession(state, id);
    if (!target) return;
    select(target.projectId, id);
    // A folded parent would hide the row that was just opened.
    setUi((u) => ({ ...u, collapsed: u.collapsed.filter((c) => c !== target.parentSessionId) }));
    sidebar.closeOnMobile();
  };
  const remove = async () => {
    if (!confirm) return;
    const ok = confirm.kind === "project" ? await store.deleteProject(confirm.id) : await store.deleteSession(confirm.id);
    if (ok) setConfirm(null);
  };
  const rename = (id: string, kind: "project" | "session", value: string) => {
    setRenaming(null);
    if (value.trim()) void (kind === "project" ? store.renameProject(id, value.trim()) : store.renameSession(id, value.trim()));
  };
  const visible = filterProjects(sortProjects(state.projects), query);
  const sideWidth = sidebar.isSmallScreen ? AGENT_SIDEBAR_WIDTH : sidebar.expanded ? AGENT_SIDEBAR_WIDTH : COLLAPSED_WIDTH;
  const sidebarControlsId = sidebar.isSmallScreen ? MOBILE_DRAWER_ID : "agent-sidebar";

  return (
    <>
      {error && (
        <div className="agent-banner" role="alert">
          <TriangleAlert size={15} aria-hidden="true" /><span>{error}</span>
          <button type="button" className="icon-btn" aria-label="Dismiss error" onClick={store.dismissError}><X size={14} /></button>
        </div>
      )}
      <div
        className="agent-layout"
        data-sidebar-expanded={sidebar.expanded}
        data-changes={Boolean(ui.changes && project)}
        style={{ "--lc-agent-side-w": `${sideWidth}px` } as CSSProperties}
      >
        <aside
          ref={sidebar.asideRef}
          id={sidebarControlsId}
          className="agent-side"
          aria-label="Projects and sessions"
          data-sidebar-shell=""
          data-sidebar-labels={sidebar.showLabels}
          data-drawer-state={sidebar.isSmallScreen ? (sidebar.expanded ? "open" : "closed") : undefined}
          data-sidebar-transition={sidebar.isSmallScreen || sidebar.prefersReducedMotion ? "none" : undefined}
          style={sidebar.isSmallScreen && !sidebar.prefersReducedMotion ? { transition: `transform ${TRANSITION_MS}ms ${EASING}` } : undefined}
          inert={sidebar.isSmallScreen && !sidebar.expanded}
        >
          <div className="lc-sidebar-header">
            <div data-sidebar-brand="" aria-hidden={!sidebar.showLabels}>
              <div className="agent-side-top">
                <BrandMark className="agent-mark" />
                <span className="agent-brand">xim3k <span>agent</span></span>
              </div>
            </div>
            <SidebarToggleButton
              expanded={sidebar.expanded}
              controlsId={sidebarControlsId}
              onClick={sidebar.toggleSidebar}
            />
          </div>
          <button type="button" className="agent-back" aria-label="Back to hub" title="Back to hub" onClick={() => { sidebar.closeOnMobile(); onBack(); }}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span data-sidebar-navigation-label="">Back to hub</span>
          </button>
          <button type="button" className="lc-agent-new-chat" data-testid="new-chat-button" aria-label="New chat" title="New chat" onClick={startNewChat}>
            <SquarePen size={14} aria-hidden="true" />
            <span data-sidebar-navigation-label="">New chat</span>
          </button>
          <label className="agent-search">
            <Search size={14} aria-hidden="true" />
            <input type="search" aria-label="Search sessions" placeholder="Search sessions" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          <button type="button" className="agent-new" aria-label="New project" title="New project" onClick={() => { sidebar.closeOnMobile(); void newProject(); }}>
            <FolderPlus size={14} aria-hidden="true" />
            <span data-sidebar-navigation-label="">New project</span>
          </button>
          <div className="agent-tree">
            {loading ? <p className="agent-muted"><LoaderCircle size={13} className="spin" aria-hidden="true" /> Loading...</p>
              : !state.projects.length ? <p className="agent-muted">No projects yet. Pick a folder to start.</p>
              : !visible.length ? <p className="agent-muted">No sessions match "{query.trim()}".</p>
              : <ul className="agent-projects">{visible.map((p) => (
                <ProjectNode key={p.id} project={p} providers={state.providers} now={now} collapsed={!query.trim() && ui.collapsed.includes(p.id)}
                  collapsedIds={query.trim() ? [] : ui.collapsed} selectedSession={sessionId}
                  renaming={renaming} onRenaming={setRenaming} onRename={rename} onToggle={toggle}
                  onNewSession={() => { select(p.id, null); sidebar.closeOnMobile(); }}
                  onOpen={(s) => { select(p.id, s.id); sidebar.closeOnMobile(); }}
                  onDelete={setConfirm} />))}</ul>}
          </div>
          <div className="lc-agent-rail-spacer" aria-hidden="true" />
          <div className="lc-agent-footer">
            <button type="button" className="agent-footer-btn" aria-label="Providers" title="Providers" onClick={() => { sidebar.closeOnMobile(); setProvidersOpen(true); }}>
              <KeyRound size={14} aria-hidden="true" />
              <span data-sidebar-navigation-label="">Providers</span>
            </button>
            <button type="button" className="agent-footer-btn" aria-label="Settings" title="Settings" onClick={() => { sidebar.closeOnMobile(); openSettings(); }}>
              <Settings size={14} aria-hidden="true" />
              <span data-sidebar-navigation-label="">Settings</span>
            </button>
            <button type="button" className="agent-footer-btn" aria-label="Usage" title="Usage" onClick={() => { sidebar.closeOnMobile(); openUsage(); }}>
              <ChartNoAxesColumn size={14} aria-hidden="true" />
              <span data-sidebar-navigation-label="">Usage</span>
            </button>
          </div>
        </aside>
        <div
          ref={sidebar.paneRef}
          className="agent-main-pane"
          data-testid="app-pane"
          tabIndex={-1}
          inert={sidebar.isSmallScreen && (sidebar.expanded || sidebar.isSliding)}
        >
          {sidebar.isSmallScreen && (
            <div className="lc-agent-mobile-bar">
              <OpenSidebarButton buttonRef={sidebar.openerRef} expanded={sidebar.expanded} onClick={sidebar.openSidebar} />
              <span className="lc-agent-mobile-title">{session?.title ?? project?.name ?? "xim3k agent"}</span>
              <button type="button" className="icon-btn" aria-label="New chat" title="New chat" onClick={startNewChat}>
                <SquarePen size={16} aria-hidden="true" />
              </button>
            </div>
          )}
          {project
            ? <Chat key={sessionId ?? `draft:${project.id}`} store={store} project={project} session={session} transcript={transcript} transcripts={transcripts} providers={state.providers.filter(p => usableProvider(p, models[p.id], providerStatus[p.id]))}
                models={models} git={git[project.id]} last={last} changesOpen={ui.changes} onToggleChanges={toggleChanges} onOpenSession={openSession} onSend={send} />
            : <section className="agent-chat" aria-label="Chat"><div className="agent-empty">
                <Bot size={26} aria-hidden="true" />
                <h3>{state.projects.length ? "Select a session" : "Add a project"}</h3>
                <p>{state.projects.length ? "Pick a session on the left, or start a new one in a project." : "A project is a folder. The agent works inside it."}</p>
                {!state.projects.length && !loading && <button type="button" className="button dark" onClick={() => void newProject()}><FolderPlus size={14} />New project</button>}
              </div></section>}
        </div>
        {ui.changes && project && <Changes key={project.id} store={store} projectId={project.id} git={git[project.id]} onClose={toggleChanges} />}
        {sidebar.isSmallScreen && (sidebar.expanded || sidebar.isSliding) && (
          <MobileDrawerScrim
            expanded={sidebar.expanded}
            isSliding={sidebar.isSliding}
            prefersReducedMotion={sidebar.prefersReducedMotion}
            onClick={sidebar.closeSidebar}
          />
        )}
      </div>
      {confirm && <ConfirmDelete confirm={confirm} error={error} onCancel={() => setConfirm(null)} onConfirm={() => void remove()} />}
      {dialog === "settings" && <SettingsDialog appearance={appearance} onAppearance={onAppearance} onOpenUsage={openUsage} onClose={closeDialog}
        providers={<ProvidersPanel error={error} providers={state.providers} status={providerStatus} store={store} />} />}
      {dialog === "usage" && <UsageDialog store={store} onClose={closeDialog} />}
      {providersOpen && <ProvidersDialog error={error} providers={state.providers} status={providerStatus} store={store} onClose={() => setProvidersOpen(false)} />}
    </>
  );
}

function ProjectNode({ project, providers, now, collapsed, collapsedIds, selectedSession, renaming, onRenaming, onRename, onToggle, onNewSession, onOpen, onDelete }: {
  project: AgentProject; providers: AgentProvider[]; now: number; collapsed: boolean; collapsedIds: string[]; selectedSession: string | null; renaming: string | null;
  onRenaming: (id: string | null) => void; onRename: (id: string, kind: "project" | "session", value: string) => void;
  onToggle: (id: string) => void; onNewSession: () => void; onOpen: (session: SessionNode["session"]) => void; onDelete: (confirm: Confirm) => void;
}) {
  const rotated = (folded: boolean) => (folded ? { rotate: "-90deg" } : undefined);
  const sessionRows = (nodes: SessionNode[]) => <ul className="agent-sessions">{nodes.map(({ session: s, children }) => {
    const folded = collapsedIds.includes(s.id);
    return (
      <li key={s.id}>
        <div className="agent-row session" data-selected={s.id === selectedSession}>
          {children.length > 0 && (
            <button type="button" className="agent-twisty" aria-expanded={!folded} aria-label={`${folded ? "Expand" : "Collapse"} sub-agents of ${s.title}`} onClick={() => onToggle(s.id)}>
              <ChevronDown size={12} className="agent-chev" style={rotated(folded)} aria-hidden="true" />
            </button>)}
          {renaming === s.id
            ? <InlineName value={s.title} label="Session title" onCommit={(v) => onRename(s.id, "session", v)} onCancel={() => onRenaming(null)} />
            : <button type="button" className="agent-row-main" aria-current={s.id === selectedSession ? "true" : undefined} onClick={() => onOpen(s)}>
                <StatusDot status={s.status} />
                <ProviderMark kind={providers.find((p) => p.id === s.providerInstanceId)?.kind ?? null} />
                <span className="agent-row-name">{s.title}</span>
                <time className="agent-time">{relativeTime(s.updatedAt, now)}</time>
              </button>}
          <span className="agent-row-actions">
            <button type="button" className="icon-btn" aria-label={`Rename ${s.title}`} title="Rename" onClick={() => onRenaming(s.id)}><Pencil size={13} /></button>
            <button type="button" className="icon-btn" aria-label={`Delete ${s.title}`} title="Delete"
              onClick={() => onDelete({ kind: "session", id: s.id, name: s.title, subAgents: descendantIds(project.sessions, s.id).length })}><Trash2 size={13} /></button>
          </span>
        </div>
        {children.length > 0 && !folded && sessionRows(children)}
      </li>);
  })}</ul>;
  return (
    <li>
      <div className="agent-row project">
        {renaming === project.id
          ? <InlineName value={project.name} label="Project name" onCommit={(v) => onRename(project.id, "project", v)} onCancel={() => onRenaming(null)} />
          : <button type="button" className="agent-row-main" aria-expanded={!collapsed} title={project.path} onClick={() => onToggle(project.id)}>
              <ChevronDown size={13} className="agent-chev" style={rotated(collapsed)} aria-hidden="true" /><Folder size={14} aria-hidden="true" />
              <span className="agent-row-name">{project.name}</span>
              {collapsed && projectStatus(project) !== "idle" && <StatusDot status={projectStatus(project)} />}
            </button>}
        <span className="agent-row-actions">
          <button type="button" className="icon-btn" aria-label={`New session in ${project.name}`} title="New session" onClick={onNewSession}><Plus size={14} /></button>
          <button type="button" className="icon-btn" aria-label={`Rename ${project.name}`} title="Rename" onClick={() => onRenaming(project.id)}><Pencil size={13} /></button>
          <button type="button" className="icon-btn" aria-label={`Delete ${project.name}`} title="Delete" onClick={() => onDelete({ kind: "project", id: project.id, name: project.name })}><Trash2 size={13} /></button>
        </span>
      </div>
      {!collapsed && sessionRows(sessionTree(project.sessions))}
    </li>
  );
}

function ConfirmDelete({ confirm, error, onCancel, onConfirm }: { confirm: Confirm; error: string; onCancel: () => void; onConfirm: () => void }) {
  const modal = useModal(onCancel);
  const title = useId();
  return (
    <dialog {...modal} className="modal agent-dialog" aria-labelledby={title}>
      <div className="modal-content">
        <div className="modal-heading"><h2 id={title}>Delete {confirm.kind}</h2></div>
        <p className="modal-description">
          {confirm.kind === "project"
            ? `Delete "${confirm.name}" and all its sessions from the hub? This never deletes files in the folder.`
            : `Delete the session "${confirm.name}" and its history? ${confirm.subAgents ? `Its ${confirm.subAgents} sub-agent session${confirm.subAgents > 1 ? "s are" : " is"} deleted too. ` : ""}This cannot be undone.`}
        </p>
        {error && <p className="agent-dialog-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="button light" autoFocus onClick={onCancel}>Cancel</button>
          <button type="button" className="button danger" onClick={onConfirm}>Delete</button>
        </div>
      </div>
    </dialog>
  );
}

function providerSummary(status: ProviderStatus | undefined) {
  if (!status) return "Checking...";
  if (status.error) return status.error;
  return status.installed ? `Installed${status.version ? ` · ${status.version}` : ""}` : "Not installed";
}
function providerUpdate(status: ProviderStatus | undefined) {
  return status?.installed && status.outdated && status.latest ? `Update available: ${status.latest}` : "";
}
const LOGIN_HINT: Partial<Record<ProviderKind, ReactNode>> = {
  claude: <>Run <code>/login</code> in the console window.</>,
  codex: <>Complete <code>codex login</code> in the console window.</>,
  gemini: "Sign in in the console window.",
};

type PanelProps = { error: string; providers: AgentProvider[]; status: Readonly<Record<string, ProviderStatus>>; store: AgentStore };

export function ProvidersDialog({ onClose, ...panel }: PanelProps & { onClose: () => void }) {
  const modal = useModal(onClose);
  const title = useId();
  return (
    <dialog {...modal} className="modal agent-dialog" aria-labelledby={title}>
      <div className="modal-content">
        <div className="modal-heading">
          <h2 id={title}>Providers</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><X size={17} /></button>
        </div>
        <ProvidersPanel {...panel} />
      </div>
    </dialog>
  );
}

/** Account list and add form, shared by the dialog and Settings > Providers. */
export function ProvidersPanel({ error, providers, status, store }: PanelProps) {
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<ProviderKind>("claude");
  const [hint, setHint] = useState<string | null>(null);
  const ids = providers.map((p) => p.id).join("\n");
  const reported = useSyncExternalStore(store.subscribe, () => store.getSnapshot().providerKinds);
  const kinds = resolveProviderKinds(reported, providers);
  const name = (k: ProviderKind) => providerName(k, kinds);
  useEffect(() => { for (const p of providers) void store.refreshProviderStatus(p); }, [ids, store]);
  const add = async () => {
    if (!label.trim()) return;
    if (await store.addProvider(kind, label.trim())) setLabel("");
  };
  const login = async (p: AgentProvider) => setHint(await store.loginProvider(p.id) ? p.id : null);
  return (
    <>
        <div className="agent-provider-groups">{groupProviders(providers, kinds).map((group) => (
          <section key={group.kind} aria-label={name(group.kind)}>
            <h3><ProviderMark kind={group.kind} />{name(group.kind)}</h3>
            <ul className="agent-providers">{group.items.map((p) => (
              <li key={p.id}>
                <div className="agent-provider-main">
                  <div><strong>{p.label}</strong><small className={status[p.id]?.error ? "bad" : undefined}>{providerSummary(status[p.id])}</small>{providerUpdate(status[p.id]) && <small className="warn" role="status">⚠ {providerUpdate(status[p.id])}. Update the CLI to get the latest models and fixes.</small>}</div>
                  <button type="button" className="button light" onClick={() => void login(p)}>Log in</button>
                  {p.profileDir != null && <button type="button" className="icon-btn" aria-label={`Remove ${p.label}`} title="Remove" onClick={() => void store.removeProvider(p.id)}><Trash2 size={14} /></button>}
                </div>
                <div className="agent-provider-sub">
                  <div><strong>Allow as sub-agent</strong><small>Other agents can hand tasks to this account. Work runs in the project folder and uses its quota.</small></div>
                  <button type="button" className={`switch ${p.allowSubAgent ? "on" : ""}`} role="switch" aria-checked={p.allowSubAgent} aria-label={`Allow ${p.label} (${name(p.kind)}) as sub-agent`}
                    onClick={() => void store.setProviderSubAgent(p.id, !p.allowSubAgent)}><span /></button>
                </div>
                {hint === p.id && <p className="agent-provider-hint" role="status">{LOGIN_HINT[p.kind] ?? "Sign in in the console window."}</p>}
              </li>))}
            </ul>
          </section>))}
        </div>
        {error && <p className="agent-dialog-error">{error}</p>}
        <form className="agent-add-provider" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <Select label="Account type" value={kind} onChange={setKind} options={kinds.map((k) => ({ value: k.kind, label: k.installed ? k.label : `${k.label} (not installed)` }))} />
          <input aria-label="Account label" placeholder="Account label, e.g. Work" value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} />
          <button type="submit" className="button dark" disabled={!label.trim()}><Plus size={14} />Add account</button>
        </form>
    </>
  );
}
