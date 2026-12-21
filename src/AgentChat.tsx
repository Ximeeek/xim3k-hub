/*
 * Chat view adapted from LibreChat client/src/components/Chat:
 * - ChatView.tsx & Presentation.tsx (message column & scroll container)
 * - Header.tsx & SubagentThreadLink.tsx (translucent header, parent link, actions)
 * - Landing.tsx & Input/ConversationStarters.tsx (empty state & starter pills)
 * - Input/ChatForm.tsx, TextareaHeader.tsx & Composer/{Bar,Draft,Actions,Tray}.tsx
 * - Footer.tsx (quiet disclaimer below composer)
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, CSSProperties, DragEvent, KeyboardEvent, ReactNode } from "react";
import { ArrowDown, ArrowUp, Asterisk, Bot, Check, ChevronDown, ChevronLeft, Code2, Compass, Feather, File as FileIcon, FolderOpen, GitBranch, GitCompareArrows,
  Hexagon, Layers, LoaderCircle, MousePointer, Paperclip, Pencil, ShieldCheck, Sparkles, Square, Terminal, X, Zap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { attachmentKind, checkAttachments, currentChoice, effortLabel, groupProviders, middleTruncate, modelChoices, providerName, reconcileEffort, runningChildren, sessionSettings, toPayload } from "./agentModel";
import type { AgentProject, AgentProvider, AgentSession, AgentStatus, AgentMode, GitState, ModelsState,
  PendingAttachment, ProviderKind, ProviderKindInfo, SessionSettings, Transcript } from "./agentModel";
import type { AgentStore, SendOptions } from "./agentStore";
import { Timeline } from "./AgentMessages";
import { projectHue, projectInitials } from "./agentTimeline";
import { UsageBanner, UsageGauge } from "./AgentUsage";

export const STATUS_LABEL: Record<AgentStatus, string> = { idle: "Idle", running: "Running", error: "Error" };
export const StatusDot = ({ status }: { status: AgentStatus }) =>
  <span className={`agent-dot ${status}`} role="img" aria-label={STATUS_LABEL[status]} />;

const MARK_ICON: Record<string, LucideIcon> = {
  claude: Asterisk,
  codex: Hexagon,
  gemini: Sparkles,
  cursor: MousePointer,
  grok: Zap,
  opencode: Code2,
  pi: Compass,
  kiro: Layers,
  fx: Terminal,
  muse: Feather,
};
/** Original glyphs, not vendor logos: one tinted lucide icon per provider kind, with Bot fallback. */
export function ProviderMark({ kind, label }: { kind: ProviderKind | null; label?: string }) {
  const Icon = (kind && MARK_ICON[kind]) || Bot;
  return <span className="agent-pmark" data-kind={kind ?? "none"} role="img" aria-label={label ?? (kind ? providerName(kind) : "Agent")}><Icon size={12} aria-hidden="true" /></span>;
}

export function InlineName({ value, label, onCommit, onCancel }: { value: string; label: string; onCommit: (value: string) => void; onCancel: () => void }) {
  const done = useRef(false);
  const finish = (commit: boolean, next: string) => { if (done.current) return; done.current = true; commit ? onCommit(next) : onCancel(); };
  return <input className="agent-rename" aria-label={label} defaultValue={value} autoFocus maxLength={120}
    onFocus={(e) => e.currentTarget.select()}
    onKeyDown={(e) => { if (e.key === "Enter") finish(true, e.currentTarget.value); else if (e.key === "Escape") finish(false, ""); }}
    onBlur={(e) => finish(true, e.currentTarget.value)} />;
}

const SUGGESTIONS = ["Explain how this project is structured", "Find and fix bugs in the code", "Write tests for the riskiest module", "Summarize the recent changes"];

