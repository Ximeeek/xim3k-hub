export type AgentStatus = "idle" | "running" | "error";
export type Effort = string;
export type AgentMode = "chat" | "plan";
const EFFORT_LABELS: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};
export const effortLabel = (effort: string): string =>
  EFFORT_LABELS[effort] ?? (effort ? `${effort[0].toUpperCase()}${effort.slice(1)}` : "");
/** The backend may send epoch seconds, epoch milliseconds or an ISO string. */
export type Stamp = number | string;
export interface ContextReading {
  version: 1;
  account: string;
  thread: string | null;
  model: string | null;
  effectiveModel: string | null;
  generation: number;
  used: number;
  capacity: number | null;
  at: number;
  source: string;
}
export interface AgentSession {
  context?: ContextReading | null;
  effectiveModel?: string | null;
  titleSetByUser?: boolean | null;
  id: string;
  projectId: string;
  providerInstanceId: string;
  title: string;
  providerSessionId: string | null;
  createdAt: Stamp;
  updatedAt: Stamp;
  status: AgentStatus;
  /** Optional so an older backend that does not report settings still type-checks. */
  model?: string | null;
  effort?: Effort | null;
  mode?: AgentMode;
  /** Set on sub-agent sessions: the session that delegated to this one. */
  parentSessionId?: string | null;
  orchestrator?: boolean;
}
export interface ProjectSettings {
  orchestrator: { prompt: string; providerId: string | null; model: string | null; effort: string | null };
  vaults: Vault[];
}
export interface Vault { path: string; label: string; selected: string[] }
export interface VaultNote { path: string; title: string; description: string }
export interface SkillSuggestProgress {
  jobId: string;
  status: "running" | "done" | "error" | "cancelled";
  phase: "rules" | "ai";
  done: number;
  total: number;
  selected?: string[];
  error?: string;
  hint?: string;
}

export interface VaultScan { notes: VaultNote[]; truncated: boolean }
export interface AgentProject { id: string; name: string; path: string; createdAt: Stamp; sessions: AgentSession[] }
export type ProviderKind = string;
export interface ProviderKindInfo { kind: ProviderKind; label: string; installed: boolean }
export const DEFAULT_PROVIDER_KINDS: readonly ProviderKindInfo[] = [
  { kind: "claude", label: "Claude", installed: true },
  { kind: "codex", label: "ChatGPT", installed: true },
  { kind: "gemini", label: "Antigravity", installed: true },
  { kind: "cursor", label: "Cursor", installed: true },
  { kind: "grok", label: "Grok", installed: true },
  { kind: "opencode", label: "OpenCode", installed: true },
  { kind: "pi", label: "Pi", installed: true },
  { kind: "kiro", label: "Kiro", installed: true },
  { kind: "fx", label: "fx", installed: true },
  { kind: "muse", label: "Muse Code", installed: true },
];
const FALLBACK_PROVIDER_NAME: Record<string, string> = Object.fromEntries(DEFAULT_PROVIDER_KINDS.map((k) => [k.kind, k.label]));
export function providerName(kind: string, kinds: readonly ProviderKindInfo[] = []): string {
  const found = kinds.find((k) => k.kind === kind);
  if (found?.label) return found.label;
  if (FALLBACK_PROVIDER_NAME[kind]) return FALLBACK_PROVIDER_NAME[kind];
  return kind ? `${kind[0].toUpperCase()}${kind.slice(1)}` : "Agent";
}
export function toProviderKinds(raw: unknown): ProviderKindInfo[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ProviderKindInfo[] = [];
  for (const item of raw) {
    const r = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const kind = typeof r.kind === "string" ? r.kind.trim() : "";
    if (!kind || seen.has(kind)) continue;
    seen.add(kind);
    const label = typeof r.label === "string" && r.label.trim() ? r.label.trim() : providerName(kind);
    out.push({ kind, label, installed: r.installed === true });
  }
  return out;
}
export function resolveProviderKinds(kinds: readonly ProviderKindInfo[], providers: readonly AgentProvider[] = []): ProviderKindInfo[] {
  const base = kinds.length ? [...kinds] : [...DEFAULT_PROVIDER_KINDS];
  const seen = new Set(base.map((k) => k.kind));
  for (const p of providers) {
    if (!seen.has(p.kind)) {
      seen.add(p.kind);
      base.push({ kind: p.kind, label: providerName(p.kind), installed: true });
    }
  }
  return base;
}
export interface AgentProvider { enabled?: boolean; id: string; kind: ProviderKind; label: string; profileDir: string | null; allowSubAgent: boolean; createdAt: Stamp; email?: string | null }
export type ProviderSignIn = { attemptId: string; kind: string } & (
  { state: "pending"; needsCode?: boolean; canResume?: boolean } | { state: "connected"; providerId: string } | { state: "failed"; message: string }
);
export interface AgentState { projects: AgentProject[]; providers: AgentProvider[] }
export interface ProviderStatus { installed: boolean; version: string | null; error: string | null; latest?: string | null; outdated?: boolean }
export interface ProviderUpdate { package?: string | null; publisher?: string | null; limitation?: string | null; installed: string | null; available: string | null; outdated: boolean; canUpdate: boolean; instructions: boolean; error?: string | null }
export interface AgentTool {
  toolUseId: string;
  name: string;
  input: unknown;
  state: "started" | "done" | "error";
  output: string | null;
}
export interface TurnConfiguration {
  providerId: string;
  providerKind: string;
  accountLabel: string;
  model: string | null;
  effort: Effort | null;
}