/** Menu opened from a toolbar button: focus moves into the list, arrows move, Escape and Tab close it. */
type PickerItem = { value: string; label: string; description?: string; icon?: ReactNode; group?: string };
function Picker({ label, display, value, items, onChange, note, icon }: {
  label: string; display: string; value: string; icon?: ReactNode; note?: ReactNode; items: readonly PickerItem[]; onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const options = () => [...root.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []];
  useEffect(() => {
    if (!open) return;
    const all = options();
    (all.find((o) => o.getAttribute("aria-selected") === "true") ?? all[0])?.focus();
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = options();
    const index = list.indexOf(document.activeElement as HTMLElement);
    const move = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? list.length - 1 : null;
    if (move !== null) { event.preventDefault(); list[(move + list.length) % list.length]?.focus(); }
    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    else if (event.key === "Tab") setOpen(false);
  };
  return (
    <div className="agent-picker" ref={root}>
      <button ref={trigger} type="button" className="agent-tool-btn" aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
        aria-label={`${label}: ${display}`} title={label} onClick={() => setOpen(!open)}
        onKeyDown={(e) => { if (!open && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); setOpen(true); } }}>
        {icon}<span className="agent-pick-label">{display}</span><ChevronDown size={12} aria-hidden="true" />
      </button>
      {open && (
        <div className="agent-menu" onKeyDown={onKeyDown}>
          {note}
          <div id={listId} role="listbox" aria-label={label}>
            {items.reduce<{ name?: string; items: PickerItem[] }[]>((groups, item) => {
              const last = groups.at(-1);
              if (last && last.name === item.group) last.items.push(item); else groups.push({ name: item.group, items: [item] });
              return groups;
            }, []).map((group) => (
              <div key={group.name ?? ""} role={group.name ? "group" : undefined} aria-label={group.name}>
                {group.name && <div className="agent-menu-group" aria-hidden="true">{group.name}</div>}
                {group.items.map((item) => (
                  <button key={item.value} type="button" role="option" tabIndex={-1} aria-selected={item.value === value}
                    onClick={() => { onChange(item.value); close(); }}>
                    <span className="agent-opt">{item.icon}<span><strong>{item.label}</strong>{item.description && <small>{item.description}</small>}</span></span>
                    {item.value === value && <Check size={13} aria-hidden="true" />}
                  </button>))}
              </div>))}
          </div>
        </div>
      )}
    </div>
  );
}

type ChatProps = {
  store: AgentStore; project: AgentProject; session: AgentSession | null; transcript: Transcript | undefined; providers: AgentProvider[];
  providerKinds?: readonly ProviderKindInfo[]; transcripts: Readonly<Record<string, Transcript>>; models: Readonly<Record<string, ModelsState>>; git: GitState | undefined; last: SessionSettings;
  changesOpen: boolean; onToggleChanges: () => void; onOpenSession: (id: string) => void;
  onSend: (prompt: string, providerId: string, options: SendOptions) => Promise<void>;
};

export function Chat({ store, project, session, transcript, transcripts, providers, providerKinds = [], models, git, last, changesOpen, onToggleChanges, onOpenSession, onSend }: ChatProps) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<PendingAttachment[]>([]);
  const [fileError, setFileError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Partial<SessionSettings>>({});
  const [chosen, setChosen] = useState("");
  const [atBottom, setAtBottom] = useState(true);
  const providerId = session ? (providers.some(p => p.id === session.providerInstanceId) ? session.providerInstanceId : "") : (providers.some((p) => p.id === chosen) ? chosen : providers[0]?.id ?? "");
  const status: AgentStatus = transcript?.status ?? session?.status ?? "idle";
  const running = status === "running";
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const filesRef = useRef(files);
  filesRef.current = files;
  const stick = useRef(true);
  const wasRunning = useRef(false);
  const messages = transcript?.messages;

  const settings = { ...(session ? sessionSettings(session) : last), ...draft };
  const modelState = models[providerId];
  const choices = useMemo(() => modelChoices(modelState?.models ?? []), [modelState?.models]);
  const choice = currentChoice(choices, settings.model);
  const effort = reconcileEffort(settings.effort, choice);
  useEffect(() => { if (providerId) void store.loadModels(providerId); }, [providerId, store]);
  // On mount and whenever a run ends (running -> false), so the gauge and banner follow the limits.
  useEffect(() => { if (providerId && !running) void store.refreshUsage(providerId); }, [providerId, running, store]);

  useEffect(() => {
    const element = list.current;
    if (element && stick.current) element.scrollTop = element.scrollHeight;
  }, [messages, running]);
  useEffect(() => {
    if (wasRunning.current && !running) field.current?.focus();
    wasRunning.current = running;
  }, [running]);

  const jump = () => { const el = list.current; if (el) { stick.current = true; el.scrollTop = el.scrollHeight; setAtBottom(true); } };
  const submit = () => {
    const prompt = text.trim();
    if ((!prompt && !files.length) || running || !providerId) return;
    const attachments = files.map(toPayload);
    setText(""); setFiles([]); setFileError("");
    stick.current = true;
    void onSend(prompt, providerId, { model: settings.model, effort, mode: settings.mode, ...(attachments.length && { attachments }) });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
  };

  const read = (file: File) => new Promise<PendingAttachment | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ id: crypto.randomUUID(), name: file.name, mime: file.type || "application/octet-stream", size: file.size, dataUrl: String(reader.result) });
    reader.onerror = () => { setFileError(`Could not read "${file.name}".`); resolve(null); };
    reader.readAsDataURL(file);
  });
  const addFiles = async (incoming: File[]) => {
    if (!incoming.length) return;
    const { accepted, errors } = checkAttachments(filesRef.current, incoming);
    setFileError(errors.join(" "));
    const loaded = (await Promise.all(accepted.map((i) => read(incoming[i])))).filter((a): a is PendingAttachment => a !== null);
    // Re-checked against the latest list: two quick drops must not exceed the limits together.
    setFiles((current) => [...current, ...checkAttachments(current, loaded).accepted.map((i) => loaded[i])]);
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = [...event.clipboardData.files];
    if (!pasted.length) return;
    event.preventDefault();
    void addFiles(pasted.map((f, i) => f.type.startsWith("image/") && f.name === "image.png"
      ? new File([f], `pasted-${Date.now()}-${i}.png`, { type: f.type }) : f));
  };
  const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");
  const onDrag = (event: DragEvent) => { if (hasFiles(event)) { event.preventDefault(); setDragging(true); } };
  const onDrop = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault(); setDragging(false);
    void addFiles([...event.dataTransfer.files]);
  };

  const provider = providers.find((p) => p.id === providerId);
  const parent = session?.parentSessionId ? project.sessions.find((s) => s.id === session.parentSessionId) : undefined;
  const subRunning = session ? runningChildren(project.sessions, session.id) : 0;
  const branch = git?.status?.isRepo ? git.status.branch : null;
  const changed = git?.status?.files.length ?? 0;
  const modelLabel = settings.model && choice.id !== settings.model ? settings.model : choice.name;
  const modelNote = modelState?.loading && !modelState.models.length ? <p className="agent-menu-note"><LoaderCircle size={12} className="spin" aria-hidden="true" /> Loading models...</p>
    : modelState?.error ? <p className="agent-menu-note bad" role="status">Could not load models: {modelState.error}
      <button type="button" onClick={() => void store.loadModels(providerId, true)}>Retry</button></p> : null;
  const patch = (next: Partial<SessionSettings>) => setDraft((d) => ({ ...d, ...next }));

  return (
    <section className="agent-chat" aria-label="Chat" data-dragging={dragging}
      onDragEnter={onDrag} onDragOver={onDrag}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }} onDrop={onDrop}>
      {!providerId && <div role="status" className="agent-banner">{session ? "Provider unavailable. Switch providers or reconnect the account." : "Connect Provider in Settings to begin."}</div>}
      {/* Floating translucent header (upstream: components/Chat/Header.tsx, SubagentThreadLink.tsx) */}
      <header className="agent-chat-header">
        <div className="agent-title">
          {session?.parentSessionId && (
            <button type="button" className="agent-chip parent" disabled={!parent} title="Back to the parent session" onClick={() => parent && onOpenSession(parent.id)}>
              <ChevronLeft size={14} aria-hidden="true" /><span className="agent-chip-text">Sub-agent of {parent?.title ?? "a deleted session"}</span>
            </button>)}
          {session
            ? editing
              ? <InlineName value={session.title} label="Session title" onCancel={() => setEditing(false)}
                  onCommit={(v) => { setEditing(false); if (v.trim()) void store.renameSession(session.id, v.trim()); }} />
              : <h2><button type="button" title="Rename session" onClick={() => setEditing(true)}><span>{session.title}</span><Pencil size={12} aria-hidden="true" /></button></h2>
            : <h2>New session</h2>}
          <span className="agent-crumb" title={project.path} data-initials={projectInitials(project.name)} style={{ "--hue": projectHue(project.name) } as CSSProperties}>{project.name}</span>
        </div>
        <div className="agent-header-actions">
          {branch && <span className="agent-chip branch" title="Current git branch"><GitBranch size={12} aria-hidden="true" />{middleTruncate(branch, 28)}</span>}
          {subRunning > 0 && <span className="agent-chip running"><span className="agent-dot running" aria-hidden="true" />{subRunning} sub-agent{subRunning > 1 ? "s" : ""} running</span>}
          {session ? provider && <span className="agent-chip provider" title={providerName(provider.kind, providerKinds)}><ProviderMark kind={provider.kind} label={providerName(provider.kind, providerKinds)} /><span className="agent-chip-text">{providerName(provider.kind, providerKinds)} · {provider.label}</span></span>
            : providers.length > 1 && provider && <Picker label="Provider account" display={provider.label} value={providerId} icon={<ProviderMark kind={provider.kind} label={providerName(provider.kind, providerKinds)} />}
                items={groupProviders(providers, providerKinds).flatMap((g) => g.items.map((p) => ({ value: p.id, label: p.label, group: providerName(g.kind, providerKinds), icon: <ProviderMark kind={p.kind} label={providerName(p.kind, providerKinds)} /> })))}
                onChange={setChosen} />}
          <button type="button" className="agent-tool-btn" aria-pressed={changesOpen} aria-keyshortcuts="Control+Shift+D"
            title="Changes (Ctrl+Shift+D)" onClick={onToggleChanges}>
            <GitCompareArrows size={14} aria-hidden="true" /><span>Changes</span>
            {changed > 0 && <span className="agent-count">{changed}</span>}
          </button>
        </div>
      </header>
      <div className="agent-scroll">
        <div ref={list} className="agent-messages" role="log" aria-live="polite" aria-relevant="additions text" aria-label="Conversation" tabIndex={0}
          onScroll={(e) => {
            const el = e.currentTarget;
            const near = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
            stick.current = near;
            setAtBottom(near);
          }}>
          <div className="agent-column">
            {/* Landing empty state & starters (upstream: Landing.tsx, Input/ConversationStarters.tsx) */}
            {!messages?.length && !running && (
              <div className="agent-start lc-landing">
                <div className="lc-landing-head">
                  <div className="lc-landing-avatar" aria-hidden="true">
                    <FolderOpen size={20} />
                  </div>
                  <h3>{session ? "No messages yet" : `Start working in ${project.name}`}</h3>
                </div>
                <p title={project.path}>{middleTruncate(project.path, 64)}</p>
                {branch && <span className="agent-chip"><GitBranch size={12} aria-hidden="true" />{branch}</span>}
                <div className="agent-suggestions lc-starters">
                  {SUGGESTIONS.map((s) => <button key={s} type="button" onClick={() => { setText(s); field.current?.focus(); }}>{s}</button>)}
                </div>
              </div>
            )}
            <Timeline store={store} sessionId={session?.id ?? null} messages={messages ?? []} running={running} lastRun={transcript?.lastRun ?? null}
              sessions={project.sessions} transcripts={transcripts} providers={providers} providerKinds={providerKinds} onOpen={onOpenSession} />
          </div>
        </div>
        {!atBottom && <button type="button" className="agent-jump" aria-label="Jump to latest message" onClick={jump}><ArrowDown size={15} /></button>}
      </div>
      {/* Composer & Footer (upstream: Input/ChatForm.tsx, TextareaHeader.tsx, Composer/Bar.tsx, Footer.tsx) */}
      <div className="agent-composer">
        {provider && <UsageBanner store={store} provider={provider} sessionKey={session?.id ?? ""} />}
        <div className="agent-composer-card">
          {files.length > 0 && (
            <div className="lc-composer-header">
              <ul className="agent-files" aria-label="Attachments">{files.map((f) => (
                <li key={f.id} className="agent-file" data-kind={attachmentKind(f.mime)}>
                  {attachmentKind(f.mime) === "image" ? <img src={f.dataUrl} alt="" /> : <FileIcon size={16} aria-hidden="true" />}
                  <span title={f.name}>{f.name}</span>
                  <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles((cur) => cur.filter((x) => x.id !== f.id))}><X size={12} /></button>
                </li>))}
              </ul>
            </div>
          )}
          <textarea ref={field} aria-label="Message" rows={1} value={text} autoFocus={!session}
            placeholder={running ? "Agent is working... you can keep typing" : "Ask the agent anything. Enter to send, Shift+Enter for a new line."}
            onChange={(e) => setText(e.target.value)} onKeyDown={onKeyDown} onPaste={onPaste} />
          <div className="agent-toolbar lc-composer-bar">
            <input ref={picker} type="file" multiple hidden onChange={(e) => { void addFiles([...e.target.files ?? []]); e.target.value = ""; }} />
            <button type="button" className="agent-tool-btn icon" aria-label="Attach files" title="Attach files (or drop or paste them)" onClick={() => picker.current?.click()}><Paperclip size={16} /></button>
            <Picker label="Model" display={modelLabel} value={choice.id ?? ""} note={modelNote} icon={<Bot size={13} aria-hidden="true" />}
              items={choices.map((c) => ({ value: c.id ?? "", label: c.name, description: c.description }))}
              onChange={(id) => patch({ model: id || null, effort: reconcileEffort(effort, currentChoice(choices, id || null)) })} />
            {choice.efforts.length > 0 && (
              <Picker label="Effort" display={effort ? effortLabel(effort) : "Effort"} value={effort ?? ""}
                items={[{ value: "", label: "Default" }, ...choice.efforts.map((e) => ({ value: e, label: effortLabel(e) }))]}
                onChange={(value) => patch({ effort: value || null })} />
            )}
            {provider && <UsageGauge store={store} provider={provider} />}
            <div className="agent-segment" role="group" aria-label="Mode">
              {(["chat", "plan"] as AgentMode[]).map((mode) => (
                <button key={mode} type="button" aria-pressed={settings.mode === mode} title={mode === "plan" ? "Plan: the agent proposes a plan before changing anything" : "Chat: the agent works directly"}
                  onClick={() => patch({ mode })}>{mode === "chat" ? "Chat" : "Plan"}</button>))}
            </div>
            <span className="agent-spacer" />
            {running
              ? <button type="button" className="agent-send stop" aria-label="Stop" title="Stop" onClick={() => session && void store.interrupt(session.id)}>
                  <Square size={13} fill="currentColor" />
                </button>
              : <button type="button" className="agent-send" aria-label="Send message" title="Send (Enter)" disabled={(!text.trim() && !files.length) || !providerId} onClick={submit}>
                  <ArrowUp size={17} />
                </button>}
          </div>
        </div>
        <p className="agent-file-error" role="alert" hidden={!fileError}>{fileError}</p>
        <p className="agent-notice lc-footer"><ShieldCheck size={12} aria-hidden="true" /> Runs without permission prompts inside the project folder.</p>
      </div>
      {dragging && <div className="agent-drop" aria-hidden="true"><Paperclip size={20} />Drop files to attach</div>}
    </section>
  );
}