export function configurationChanges(before?: TurnConfiguration, after?: TurnConfiguration): string[] {
  if (!before || !after) return [];
  const name = (kind: string) => kind === "codex" ? "OpenAI" : kind === "api" ? "OpenAI-compatible API" : providerName(kind);
  const label = (value: string | null) => value ? effortLabel(value) : "Default";
  const changes = [];
  if (before.providerKind !== after.providerKind) {
    changes.push(name(before.providerKind) + " → " + name(after.providerKind));
  } else if (before.providerId !== after.providerId) {
    const next = before.accountLabel === after.accountLabel ? after.accountLabel + " (other profile)" : after.accountLabel;
    changes.push(before.accountLabel + " → " + next);
  }
  if (before.model !== after.model) changes.push("Model: " + (before.model ?? "Default") + " → " + (after.model ?? "Default"));
  if (before.effort !== after.effort) changes.push("Thinking: " + label(before.effort) + " → " + label(after.effort));
  return changes;
}

export interface LocalReference { id:string; path:string; name:string; kind:"file"|"folder" }
export interface AgentMessage {
  delivery?:"accepted"|"unknown";
  localPaths?:string[];
  localReferences?:LocalReference[];
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  tool?: AgentTool;
  createdAt: Stamp;
  /** Names only; the bytes are never kept after sending. */
  attachments?: { id?: string; mime?: string; bytes?: number; provenance?: string; name: string; kind: string }[];
  turnSettings?: TurnConfiguration;
  retryable?: boolean;
  /** An inline error row produced by an `error` event. */
  error?: boolean;
  /** Set on a delegation row: the sub-agent session that does the work. */
  childSessionId?: string;
}
export type AgentEvent =
  | { kind: "status"; status: AgentStatus }
  | { kind: "session"; providerSessionId: string; model?: string }
  | { kind: "text"; messageId: string; delta: string }
  | { kind: "thinking"; messageId: string; delta: string }
  | { kind: "tool"; toolUseId: string; name: string; input: unknown; state: AgentTool["state"]; output: string | null; childSessionId?: string }
  | { kind: "done"; durationMs: number; costUsd: number | null }
  | { kind: "error"; message: string; retryable?: boolean }
  | { kind: "retrying"; attempt: number; total: number }
  | { kind: "context"; reading: ContextReading }
  | { kind: "tokens"; usage: Omit<UsageTotals, "runs"> }
  | { kind: "usage" }
  | { kind: "exited" };
export interface AgentEnvelope { sessionId: string; event: AgentEvent }
export interface Transcript {
  messages: AgentMessage[];
  status: AgentStatus;
  retry?: { attempt: number; total: number };
  lastRun: { durationMs: number; costUsd: number | null } | null;
}
export const EMPTY_STATE: AgentState = { projects: [], providers: [] };
/** An older backend sends neither `kind` nor `allowSubAgent`. */
export const toProvider = (p: AgentProvider): AgentProvider =>
  ({ ...p, kind: typeof p.kind === "string" && p.kind.trim() ? p.kind.trim() : "claude", allowSubAgent: p.allowSubAgent === true });
export const toAgentState = (state: AgentState): AgentState => ({ ...state, providers: state.providers.map(toProvider) });
/** Non-empty kinds in backend/default order, then any extra kinds; instances keep the backend's order. */
export function groupProviders(providers: readonly AgentProvider[], kinds: readonly ProviderKindInfo[] = []) {
  const order: ProviderKind[] = [];
  for (const k of kinds) if (!order.includes(k.kind)) order.push(k.kind);
  for (const k of DEFAULT_PROVIDER_KINDS) if (!order.includes(k.kind)) order.push(k.kind);
  for (const p of providers) if (!order.includes(p.kind)) order.push(p.kind);
  return order.flatMap((kind) => { const items = providers.filter((p) => p.kind === kind); return items.length ? [{ kind, items }] : []; });
}
export const setProviderSubAgent = (state: AgentState, id: string, allowSubAgent: boolean): AgentState =>
  ({ ...state, providers: state.providers.map((p) => p.id === id ? { ...p, allowSubAgent } : p) });
export const emptyTranscript = (status: AgentStatus = "idle"): Transcript => ({ messages: [], status, lastRun: null });

const lastIndex = (messages: AgentMessage[], match: (message: AgentMessage) => boolean) => {
  for (let i = messages.length - 1; i >= 0; --i) if (match(messages[i])) return i;
  return -1;
};
const replaceAt = (messages: AgentMessage[], index: number, next: AgentMessage) =>
  messages.map((message, i) => i === index ? next : message);

/** Pure: merges text deltas by messageId and tool lifecycle by toolUseId. */
export function applyAgentEvent(transcript: Transcript, event: AgentEvent, now = Date.now()): Transcript {
  const { messages } = transcript;
  switch (event.kind) {
    case "retrying": return { ...transcript, retry: { attempt: event.attempt, total: event.total } };
    case "status": return { ...transcript, status: event.status };
    case "session":
    case "thinking":
    case "usage":
    case "context":
    case "tokens":
    case "exited": return transcript;
    case "text": {
      const index = lastIndex(messages, (m) => m.id === event.messageId && m.role === "assistant");
      return { ...transcript, retry: undefined, messages: index < 0
        ? [...messages, { id: event.messageId, role: "assistant", text: event.delta, createdAt: now }]
        : replaceAt(messages, index, { ...messages[index], text: messages[index].text + event.delta }) };
    }
    case "tool": {
      const index = lastIndex(messages, (m) => m.tool?.toolUseId === event.toolUseId);
      const tool: AgentTool = { toolUseId: event.toolUseId, name: event.name, input: event.input, state: event.state,
        output: event.output ?? (index < 0 ? null : messages[index].tool?.output ?? null) };
      const child = event.childSessionId ? { childSessionId: event.childSessionId } : {};
      return { ...transcript, messages: index < 0
        ? [...messages, { id: `tool:${event.toolUseId}`, role: "tool", text: "", tool, createdAt: now, ...child }]
        : replaceAt(messages, index, { ...messages[index], ...child, tool }) };
    }
    case "done": return { ...transcript, status: "idle", retry: undefined, lastRun: { durationMs: event.durationMs, costUsd: event.costUsd } };
    case "error": return { ...transcript, status: "error", retry: undefined, messages: [...messages,
      { id: `error:${messages.length}:${now}`, role: "assistant", text: event.message, createdAt: now, error: true, retryable: event.retryable }] };
  }
}
export function addUserMessage(transcript: Transcript, text: string, now = Date.now(), attachments?: AgentMessage["attachments"], metadata?: Pick<AgentMessage, "id" | "turnSettings" | "localPaths" | "localReferences">): Transcript {
  return { ...transcript, status: "running", lastRun: null,
    messages: [...transcript.messages, { id: `user:${transcript.messages.length}:${now}`, role: "user", text, createdAt: now, ...metadata,
      ...(attachments?.length && { attachments }) }] };
}

// ---- tree helpers ----
export const stampMs = (stamp: Stamp) => {
  const value = typeof stamp === "number" ? stamp : Date.parse(stamp);
  return Number.isFinite(value) ? (value < 1e11 ? value * 1000 : value) : 0;
};
export const sortProjects = (projects: readonly AgentProject[]) =>
  [...projects].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id));
export const sortSessions = (sessions: readonly AgentSession[]) =>
  [...sessions].sort((a, b) => stampMs(b.updatedAt) - stampMs(a.updatedAt) || a.id.localeCompare(b.id));
export interface SessionNode { session: AgentSession; children: SessionNode[] }
/** Sub-agents nest under their parent; a child whose parent is missing is shown as a root. */
export function sessionTree(sessions: readonly AgentSession[]): SessionNode[] {
  const nodes = new Map(sessions.map((session) => [session.id, { session, children: [] as SessionNode[] }]));
  const roots: SessionNode[] = [];
  for (const session of sortSessions(sessions)) {
    const parent = session.parentSessionId && session.parentSessionId !== session.id ? nodes.get(session.parentSessionId) : undefined;
    (parent ? parent.children : roots).push(nodes.get(session.id)!);
  }
  return roots;
}
export function descendantIds(sessions: readonly AgentSession[], id: string): string[] {
  const found: string[] = [];
  for (const queue = [id]; queue.length;) {
    const parent = queue.pop();
    for (const s of sessions) if (s.parentSessionId === parent && s.id !== id && !found.includes(s.id)) { found.push(s.id); queue.push(s.id); }
  }
  return found;
}
export const runningChildren = (sessions: readonly AgentSession[], parentId: string) =>
  sessions.filter((s) => s.parentSessionId === parentId && s.status === "running").length;
/** A collapsed project still shows its most urgent session state. */
export function projectStatus(project: AgentProject): AgentStatus {
  if (project.sessions.some((s) => s.status === "running")) return "running";
  return project.sessions.some((s) => s.status === "error") ? "error" : "idle";
}
export function setSessionStatus(state: AgentState, sessionId: string, status: AgentStatus, now = Date.now()): AgentState {
  if (!state.projects.some((p) => p.sessions.some((s) => s.id === sessionId && s.status !== status))) return state;
  return { ...state, projects: state.projects.map((p) => ({ ...p, sessions: p.sessions.map((s) =>
    s.id === sessionId ? { ...s, status, updatedAt: now } : s) })) };
}
export const findSession = (state: AgentState, id: string | null) =>
  state.projects.flatMap((p) => p.sessions).find((s) => s.id === id) ?? null;
export function newIds(before: readonly string[], after: readonly string[]) {
  const known = new Set(before);
  return after.filter((id) => !known.has(id));
}
export function relativeTime(stamp: Stamp, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - stampMs(stamp)) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
export const middleTruncate = (text: string, max = 44) =>
  text.length <= max ? text : `${text.slice(0, Math.ceil((max - 1) / 2))}…${text.slice(text.length - Math.floor((max - 1) / 2))}`;
export function titleFromPrompt(prompt: string) {
  const subject = prompt.trim()
    .replace(/^(?:hey|hi|hello|cześć|hej|siema|dzień dobry)(?=[\s,!.?]|$)[\s,!.?]*/iu, "")
    .replace(/^(?:could you|can you|please|czy możesz|proszę|możesz)\s+/iu, "")
    .replace(/^(?:help me with|pomóż mi z|tell me about|opowiedz mi o|write (?:me )?(?:an? )?|napisz (?:mi )?)\s*/iu, "")
    .replace(/^[#*>\s]+/u, "").split(/[\r\n]|[.!?]\s/u)[0].replace(/\s+/g," ").trim();
  if (!subject) return "New chat";
  const words = subject.split(" ");
  let title = words.shift()!;
  for (const word of words.slice(0, 8)) {
    if (Array.from(title + " " + word).length > 58) break;
    title += " " + word;
  }
  return Array.from(title).slice(0, 58).join("");
}

// ---- tool and text rendering helpers ----
const SUMMARY_KEYS = ["command", "file_path", "path", "pattern", "url", "query", "description"];
export function toolSummary(input: unknown, max = 120): string {
  let text = "";
  if (typeof input === "string") text = input;
  else if (input && typeof input === "object") {
    const record = input as Record<string, unknown>;
    const key = SUMMARY_KEYS.find((k) => typeof record[k] === "string");
    text = key ? String(record[key]) : JSON.stringify(input) ?? "";
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
/** First line of what was delegated; delegation input is `{task|prompt|description}` or plain text. */
export function delegateTask(input: unknown, max = 160): string {
  const record = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const text = typeof input === "string" ? input : ["task", "prompt", "description"].map((k) => record[k]).find((v): v is string => typeof v === "string") ?? toolSummary(input, 1000);
  const line = text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
/** Last non-empty line of the newest assistant text: the live "what is it doing" hint of a running sub-agent. */
export function lastTextLine(messages: readonly AgentMessage[]): string {
  for (let i = messages.length - 1; i >= 0; --i) {
    const m = messages[i];
    const line = m.role === "assistant" && !m.error ? m.text.trim().split(/\r?\n/).at(-1)?.trim() : "";
    if (line) return line.slice(0, 300);
  }
  return "";
}
export type TextBlock = { kind: "text"; text: string } | { kind: "code"; lang: string; text: string };
/** Fenced blocks only; an unclosed fence (mid-stream) renders as code so far. */
export function parseBlocks(source: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  const parts = source.split(/^```/m);
  parts.forEach((part, i) => {
    if (i % 2 === 0) { if (part.trim()) blocks.push({ kind: "text", text: part.replace(/^\n|\n$/g, "") }); return; }
    const newline = part.indexOf("\n");
    const lang = (newline < 0 ? part : part.slice(0, newline)).trim();
    const body = newline < 0 ? "" : part.slice(newline + 1).replace(/\n$/, "");
    blocks.push({ kind: "code", lang, text: body });
  });
  return blocks;
}
/** A link is shown as text with its target in `url`; it is never rendered as an anchor. */
export type InlinePart = { kind: "text" | "code" | "bold"; text: string } | { kind: "link"; text: string; url: string };
export function parseInline(text: string): InlinePart[] {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\))/).filter(Boolean).map((part): InlinePart => {
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
    return part.startsWith("`") && part.endsWith("`") && part.length > 2 ? { kind: "code", text: part.slice(1, -1) }
      : part.startsWith("**") && part.endsWith("**") && part.length > 4 ? { kind: "bold", text: part.slice(2, -2) }
      : link ? { kind: "link", text: link[1], url: link[2] }
      : { kind: "text", text: part };
  });
}
export type MdBlock = { kind: "p"; text: string } | { kind: "h"; level: number; text: string } | { kind: "ul" | "ol"; items: string[] };
/** Headings (#..###), bullet and numbered lists, paragraphs. Applied to the non-code text of a message. */
export function parseMarkdown(source: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => { if (paragraph.length) blocks.push({ kind: "p", text: paragraph.join("\n") }); paragraph = []; };
  for (const line of source.split("\n")) {
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    const item = /^\s*(?:([-*+])|\d+[.)])\s+(.+)$/.exec(line);
    if (heading) { flush(); blocks.push({ kind: "h", level: heading[1].length, text: heading[2] }); }
    else if (item) {
      flush();
      const kind = item[1] ? "ul" : "ol";
      const last = blocks.at(-1);
      if (last?.kind === kind) last.items.push(item[2]); else blocks.push({ kind, items: [item[2]] });
    } else if (!line.trim()) flush();
    else paragraph.push(line);
  }
  flush();
  return blocks;
}
export type ToolKind = "shell" | "read" | "edit" | "search" | "web" | "task" | "other";
const TOOL_KINDS: Record<string, ToolKind> = { Bash: "shell", BashOutput: "shell", Read: "read", Edit: "edit", Write: "edit", MultiEdit: "edit",
  NotebookEdit: "edit", Grep: "search", Glob: "search", WebFetch: "web", WebSearch: "web", Task: "task", Agent: "task", TodoWrite: "task" };
export const toolKind = (name: string): ToolKind => TOOL_KINDS[name] ?? "other";

// ---- persisted UI state ----
export const AGENT_UI_KEY = "xim3k-hub:agent-ui:v1";
export interface AgentUi { projectId: string | null; sessionId: string | null; collapsed: string[]; changes: boolean }
export const DEFAULT_AGENT_UI: AgentUi = { projectId: null, sessionId: null, collapsed: [], changes: false };
export function parseAgentUi(raw: string | null): AgentUi {
  try {
    const value: unknown = JSON.parse(raw || "null");
    if (!value || typeof value !== "object") return DEFAULT_AGENT_UI;
    const { projectId, sessionId, collapsed, changes } = value as Record<string, unknown>;
    return {
      projectId: typeof projectId === "string" ? projectId : null,
      sessionId: typeof sessionId === "string" ? sessionId : null,
      collapsed: Array.isArray(collapsed) ? collapsed.filter((id): id is string => typeof id === "string").slice(0, 256) : [],
      changes: changes === true,
    };
  } catch { return DEFAULT_AGENT_UI; }
}
export function loadAgentUi(storage?: Pick<Storage, "getItem">): AgentUi {
  try { return parseAgentUi((storage ?? localStorage).getItem(AGENT_UI_KEY)); } catch { return DEFAULT_AGENT_UI; }
}
export function saveAgentUi(ui: AgentUi, storage?: Pick<Storage, "setItem">) {
  try { (storage ?? localStorage).setItem(AGENT_UI_KEY, JSON.stringify(ui)); } catch { /* private mode or blocked storage */ }
}

// ---- tree search ----
export function filterProjects(projects: readonly AgentProject[], query: string): readonly AgentProject[] {
  const q = query.trim().toLowerCase();
  if (!q) return projects;
  return projects.flatMap((p) => {
    if (p.name.toLowerCase().includes(q)) return [p];
    // A matching sub-agent keeps its parents visible so it stays reachable in the tree.
    const byId = new Map(p.sessions.map((s) => [s.id, s]));
    const keep = new Set<string>();
    for (const s of p.sessions) if (s.title.toLowerCase().includes(q))
      for (let c: AgentSession | undefined = s; c && !keep.has(c.id); c = c.parentSessionId ? byId.get(c.parentSessionId) : undefined) keep.add(c.id);
    return keep.size ? [{ ...p, sessions: p.sessions.filter((s) => keep.has(s.id)) }] : [];
  });
}
export const projectOf = (state: AgentState, sessionId: string) => state.projects.find((p) => p.sessions.some((s) => s.id === sessionId));

// ---- per-session settings (model, effort, mode) ----
export interface SessionSettings { model: string | null; effort: Effort | null; mode: AgentMode }
export const DEFAULT_SETTINGS: SessionSettings = { model: null, effort: null, mode: "chat" };
export function sessionSettings(source: Partial<SessionSettings> | null | undefined): SessionSettings {
  if (!source || typeof source !== "object") return DEFAULT_SETTINGS;
  const effort = typeof source.effort === "string" ? source.effort.trim() : "";
  return { model: typeof source.model === "string" && source.model && source.model !== "default" ? source.model : null,
    effort: effort || null, mode: source.mode === "plan" ? "plan" : "chat" };
}
export function setSessionSettings(state: AgentState, sessionId: string, patch: Partial<SessionSettings & Pick<AgentSession, "providerInstanceId" | "effectiveModel" | "providerSessionId" | "context">>): AgentState {
  const current = findSession(state, sessionId);
  if (!current) return state;
  const before = sessionSettings(current);
  const next = { ...before, ...patch };
  if (next.model !== before.model || (patch.providerInstanceId && current.providerInstanceId !== patch.providerInstanceId)) {
    next.context ??= null;
    next.effectiveModel ??= null;
  }
  if (!("context" in next || "effectiveModel" in next || "providerSessionId" in next) && next.model === before.model && next.effort === before.effort && next.mode === before.mode
    && (patch.providerInstanceId === undefined || patch.providerInstanceId === current.providerInstanceId)) return state;
  return { ...state, projects: state.projects.map((p) => ({ ...p, sessions: p.sessions.map((s) => s.id === sessionId ? { ...s, ...next } : s) })) };
}
/** New sessions inherit the last used model, effort and mode. */
export const AGENT_LAST_KEY = "xim3k-hub:agent-last:v1";
export function loadLastSettings(storage?: Pick<Storage, "getItem">): SessionSettings {
  try { return sessionSettings(JSON.parse((storage ?? localStorage).getItem(AGENT_LAST_KEY) || "null")); } catch { return DEFAULT_SETTINGS; }
}
export function saveLastSettings(settings: SessionSettings, storage?: Pick<Storage, "setItem">) {
  try { (storage ?? localStorage).setItem(AGENT_LAST_KEY, JSON.stringify(settings)); } catch { /* private mode or blocked storage */ }
}

// ---- model list ----
export interface AgentModel { id: string; name: string; description: string; supportsEffort: boolean; effortLevels: string[] }
export interface ModelsState { authenticationRequired?: boolean; models: AgentModel[]; loading: boolean; error: string }
export function usableProvider(p: AgentProvider, models: ModelsState | undefined, status?: ProviderStatus) {
  return p.enabled !== false && !models?.error && status?.installed !== false &&
    (p.kind !== "claude" || !!models?.models.length);
}
export const EMPTY_MODELS: ModelsState = { models: [], loading: false, error: "" };
const str = (value: unknown) => typeof value === "string" ? value : "";
export function toModelsState(raw: unknown): ModelsState {
  const { models, error, authenticationRequired } = (raw && typeof raw === "object" ? raw : {}) as { models?: unknown; error?: unknown; authenticationRequired?: boolean };
  return { ...(authenticationRequired === true && { authenticationRequired: true }), loading: false, error: str(error), models: !Array.isArray(models) ? [] : models.flatMap((item): AgentModel[] => {
    const m = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    return typeof m.id === "string" && m.id ? [{ id: m.id, name: str(m.name) || m.id, description: str(m.description),
      supportsEffort: m.supportsEffort === true, effortLevels: Array.isArray(m.effortLevels) ? m.effortLevels.filter((l): l is string => typeof l === "string") : [] }] : [];
  }) };
}
export interface ModelChoice { id: string | null; name: string; description: string; efforts: Effort[] }
const effortsOf = (m: AgentModel | undefined): Effort[] =>
  m?.supportsEffort ? [...new Set(m.effortLevels.map((l) => l.trim()).filter((l) => l && l.toLowerCase() !== "none"))] : [];
/** Lists concrete backend models when present; keeps a sole `default` alias under its display name or a single fallback when empty. */
export function modelChoices(models: readonly AgentModel[]): ModelChoice[] {
  const concrete = models.filter((m) => m.id !== "default");
  if (concrete.length) return concrete.map((m) => ({ id: m.id, name: m.name, description: m.description, efforts: effortsOf(m) }));
  const sole = models.find((m) => m.id === "default");
  if (sole) return [{ id: null, name: sole.name || "Default model", description: sole.description || "Use the account's default model", efforts: effortsOf(sole) }];
  return [{ id: null, name: "Default model", description: "Use the account's default model", efforts: [] }];
}
export const currentChoice = (choices: readonly ModelChoice[], model: string | null) => choices.find((c) => c.id === model) ?? choices[0];
export const reconcileEffort = (effort: Effort | null, choice: ModelChoice) => effort && choice.efforts.includes(effort) ? effort : null;

// ---- attachments ----
export const ATTACH_LIMITS = { files: 8, fileBytes: 8 * 1024 * 1024, totalBytes: 24 * 1024 * 1024 } as const;
export interface AttachmentPayload { id?: string; provenance?: string; name: string; mime: string; dataBase64: string }
export interface PendingAttachment { id: string; name: string; mime: string; size: number; dataUrl: string }
export const attachmentKind = (mime: string) => mime.startsWith("image/") ? "image" : "file";
export const toPayload = (a: PendingAttachment): AttachmentPayload => ({ name: a.name, mime: a.mime, dataBase64: a.dataUrl.slice(a.dataUrl.indexOf(",") + 1) });
/** Picks which incoming files fit the limits (in order) and explains the rest. */
export function checkAttachments(existing: readonly { size: number }[], incoming: readonly { name: string; size: number }[]) {
  let count = existing.length;
  let total = existing.reduce((sum, a) => sum + a.size, 0);
  const accepted: number[] = [];
  const errors = new Set<string>();
  incoming.forEach((file, i) => {
    if (count >= ATTACH_LIMITS.files) errors.add(`At most ${ATTACH_LIMITS.files} attachments per message.`);
    else if (file.size > ATTACH_LIMITS.fileBytes) errors.add(`"${file.name}" is larger than 8 MB.`);
    else if (total + file.size > ATTACH_LIMITS.totalBytes) errors.add(`"${file.name}" would exceed the 24 MB total.`);
    else { accepted.push(i); count++; total += file.size; }
  });
  return { accepted, errors: [...errors] };
}

// ---- git status and diff ----
export type GitCode = "M" | "A" | "D" | "R" | "?";
export interface GitFile { path: string; status: GitCode; staged: boolean }
export interface GitStatus { isRepo: boolean; branch: string | null; files: GitFile[]; error: string }
export interface GitState { loading: boolean; status: GitStatus | null; error: string }
export interface GitDiff { diff: string; truncated: boolean; error: string }
const GIT_CODES: readonly string[] = ["M", "A", "D", "R", "?"];
export function toGitStatus(raw: unknown): GitStatus {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { isRepo: r.isRepo === true, branch: typeof r.branch === "string" && r.branch ? r.branch : null, error: str(r.error),
    files: Array.isArray(r.files) ? r.files.flatMap((f): GitFile[] => {
      const file = (f && typeof f === "object" ? f : {}) as Record<string, unknown>;
      return typeof file.path === "string" && file.path ? [{ path: file.path, staged: file.staged === true,
        status: GIT_CODES.includes(file.status as string) ? file.status as GitCode : "M" }] : [];
    }) : [] };
}
export function toGitDiff(raw: unknown): GitDiff {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { diff: str(r.diff), truncated: r.truncated === true, error: str(r.error) };
}
export interface DiffLine { kind: "meta" | "hunk" | "add" | "del" | "ctx"; text: string; oldNo?: number; newNo?: number }
/** Unified diff to numbered lines. Stops at `max` lines so a huge diff cannot freeze the panel. */
export function parseDiff(diff: string, max = 4000): { lines: DiffLine[]; clipped: boolean } {
  const lines: DiffLine[] = [];
  const source = diff.split(/\r?\n/);
  if (source.at(-1) === "") source.pop();
  let oldNo = 0, newNo = 0, inHunk = false;
  for (const line of source) {
    if (lines.length >= max) return { lines, clipped: true };
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) { inHunk = true; oldNo = +hunk[1]; newNo = +hunk[2]; lines.push({ kind: "hunk", text: line }); }
    else if (line.startsWith("diff --git")) { inHunk = false; lines.push({ kind: "meta", text: line }); }
    else if (!inHunk || line.startsWith("\\")) lines.push({ kind: "meta", text: line });
    else if (line[0] === "+") lines.push({ kind: "add", text: line.slice(1), newNo: newNo++ });
    else if (line[0] === "-") lines.push({ kind: "del", text: line.slice(1), oldNo: oldNo++ });
    else lines.push({ kind: "ctx", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
  }
  return { lines, clipped: false };
}

/** Subscription limit window with a reset time. */
export interface UsageWindow {
  scope?: {type: "account" | "unknown" | "model" | "modelFamily" | "surface"; id?: string};
  durationMinutes?: number | null;
  id: string; kind: "session" | "weekly" | "other"; label: string; usedPercent: number; resetsAt?: string }
export interface UsageTotals { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number | null; runs: number; estimatedTokens?: boolean; estimatedCost?: boolean; unpriced?: boolean; cacheSavingsUsd?: number }
/** Per provider instance. `windows` is empty when the provider exposes no limits (see `unavailable`). */
export interface ProviderUsage {
  ordinary?:boolean;
  history?: { sessionId: string; model: string; totals: UsageTotals; days: Record<string, UsageTotals> }[];
  rate?: { mid: number; effectiveDate: string };
  providerId: string;
  checkedAt: string;
  plan?: string;
  windows: UsageWindow[];
  /** Why there are no windows, e.g. "Not exposed by Gemini" or "API key: no plan limits". */
  unavailable?: string;
  error?: string;
  totals: UsageTotals;
}

export function providerBrand(kind?: ProviderKind) {
  switch (kind) {
    case "codex": return "openai";
    case "claude": return "anthropic";
    case "gemini": return "google";
    case "grok": return "xai";
    default: return "custom";
  }
}
