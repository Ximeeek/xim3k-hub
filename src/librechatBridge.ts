declare const __HUB_BUILD__: Record<string,string>;
import { quotaState } from "./agentUsageModel";
import { groupProviders, providerBrand } from "./agentModel";
import { invoke as desktopInvoke } from "@tauri-apps/api/core";
async function localName(name?: string) {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return "";
  const value = desktopInvoke<string | null>("agent_display_name", {name: name ?? null});
  // A damaged optional preference should never prevent access to chat history.
  return name === undefined ? value.catch(() => "") : value;
}
import { createXim3kApi, type Xim3kActions } from "./librechatXim3kApi";
import type {
  AgentMessage,
  AgentProject,
  AgentProvider,
  AgentSession,
  AgentTool,
  AttachmentPayload,
  Effort,
  ModelsState,
  ProviderKind,
  TurnConfiguration,
} from "./agentModel";
import {
  ATTACH_LIMITS,
  checkAttachments,
  configurationChanges,
  delegateTask,
  descendantIds,
  findSession,
  modelChoices, usableProvider,
  projectOf,
  providerName,
  sortProjects,
  sortSessions,
  stampMs,
  titleFromPrompt,
  toolSummary,
} from "./agentModel";
import type { AgentStore } from "./agentStore";

export interface LibreChatBridge {
  request(request: Request, actions?: Xim3kActions): Promise<Response>;
  leaveDraft?(): void;
  forgetGeneration(sessionId: string): void;
  dispose(): void;
}

export const STANDALONE_PROJECT_ID = "00000000-0000-4000-8000-000000000001";
const NO_PARENT = "00000000-0000-0000-0000-000000000000";
const LOCAL_USER_ID = "local-user";
const LOCAL_SESSION_TOKEN = "local-workspace-session";
const BOOT_ISO = new Date().toISOString();
const PROTOCOL_VERSION = 2;
const SUBAGENT_TOOL_NAME = "subagent";
const TEXT_ONLY = "Custom API accounts support text only. Remove attachments or select a file-capable CLI provider.";
const MAX_STAGED_FILES = ATTACH_LIMITS.files * 4;
const UNSAFE_NAME_RE = /[<>:"/\\|?*\x00-\x1f]/g;

const DEFAULT_ROLES: Record<string, unknown> = {
  PROMPTS: { USE: false, CREATE: false, SHARE: false, SHARE_PUBLIC: false },
  BOOKMARKS: { USE: false },
  MEMORIES: { USE: false, CREATE: false, UPDATE: false, READ: false, OPT_OUT: false },
  AGENTS: { USE: true, CREATE: false, SHARE: false, SHARE_PUBLIC: false },
  MULTI_CONVO: { USE: false },
  TEMPORARY_CHAT: { USE: false },
  RUN_CODE: { USE: true },
  WEB_SEARCH: { USE: false },
  PEOPLE_PICKER: { VIEW_USERS: false, VIEW_GROUPS: false, VIEW_ROLES: false },
  MARKETPLACE: { USE: false },
  FILE_SEARCH: { USE: false },
  FILE_CITATIONS: { USE: false },
  MCP_SERVERS: { USE: false, CREATE: false, SHARE: false, SHARE_PUBLIC: false, CONFIGURE_OBO: false },
  REMOTE_AGENTS: { USE: false, CREATE: false, SHARE: false, SHARE_PUBLIC: false },
  SKILLS: { USE: false, CREATE: false, SHARE: false, SHARE_PUBLIC: false },
  SHARED_LINKS: { CREATE: false, SHARE: false, SHARE_PUBLIC: false },
  SCHEDULES: { USE: false, CREATE: false },
  PROJECTS: { USE: true, CREATE: true },
  AGENT_EVENTS: { USE: false, CREATE: false },
};

const LOCAL_USER = {
  id: LOCAL_USER_ID,
  _id: LOCAL_USER_ID,
  username: "local",
  email: "local@xim3k.hub",
  name: "",
  avatar: "",
  role: "USER",
  provider: "local",
  twoFactorEnabled: false,
  createdAt: BOOT_ISO,
  updatedAt: BOOT_ISO,
};

type StagedFile = {
  owner: string;
  provenance: string;
  fileId: string;
  name: string;
  mime: string;
  bytes: number;
  dataBase64: string;
  createdAt: string;
};

type ToolTracker = {
  stepId: string;
  index: number;
  state: AgentTool["state"];
  closed: boolean;
  isSubagent: boolean;
  subagentStarted: boolean;
  childTextLengths: Map<string, number>;
  childToolStates: Map<string, AgentTool["state"]>;
  childToolCompleted: Set<string>;
  childStepCount: number;
};

type ActiveStream = {
  providerKind: string;
  accountLabel: string;
  streamId: string;
  sessionId: string;
  conversationId: string;
  generationCreatedAt: number;
  userMessageId: string;
  responseMessageId: string;
  parentMessageId: string;
  startIndex: number;
  endpoint: string;
  model: string;
  providerId: string;
  retryStatus?: string;
  onRetryStatus?: Xim3kActions["retryStatus"];
  active: boolean;
  aborted: boolean;
  terminalStatus?: "complete" | "error" | "aborted";
  frames: unknown[];
  stepIndex: number;
  textStepIds: Map<string, string>;
  textEmittedLengths: Map<string, number>;
  toolTrackers: Map<string, ToolTracker>;
  errorEmittedIds: Set<string>;
  openedChildren: Set<string>;
  listeners: Set<(frame: unknown | null) => void>;
  unsub?: () => void;
};

const json = (data: unknown, status = 200, extraHeaders?: Record<string, string>) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });

const apiError = (error: string, status: number, extra?: Record<string, unknown>) =>
  json({ error, message: error, ...extra }, status);

const toIso = (stamp: number | string | undefined) => {
  const ms = stamp === undefined ? 0 : stampMs(stamp);
  return ms > 0 ? new Date(ms).toISOString() : BOOT_ISO;
};

function normalizeApiPath(rawUrl: string): { path: string; url: URL } | null {
  let url: URL;
  try {
    url = new URL(rawUrl, "http://localhost");
  } catch {
    return null;
  }
  const raw = url.pathname;
  if (raw === "/health" || raw === "/librechat/health") {
    return { path: "/health", url };
  }
  const stripped =
    raw === "/librechat/api" || raw.startsWith("/librechat/api/")
      ? raw.slice("/librechat".length)
      : raw;
  if (stripped !== "/api" && !stripped.startsWith("/api/")) return null;
  const trimmed = stripped.length > 4 ? stripped.replace(/\/+$/, "") : stripped;
  return { path: trimmed, url };
}

function fnv1a32(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function deriveHex24(id: string): string {
  const cleanHex = id.replace(/-/g, "").toLowerCase();
  if (/^[a-f\d]{24,}$/.test(cleanHex)) return cleanHex.slice(0, 24);
  return (fnv1a32(id, 0x811c9dc5) + fnv1a32(`a:${id}`, 0x9e3779b9) + fnv1a32(`b:${id}`, 0x85ebca6b)).slice(0, 24);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function sanitizeFileName(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? "";
  const clean = base.replace(UNSAFE_NAME_RE, "_").trim().replace(/[. ]+$/, "").slice(0, 120);
  return clean || "file";
}

const declaresEfforts = (kind: ProviderKind | undefined) => kind !== "claude" && kind !== "codex";

/** LibreChat's OpenAI settings carry the thinking-level slider the per-model `modelReasoningEfforts`
 *  below fill in; the icon still follows `providerId`, which keeps the provider's own kind. */
const endpointTypeOf = (kind: ProviderKind | undefined) => declaresEfforts(kind) ? "openAI" : kindToEndpoint(kind);

function kindToEndpoint(kind: ProviderKind | undefined): "anthropic" | "openAI" | "google" {
  if (kind === "codex" || kind === "api") return "openAI";
  if (kind === "gemini") return "google";
  return "anthropic";
}

export function buildProviderEndpointMap(providers: readonly AgentProvider[]) {
  const counts = new Map<string, number>();
  const idToEndpoint = new Map<string, string>();
  const endpointToProvider = new Map<string, AgentProvider>();
  for (const p of providers) {
    const base = p.label.trim() || providerName(p.kind);
    const seen = (counts.get(base) ?? 0) + 1;
    counts.set(base, seen);
    const key = seen === 1 ? base : `${base} (${seen})`;
    idToEndpoint.set(p.id, key);
    endpointToProvider.set(key, p);
  }
  return { idToEndpoint, endpointToProvider };
}

function resolveProvider(
  providers: readonly AgentProvider[],
  hint: string | null | undefined,
): AgentProvider | undefined {
  if (!providers.length) return undefined;
  if (!hint) return providers[0];
  const { endpointToProvider } = buildProviderEndpointMap(providers);
  return (
    endpointToProvider.get(hint) ??
    providers.find((p) => p.id === hint) ??
    providers.find((p) => kindToEndpoint(p.kind) === hint || p.kind === hint)
  );
}

type ModelMapping = {
  displayModels: string[];
  defaultDisplay: string;
  effortsByDisplay: Record<string, string[]>;
  toDisplay: (backendModel: string | null | undefined) => string;
  fromDisplay: (displayModel: string) => string | null;
};

function buildModelMapping(modelsState: ModelsState | undefined): ModelMapping {
  const choices = modelsState?.models.length ? modelChoices(modelsState.models) : [];
  const counts = new Map<string, number>();
  for (const choice of choices) {
    const base = choice.name.trim() || choice.id || "Default model";
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const used = new Set<string>();
  const displayModels: string[] = [];
  const idToDisplay = new Map<string, string>();
  const displayToId = new Map<string, string | null>();
  const effortsByDisplay: Record<string, string[]> = {};

  for (const choice of choices) {
    const base = choice.name.trim() || choice.id || "Default model";
    let display = (counts.get(base) ?? 0) > 1 ? `${base} (${choice.id ?? "default"})` : base;
    if (used.has(display)) {
      let n = 2;
      while (used.has(`${display} #${n}`)) n += 1;
      display = `${display} #${n}`;
    }
    used.add(display);
    displayModels.push(display);
    if (choice.id) idToDisplay.set(choice.id, display);
    displayToId.set(display, choice.id);
    effortsByDisplay[display] = choice.efforts;
  }

  const defaultDisplay = displayModels[0] ?? "Default model";
  return {
    displayModels,
    defaultDisplay,
    effortsByDisplay,
    toDisplay: (backendModel) => {
      if (!backendModel || backendModel === "default") return defaultDisplay;
      return idToDisplay.get(backendModel) ?? backendModel;
    },
    fromDisplay: (displayModel) => {
      if (!displayModel || displayModel === "default") return null;
      if (displayToId.has(displayModel)) return displayToId.get(displayModel) ?? null;
      if (displayModel === "Default model") return null;
      return displayModel;
    },
  };
}

function serializeInput(input: unknown): string {
  if (typeof input === "string") return input;
  if (input === undefined) return "{}";
  try {
    return JSON.stringify(input) ?? "{}";
  } catch {
    return String(input);
  }
}

function mapChildStatus(status: AgentSession["status"] | undefined, toolState?: AgentTool["state"]) {
  if (toolState === "error" || status === "error") return "failed" as const;
  if (toolState === "done" || status === "idle") return "completed" as const;
  return "running" as const;
}

function subagentTypeOf(tool: AgentTool, child?: AgentSession): string {
  const input = (tool.input && typeof tool.input === "object" ? tool.input : {}) as Record<string, unknown>;
  for (const k of ["provider", "agent", "subagent_type", "subagentType", "type"]) {
    if (typeof input[k] === "string" && input[k]) return input[k];
  }
  return child?.title || tool.name || "subagent";
}

function subagentArgsJson(tool: AgentTool, child?: AgentSession): string {
  const base: Record<string, unknown> =
    tool.input && typeof tool.input === "object" && !Array.isArray(tool.input)
      ? { ...(tool.input as Record<string, unknown>) }
      : { prompt: typeof tool.input === "string" ? tool.input : serializeInput(tool.input) };
  return JSON.stringify({
    ...base,
    run_in_background: true,
    subagent_type: subagentTypeOf(tool, child),
    prompt: base.prompt ?? base.task ?? base.description ?? delegateTask(tool.input, 500),
    intent: base.intent ?? delegateTask(tool.input, 120),
  });
}

function subagentHandleOutput(childId: string, tool: AgentTool, child?: AgentSession): string {
  return JSON.stringify({
    background_task_id: childId,
    subagent_thread_id: childId,
    tool: SUBAGENT_TOOL_NAME,
    subagent_type: subagentTypeOf(tool, child),
    status: mapChildStatus(child?.status, tool.state),
    message: `Delegated to subagent (background_task_id: ${childId}).`,
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function createLibreChatBridge(store: AgentStore): LibreChatBridge {
  const projectToHex = new Map<string, string>();
  const hexToProject = new Map<string, string>();
  const stagedFiles = new Map<string, StagedFile>();
  // During first send the iframe may still be on /c/new. Retire this binding
  // as soon as the frame leaves the draft or another draft starts uploading.
  let promotion: { session: string; message: string; ids: Set<string> } | undefined;
  const committing = new Map<string, string>();
  let restored = false;
  const drafts = () => typeof window === "undefined" ? undefined : window.xim3kDrafts;
  function restoreUploads() {
    const saved = drafts();
    if (restored || !saved) return;
    restored = true;
    for (const key of saved.keys().filter(key => key.startsWith("upload:"))) {
      const file: StagedFile = JSON.parse(saved.get(key)!);
      if (file.owner && !store.getSnapshot().error && !store.getSnapshot().loading && !findSession(store.getSnapshot().state, file.owner)) saved.update(key, null);
      else stagedFiles.set(file.fileId, file);
    }
  }
  function forgetUpload(id: string) {
    drafts()?.update("upload:" + id, null);
    committing.delete(id);
    return stagedFiles.delete(id);
  }
  function forgetDraft(sid: string) {
    for (const [id, file] of stagedFiles) if (file.owner === sid) forgetUpload(id);
    for(const key of drafts()?.keys()??[])if(key.startsWith("localPaths:"+sid+":"))drafts()?.update(key,null);
    for (const key of ["textDraft_", "filesDraft_", "localPaths:"]) drafts()?.update(key + sid, null);
  }
  function fileInfo(file: StagedFile) {
    return { _id: file.fileId, file_id: file.fileId, user: LOCAL_USER_ID, filename: file.name,
      filepath: "/api/files/download/" + LOCAL_USER_ID + "/" + file.fileId,
      type: file.mime, bytes: file.bytes, source: "local", embedded: false,
      context: "message_attachment", createdAt: file.createdAt, updatedAt: file.createdAt };
  }
  const streamsById = new Map<string, ActiveStream>();
  const latestStreamByConvo = new Map<string, ActiveStream>();
  const historyRefreshes = new Map<string, Xim3kActions["modelsReady"]>();
  let disposed = false;

  const ensureProjectHex = (projectId: string): string => {
    const cached = projectToHex.get(projectId);
    if (cached) return cached;
    let candidate = deriveHex24(projectId);
    let salt = 0;
    while (hexToProject.has(candidate) && hexToProject.get(candidate) !== projectId) {
      salt += 1;
      candidate = deriveHex24(`${projectId}#${salt}`);
    }
    projectToHex.set(projectId, candidate);
    hexToProject.set(candidate, projectId);
    return candidate;
  };

  const syncProjectsMap = (projects: readonly AgentProject[]) => {
    for (const p of projects) ensureProjectHex(p.id);
  };

  const resolveProject = (idOrHex: string | null | undefined): AgentProject | undefined => {
    if (!idOrHex) return undefined;
    const projects = store.getSnapshot().state.projects;
    syncProjectsMap(projects);
    const normalized = idOrHex.toLowerCase();
    const mappedId = hexToProject.get(normalized);
    return projects.find((p) => p.id !== STANDALONE_PROJECT_ID && (p.id === idOrHex || p.id === mappedId));
  };

  const toChatProject = (project: AgentProject) => {
    const topSessions = sortSessions(project.sessions.filter((s) => !s.parentSessionId));
    const newest = topSessions[0];
    const createdAt = toIso(project.createdAt);
    const lastConversationAt = newest ? toIso(newest.updatedAt) : null;
    return {
      _id: ensureProjectHex(project.id),
      name: project.name,
      description: project.path,
      user: LOCAL_USER_ID,
      conversationCount: topSessions.length,
      lastConversationAt,
      lastConversationId: newest?.id ?? null,
      createdAt,
      updatedAt: lastConversationAt ?? createdAt,
    };
  };

  const conversationDisplay = (
    providers: readonly AgentProvider[],
    modelsByProvider: Readonly<Record<string, ModelsState | undefined>>,
  ) => {
    const { idToEndpoint } = buildProviderEndpointMap(providers);
    const kinds = new Map(providers.map((provider) => [provider.id, provider.kind]));
    const mappings = new Map<string, ModelMapping>();
    return {
      endpoint: (providerId: string) => idToEndpoint.get(providerId) ?? endpointTypeOf(kinds.get(providerId)),
      project(session: AgentSession, project: AgentProject) {
        const providerId = session.providerInstanceId;
        const kind = kinds.get(providerId);
        const endpointType = endpointTypeOf(kind);
        let modelMap = mappings.get(providerId);
        if (!modelMap) {
          modelMap = buildModelMapping(modelsByProvider[providerId]);
          mappings.set(providerId, modelMap);
        }
        return {
          conversationId: session.id,
          title: session.title || "New Chat",
          titleSetByUser: session.titleSetByUser !== false,
          endpoint: idToEndpoint.get(providerId) ?? endpointType,
          endpointType,
          model: modelMap.toDisplay(session.model),
          ...(session.effort && (endpointType === "anthropic" ? { effort: session.effort } : { reasoning_effort: session.effort })),
          chatProjectId: project.id === STANDALONE_PROJECT_ID ? undefined : ensureProjectHex(project.id),
          user: LOCAL_USER_ID,
          isArchived: false,
          pinned: false,
          createdAt: toIso(session.createdAt),
          updatedAt: toIso(session.updatedAt),
        };
      },
    };
  };

  const toConversation = (
    session: AgentSession,
    project: AgentProject,
    providers: readonly AgentProvider[],
    modelsByProvider: Readonly<Record<string, ModelsState | undefined>>,
  ) => conversationDisplay(providers, modelsByProvider).project(session, project);

  const refreshHistoryModels = (session: AgentSession, modelsReady?: Xim3kActions["modelsReady"]) => {
    const providerId = session.providerInstanceId;
    const snap = store.getSnapshot();
    const current = snap.models[providerId];
    if (current && !current.error && !current.loading) return;
    if (!snap.state.providers.some((p) => p.id === providerId)) return;
    if (historyRefreshes.has(session.id)) {
      if (modelsReady) historyRefreshes.set(session.id, modelsReady);
      return;
    }
    historyRefreshes.set(session.id, modelsReady);
    void store.loadModels(providerId, false, true).then(() => {
      const loaded = store.getSnapshot().models[providerId];
      if (!disposed && loaded && loaded !== current && !loaded.error && !loaded.loading) {
        const previousModel = buildModelMapping(current).toDisplay(session.model);
        const model = buildModelMapping(loaded).toDisplay(session.model);
        if (previousModel !== model) historyRefreshes.get(session.id)?.({
          conversationId: session.id, previousModel, model,
        });
      }
    }).catch(() => undefined).finally(() => historyRefreshes.delete(session.id));
  };

  const available = (p: AgentProvider) => {
    const { models, providerStatus } = store.getSnapshot();
    return usableProvider(p, models[p.id], providerStatus[p.id]);
  };
  const probes = new Map<string, Promise<void>>();
  const prepareCatalog = async (actions?: Xim3kActions) => {
    const { state, models } = store.getSnapshot();
    const tasks = state.providers.filter(p => p.enabled !== false).map(p => {
      if (probes.has(p.id)) return probes.get(p.id);
      const before = models[p.id];
      if (before && !before.error && !before.loading) return;
      const start = performance.now();
      const task = store.loadModels(p.id, false, true).finally(() => {
        probes.delete(p.id);
        if (before !== store.getSnapshot().models[p.id]) {
          performance.measure("xim3k:probe:" + p.kind, { start });
          actions?.modelsReady?.();
        }
      });
      probes.set(p.id, task);
      return task;
    });
    if (!actions?.modelsReady) {
      // A caller without a refresh listener may consume quickly resolved local results.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled(tasks), new Promise(resolve => { timer = setTimeout(resolve, 20); })]);
      clearTimeout(timer);
    }
  };

  const buildEndpointsPayload = () => {
    const snap = store.getSnapshot();
    const { idToEndpoint } = buildProviderEndpointMap(snap.state.providers);
    const result: Record<string, unknown> = {};
    const ordered = groupProviders(snap.state.providers, snap.providerKinds).flatMap(group => group.items);
    const seen = new Set<string>();
    ordered.forEach((provider, order) => {
      const key = idToEndpoint.get(provider.id);
      const pending = !snap.models[provider.id] || snap.models[provider.id]?.loading;
      if (!key || provider.enabled === false || snap.providerStatus[provider.id]?.installed === false ||
          (!pending && (!available(provider) || !snap.models[provider.id]?.models.length))) return;
      const modelReasoningEfforts = declaresEfforts(provider.kind)
        ? Object.fromEntries(
            Object.entries(buildModelMapping(snap.models[provider.id]).effortsByDisplay).filter(([, levels]) => levels.length),
          )
        : {};
      const group = provider.kind === "api" ? "Custom endpoints" : providerName(provider.kind, snap.providerKinds);
      const reading = snap.usage?.[provider.id];
      result[key] = {
        ximGroup: group,
        ximGroupStart: !seen.has(provider.kind),
        ximQuota: reading && { providerId: provider.id, windows: reading.windows, checkedAt: reading.checkedAt,
          error: reading.error, unavailable: reading.unavailable },
        order, xim3kPending: pending,
        ximAccount: provider.kind === "api" ? undefined : provider.id,
        ximModels: Object.fromEntries(buildModelMapping(snap.models[provider.id]).displayModels.map(name =>
          [name, buildModelMapping(snap.models[provider.id]).fromDisplay(name)])),
        ...(Object.keys(modelReasoningEfforts).length ? { modelReasoningEfforts } : {}),
        type: endpointTypeOf(provider.kind),
        providerId: providerBrand(provider.kind),
        modelDisplayLabel: provider.label,
        userProvide: false,
        userProvideURL: false,
      };
      seen.add(provider.kind);
    });
    return result;
  };

  const convertTranscriptMessages = (sessionId: string, rawMessages: readonly AgentMessage[]) => {
    const snap = store.getSnapshot();
    const session = findSession(snap.state, sessionId);
    const providers = snap.state.providers;
    const provider = providers.find((p) => p.id === session?.providerInstanceId);
    const { idToEndpoint } = buildProviderEndpointMap(providers);
    const endpoint = (session && idToEndpoint.get(session.providerInstanceId)) ?? kindToEndpoint(provider?.kind);
    const modelMap = buildModelMapping(session ? snap.models[session.providerInstanceId] : undefined);
    const displayModel = modelMap.toDisplay(session?.model);
    const allSessions = snap.state.projects.flatMap((p) => p.sessions);
    const byId = new Map(allSessions.map((s) => [s.id, s]));

    const out: Record<string, unknown>[] = [];
    let parentId = NO_PARENT;
    let previousTurn: TurnConfiguration | undefined;
    let turn: TurnConfiguration | undefined;
    let turnEndpoint = endpoint;
    let turnModel = displayModel;
    let pendingAssistantParts: Record<string, unknown>[] = [];
    let pendingTexts: string[] = [];
    let pendingMessageId = "";
    let pendingCreatedAt = BOOT_ISO;
    let pendingUpdatedAt = BOOT_ISO;
    let pendingError = false;
    let pendingRetryable = false;
    let pendingHasSubagent = false;

    const flushAssistant = () => {
      if (!pendingAssistantParts.length) return;
      const msg: Record<string, unknown> = {
        messageId: pendingMessageId || `${sessionId}:assistant:${out.length}`,
        conversationId: sessionId,
        parentMessageId: parentId,
        isCreatedByUser: false,
        sender: turn?.accountLabel ?? "Unknown account",
        xim3kProvider: turn?.providerKind,
        endpoint: pendingHasSubagent ? "agents" : turnEndpoint,
        model: turnModel,
        ...(pendingRetryable && { xim3kRetryable: true }),
        text: pendingTexts.join("\n\n"),
        content: pendingAssistantParts,
        unfinished: false,
        error: pendingError,
        createdAt: pendingCreatedAt,
        updatedAt: pendingUpdatedAt,
      };
      out.push(msg);
      parentId = String(msg.messageId);
      pendingAssistantParts = [];
      pendingTexts = [];
      pendingMessageId = "";
      pendingError = false;
      pendingRetryable = false;
      pendingHasSubagent = false;
    };

    for (const m of rawMessages) {
      const ts = toIso(m.createdAt);
      if (m.role === "user") {
        flushAssistant();
        turn = m.turnSettings;
        if (turn && /^Account \d+$/.test(turn.accountLabel)) {
          const masked = providers.find(p => p.id === turn?.providerId)?.label;
          if (masked?.includes("…@")) turn = { ...turn, accountLabel: masked };
        }
        const changes = configurationChanges(previousTurn, turn);
        previousTurn = turn;
        turnEndpoint = turn ? idToEndpoint.get(turn.providerId) ?? kindToEndpoint(turn.providerKind) : endpoint;
        turnModel = turn
          ? buildModelMapping(snap.models[turn.providerId]).toDisplay(turn.model)
          : displayModel;
        const userMsg: Record<string, unknown> = {
          messageId: m.id,
          conversationId: sessionId,
          parentMessageId: parentId,
          isCreatedByUser: true,
          sender: "User",
          endpoint: turnEndpoint,
          model: turnModel,
          ...(changes.length > 0 && { xim3kChanges: changes }),
          ...(m.delivery && {xim3kDelivery:m.delivery}),
          ...(m.localPaths?.length && {xim3kLocal:m.localReferences ?? m.localPaths.map(path=>({path,name:path.split("\\").at(-1),kind:"path"}))}),
          text: m.text,
          content: [{ type: "text", text: m.text }],
          ...(m.attachments?.length && {
            files: m.attachments.map((att, idx) => ({
              file_id: att.id || m.id + ":att:" + idx,
              filename: att.name, bytes: att.bytes, source: "local", provenance: att.provenance,
              type: att.mime || "application/octet-stream",
              filepath: att.id ? "/api/files/download/" + LOCAL_USER_ID + "/" + att.id +
                "?session=" + encodeURIComponent(sessionId) + "&message=" + encodeURIComponent(m.id) : "",
            })),
          }),
          createdAt: ts,
          updatedAt: ts,
        };
        out.push(userMsg);
        parentId = m.id;
        continue;
      }

      if (!pendingMessageId) {
        pendingMessageId = m.id;
        pendingCreatedAt = ts;
      }
      pendingUpdatedAt = ts;

      if (m.role === "assistant") {
        if (m.error) {
          pendingError = true;
          pendingRetryable ||= Boolean(m.retryable);
          pendingAssistantParts.push({ type: "error", error: m.text });
        } else {
          pendingAssistantParts.push({ type: "text", text: m.text });
          if (m.text) pendingTexts.push(m.text);
        }
      } else if (m.role === "tool" && m.tool) {
        const isSubagent = Boolean(m.childSessionId);
        const child = m.childSessionId ? byId.get(m.childSessionId) : undefined;
        if (isSubagent) pendingHasSubagent = true;
        const part: Record<string, unknown> = {
          type: "tool_call",
          tool_call: {
            type: "tool_call",
            id: m.tool.toolUseId,
            name: isSubagent ? SUBAGENT_TOOL_NAME : m.tool.name,
            args: isSubagent ? subagentArgsJson(m.tool, child) : serializeInput(m.tool.input),
            output:
              isSubagent && m.childSessionId
                ? subagentHandleOutput(m.childSessionId, m.tool, child)
                : m.tool.output ?? undefined,
            progress: m.tool.state === "started" ? 0.5 : 1,
          },
          ...(isSubagent && m.childSessionId
            ? {
                persistedContent: [
                  {
                    type: "text",
                    text: m.tool.output || (child ? `${child.title} (${child.status})` : toolSummary(m.tool.input)),
                  },
                ],
              }
            : {}),
        };
        pendingAssistantParts.push(part);
      }
    }
    flushAssistant();
    return out;
  };

  const buildParentSubagentIndex = async (parentId: string) => {
    const snapBefore = store.getSnapshot();
    const parent = findSession(snapBefore.state, parentId);
    if (!parent) return null;
    if (!snapBefore.transcripts[parentId]) {
      await store.open(parentId);
    }
    const snap = store.getSnapshot();
    const children = snap.state.projects
      .flatMap((p) => p.sessions)
      .filter((s) => s.parentSessionId === parentId);
    const parentMsgs = snap.transcripts[parentId]?.messages ?? [];
    const tMessages = convertTranscriptMessages(parentId, parentMsgs);

    const summaries = children.map((child) => {
      const toolRow = parentMsgs.find((m) => m.childSessionId === child.id && m.tool);
      const toolCallId = toolRow?.tool?.toolUseId ?? `delegate-${child.id}`;
      const ownerRow = tMessages.find((tm) =>
        Array.isArray(tm.content) &&
        tm.content.some(
          (part) =>
            part &&
            typeof part === "object" &&
            (part as { type?: string; tool_call?: { id?: string } }).tool_call?.id === toolCallId,
        ),
      );
      const parentMessageId = String(ownerRow?.messageId ?? `${parentId}:assistant:0`);
      const status = mapChildStatus(child.status, toolRow?.tool?.state);
      const updatedAt = toIso(child.updatedAt);
      const startedAt = toIso(child.createdAt);
      return {
        threadId: child.id,
        parentMessageId,
        parentToolCallId: toolCallId,
        subagentType: toolRow?.tool ? subagentTypeOf(toolRow.tool, child) : child.title || "subagent",
        subagentKind: "agent" as const,
        title: child.title || "Subagent",
        origin: "tool" as const,
        status,
        updatedAt,
        latestTaskId: child.id,
        tasks: [{ taskId: child.id, status, startedAt, createdAt: updatedAt }],
        tasksTruncated: false,
      };
    });

    return {
      parentConversationId: parentId,
      children: summaries,
      childrenTruncated: false,
    };
  };

  const isDescendantSession = (all: readonly AgentSession[], ancestorId: string, candidate: AgentSession): boolean => {
    let current: AgentSession | undefined = candidate;
    const seen = new Set<string>();
    while (current?.parentSessionId && !seen.has(current.id)) {
      seen.add(current.id);
      if (current.parentSessionId === ancestorId) return true;
      current = all.find((s) => s.id === current!.parentSessionId);
    }
    return false;
  };

  const buildSubagentThreadView = async (parentId: string, threadId: string) => {
    const snapBefore = store.getSnapshot();
    const allBefore = snapBefore.state.projects.flatMap((p) => p.sessions);
    const child = allBefore.find((s) => s.id === threadId);
    if (!child || !isDescendantSession(allBefore, parentId, child)) return null;
    if (!snapBefore.transcripts[threadId]) {
      await store.open(threadId);
    }
    const immediateParentId = child.parentSessionId || parentId;
    if (!store.getSnapshot().transcripts[immediateParentId]) {
      await store.open(immediateParentId);
    }
    const snap = store.getSnapshot();
    const parentMsgs = snap.transcripts[immediateParentId]?.messages ?? [];
    const toolRow = parentMsgs.find((m) => m.childSessionId === threadId && m.tool);
    const parentTMessages = convertTranscriptMessages(immediateParentId, parentMsgs);
    const parentToolCallId = toolRow?.tool?.toolUseId ?? `delegate-${threadId}`;
    const ownerRow = parentTMessages.find((tm) =>
      Array.isArray(tm.content) &&
      tm.content.some(
        (p) => (p as { tool_call?: { id?: string } })?.tool_call?.id === parentToolCallId,
      ),
    );
    const childMsgs = snap.transcripts[threadId]?.messages ?? [];
    const activity = childMsgs.flatMap<
      | { type: "writing"; text: string }
      | {
          type: "tool";
          toolCallId: string;
          name: string;
          input: string;
          output: string | undefined;
          status: "running" | "failed" | "completed";
        }
    >((m) => {
      if (m.role === "assistant" && m.text) {
        return [{ type: "writing", text: m.text }];
      }
      if (m.role === "tool" && m.tool) {
        return [
          {
            type: "tool",
            toolCallId: m.tool.toolUseId,
            name: m.tool.name,
            input: toolSummary(m.tool.input),
            output: m.tool.output ?? undefined,
            status:
              m.tool.state === "error"
                ? "failed"
                : m.tool.state === "done"
                  ? "completed"
                  : "running",
          },
        ];
      }
      return [];
    });
    const messages = childMsgs
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m, idx, arr) => ({
        messageId: m.id,
        parentMessageId: idx === 0 ? null : arr[idx - 1].id,
        role: m.role as "user" | "assistant",
        text: m.text,
        createdAt: toIso(m.createdAt),
        ...(m.error && { error: true }),
      }));

    let depth = 1;
    let cur: AgentSession | undefined = child;
    const depthSeen = new Set<string>();
    while (cur?.parentSessionId && cur.parentSessionId !== parentId && !depthSeen.has(cur.id)) {
      depthSeen.add(cur.id);
      depth += 1;
      cur = allBefore.find((s) => s.id === cur!.parentSessionId);
    }

    return {
      threadId: child.id,
      parentConversationId: immediateParentId,
      parentMessageId: String(ownerRow?.messageId ?? `${immediateParentId}:assistant:0`),
      parentToolCallId,
      subagentType: toolRow?.tool ? subagentTypeOf(toolRow.tool, child) : child.title || "subagent",
      subagentKind: "agent" as const,
      depth,
      title: child.title || "Subagent",
      status: mapChildStatus(child.status, toolRow?.tool?.state),
      activity,
      activityTruncated: false,
      messages,
      historyTruncated: false,
      updatedAt: toIso(child.updatedAt),
    };
  };

  const pushFrame = (stream: ActiveStream, frame: unknown) => {
    stream.frames.push(frame);
    for (const listener of stream.listeners) listener(frame);
  };

  const closeStream = (stream: ActiveStream) => {
    stream.active = false;
    if (stream.retryStatus) stream.onRetryStatus?.(stream.sessionId);
    stream.retryStatus = undefined;
    stream.unsub?.();
    stream.unsub = undefined;
    for (const listener of stream.listeners) listener(null);
    stream.listeners.clear();
  };

  const buildSubagentUpdateEnvelope = (
    stream: ActiveStream,
    tool: AgentTool,
    childId: string,
    child: AgentSession | undefined,
    phase: string,
    data?: unknown,
  ) => ({
    event: "on_subagent_update",
    data: {
      runId: stream.responseMessageId,
      parentRunId: stream.responseMessageId,
      subagentRunId: childId,
      parentToolCallId: tool.toolUseId,
      subagentType: subagentTypeOf(tool, child),
      subagentKind: "agent",
      subagentAgentId: child?.providerInstanceId ?? stream.endpoint,
      phase,
      data,
      timestamp: new Date().toISOString(),
    },
  });

  const syncStreamProgress = (stream: ActiveStream) => {
    if (!stream.active || disposed) return;
    const snap = store.getSnapshot();
    const session = findSession(snap.state, stream.sessionId);
    const transcript = snap.transcripts[stream.sessionId];
    if (!transcript) return;
    const retry = transcript.retry;
    const retryStatus = retry && `Provider unavailable. Retrying (attempt ${retry.attempt} of ${retry.total})…`;
    if (stream.retryStatus !== retryStatus) {
      stream.retryStatus = retryStatus;
      stream.onRetryStatus?.(stream.sessionId, retryStatus);
    }

    const allSessions = snap.state.projects.flatMap((p) => p.sessions);
    const sessionById = new Map(allSessions.map((s) => [s.id, s]));
    const msgs = transcript.messages.slice(stream.startIndex);
    let fatalErrorText: string | null = null;

    for (const msg of msgs) {
      if (msg.role === "assistant") {
        if (msg.error) {
          fatalErrorText = msg.text || "Generation failed";
          if (!stream.errorEmittedIds.has(msg.id)) {
            stream.errorEmittedIds.add(msg.id);
          }
          continue;
        }
        let stepId = stream.textStepIds.get(msg.id);
        if (!stepId) {
          stepId = `step_${++stream.stepIndex}`;
          stream.textStepIds.set(msg.id, stepId);
          pushFrame(stream, {
            event: "on_run_step",
            data: {
              id: stepId,
              runId: stream.responseMessageId,
              type: "message_creation",
              index: stream.stepIndex - 1,
              status: "in_progress",
              created_at: Math.floor(Date.now() / 1000),
              stepDetails: {
                type: "message_creation",
                message_creation: { message_id: stream.responseMessageId },
              },
            },
          });
        }
        const prevLen = stream.textEmittedLengths.get(msg.id) ?? 0;
        if (msg.text.length > prevLen) {
          const deltaText = msg.text.slice(prevLen);
          stream.textEmittedLengths.set(msg.id, msg.text.length);
          pushFrame(stream, {
            event: "on_message_delta",
            data: {
              id: stepId,
              delta: { content: { type: "text", text: deltaText } },
            },
          });
        }
      } else if (msg.role === "tool" && msg.tool) {
        const tool = msg.tool;
        const childId = msg.childSessionId;
        const child = childId ? sessionById.get(childId) : undefined;
        let tracker = stream.toolTrackers.get(tool.toolUseId);
        if (!tracker) {
          const stepId = `step_${++stream.stepIndex}`;
          const index = stream.stepIndex - 1;
          tracker = {
            stepId,
            index,
            state: tool.state,
            closed: false,
            isSubagent: Boolean(childId),
            subagentStarted: false,
            childTextLengths: new Map(),
            childToolStates: new Map(),
            childToolCompleted: new Set(),
            childStepCount: 0,
          };
          stream.toolTrackers.set(tool.toolUseId, tracker);
          const args = tracker.isSubagent ? subagentArgsJson(tool, child) : serializeInput(tool.input);
          pushFrame(stream, {
            event: "on_run_step",
            data: {
              id: stepId,
              runId: stream.responseMessageId,
              type: "tool_calls",
              index,
              status: "in_progress",
              created_at: Math.floor(Date.now() / 1000),
              stepDetails: {
                type: "tool_calls",
                tool_calls: [
                  {
                    type: "tool_call",
                    id: tool.toolUseId,
                    name: tracker.isSubagent ? SUBAGENT_TOOL_NAME : tool.name,
                    args,
                  },
                ],
              },
            },
          });
        }

        if (tracker.isSubagent && childId) {
          if (!tracker.subagentStarted) {
            tracker.subagentStarted = true;
            pushFrame(stream, buildSubagentUpdateEnvelope(stream, tool, childId, child, "start", {}));
          }
          if (!stream.openedChildren.has(childId)) {
            stream.openedChildren.add(childId);
            if (!snap.transcripts[childId]) void store.open(childId);
          }
          const childTranscript = snap.transcripts[childId];
          if (childTranscript) {
            for (const cm of childTranscript.messages) {
              if (cm.role === "assistant" && !cm.error) {
                const prev = tracker.childTextLengths.get(cm.id) ?? 0;
                if (cm.text.length > prev) {
                  const delta = cm.text.slice(prev);
                  tracker.childTextLengths.set(cm.id, cm.text.length);
                  pushFrame(
                    stream,
                    buildSubagentUpdateEnvelope(stream, tool, childId, child, "message_delta", {
                      id: `cstep_${cm.id}`,
                      delta: { content: [{ type: "text", text: delta }] },
                    }),
                  );
                }
              } else if (cm.role === "tool" && cm.tool) {
                const prevToolState = tracker.childToolStates.get(cm.tool.toolUseId);
                if (!prevToolState) {
                  tracker.childToolStates.set(cm.tool.toolUseId, cm.tool.state);
                  const cStepId = `cstep_tool_${++tracker.childStepCount}`;
                  pushFrame(
                    stream,
                    buildSubagentUpdateEnvelope(stream, tool, childId, child, "run_step", {
                      id: cStepId,
                      type: "tool_calls",
                      index: tracker.childStepCount - 1,
                      stepDetails: {
                        type: "tool_calls",
                        tool_calls: [
                          {
                            type: "tool_call",
                            id: cm.tool.toolUseId,
                            name: cm.tool.name,
                            args: serializeInput(cm.tool.input),
                          },
                        ],
                      },
                    }),
                  );
                }
                if (cm.tool.state !== "started" && !tracker.childToolCompleted.has(cm.tool.toolUseId)) {
                  tracker.childToolCompleted.add(cm.tool.toolUseId);
                  tracker.childToolStates.set(cm.tool.toolUseId, cm.tool.state);
                  pushFrame(
                    stream,
                    buildSubagentUpdateEnvelope(stream, tool, childId, child, "run_step_completed", {
                      result: {
                        tool_call: {
                          id: cm.tool.toolUseId,
                          name: cm.tool.name,
                          args: serializeInput(cm.tool.input),
                          output: cm.tool.output ?? "",
                        },
                      },
                    }),
                  );
                }
              }
            }
          }
        }

        tracker.state = tool.state;
        if (tool.state !== "started" && !tracker.closed) {
          tracker.closed = true;
          if (tracker.isSubagent && childId) {
            pushFrame(
              stream,
              buildSubagentUpdateEnvelope(
                stream,
                tool,
                childId,
                child,
                tool.state === "error" ? "error" : "stop",
                tool.state === "error" ? { message: tool.output || "Subagent error" } : {},
              ),
            );
          }
          const finalOutput =
            tracker.isSubagent && childId
              ? subagentHandleOutput(childId, tool, child)
              : tool.output ?? "";
          pushFrame(stream, {
            event: "on_run_step_completed",
            data: {
              result: {
                id: tracker.stepId,
                index: tracker.index,
                type: "tool_call",
                tool_call: {
                  type: "tool_call",
                  id: tool.toolUseId,
                  name: tracker.isSubagent ? SUBAGENT_TOOL_NAME : tool.name,
                  args: tracker.isSubagent ? subagentArgsJson(tool, child) : serializeInput(tool.input),
                  output: finalOutput,
                  progress: 1,
                },
              },
            },
          });
          pushFrame(stream, {
            event: "on_run_step_closed",
            data: {
              id: tracker.stepId,
              index: tracker.index,
              status: tool.state === "error" ? "failed" : "completed",
            },
          });
        }
      }
    }

    const doneByStatus = session?.status === "idle" && transcript.status === "idle";
    const errorByStatus = session?.status === "error" || transcript.status === "error" || fatalErrorText != null;
    if (!stream.aborted && !doneByStatus && !errorByStatus) return;

    const terminalStatus: "complete" | "error" | "aborted" = stream.aborted
      ? "aborted"
      : errorByStatus
        ? "error"
        : "complete";
    stream.terminalStatus = terminalStatus;

    const allTMessages = convertTranscriptMessages(stream.sessionId, transcript.messages);
    const userId = msgs.find(m => m.role === "user")?.id;
    const userIndex = allTMessages.findIndex(message => message.messageId === userId);
    const requestMessage =
      allTMessages[userIndex] ?? {
        messageId: stream.userMessageId,
        conversationId: stream.conversationId,
        parentMessageId: stream.parentMessageId,
        isCreatedByUser: true,
        sender: "User",
        text: "",
        createdAt: new Date(stream.generationCreatedAt).toISOString(),
        updatedAt: new Date(stream.generationCreatedAt).toISOString(),
      };
    const responseMessage =
      (userIndex >= 0 ? allTMessages[userIndex + 1] : undefined) ?? {
        messageId: stream.responseMessageId,
        conversationId: stream.conversationId,
        parentMessageId: String(requestMessage.messageId),
        isCreatedByUser: false,
        sender: stream.accountLabel,
        xim3kProvider: stream.providerKind,
        endpoint: stream.endpoint,
        model: stream.model,
        text: fatalErrorText ?? "",
        content: fatalErrorText ? [{ type: "error", error: fatalErrorText }] : [{ type: "text", text: "" }],
        error: terminalStatus === "error",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    const project = projectOf(snap.state, stream.sessionId);
    const conversation =
      session && project
        ? toConversation(session, project, snap.state.providers, snap.models)
        : {
            conversationId: stream.conversationId,
            title: session?.title || "New Chat",
            endpoint: stream.endpoint,
            model: stream.model,
            createdAt: BOOT_ISO,
            updatedAt: new Date().toISOString(),
          };

    pushFrame(stream, {
      final: true,
      terminalStatus,
      ...(stream.aborted && { aborted: true }),
      generationCreatedAt: stream.generationCreatedAt,
      generationProtocolVersion: PROTOCOL_VERSION,
      requestMessage,
      responseMessage,
      conversation,
      title: session?.title || "New Chat",
      runMessages: allTMessages.length ? allTMessages : [requestMessage, responseMessage],
      ...(fatalErrorText && { error: { message: fatalErrorText } }),
    });
    closeStream(stream);
  };

  const handleChatStart = async (endpointParam: string, request: Request, actions?: Xim3kActions) => {
    const body = await readJsonBody(request);
    if (!body) return apiError("Invalid JSON request body.", 400);

    let rawText = typeof body.text === "string" ? body.text : "";
    const localRefs = body.isRegenerate ? [] : actions?.localReferences ?? [];
    if (!rawText.trim() && !body.isRegenerate && actions?.localPaths?.length) rawText = "Use the attached local path references.";
    if (/^\/(goal|compact)(?:\s|$)/i.test(rawText)) return apiError("This operation is not enabled for this session. No prompt was sent.",400);
    if (/^\/(help|status|usage|model|permissions|stop|new)\s*$/i.test(rawText)) return apiError("Choose this command from the composer menu.",400);
    if (body.files != null && !Array.isArray(body.files)) return apiError("Invalid attachments. Reattach the files.", 400);
    const fileRefs = Array.isArray(body.files) ? body.files : [];
    const attachments: AttachmentPayload[] = [];
    const checkInput: { name: string; size: number }[] = [];
    const consumedIds: string[] = [];

    for (const ref of fileRefs) {
      const id =
        ref && typeof ref === "object"
          ? ((ref as { file_id?: unknown }).file_id as string | undefined)
          : undefined;
      if (typeof id !== "string" || !id) return apiError("Incomplete upload. Remove and reattach the file.", 400);
      const staged = stagedFiles.get(id);
      if (!staged || committing.has(id)) return apiError(`Uploaded attachment "${id}" was not found or expired.`, 400);
      if (consumedIds.includes(id) || (staged.owner && staged.owner !== body.conversationId) || (actions && staged.owner !== actions.sessionId)) return apiError("Attachment belongs to another draft.", 400);
      checkInput.push({ name: staged.name, size: staged.bytes });
      attachments.push({ id, provenance: staged.provenance, name: staged.name, mime: staged.mime, dataBase64: staged.dataBase64 });
      consumedIds.push(id);
    }

    if (checkInput.length > 0) {
      const checked = checkAttachments([], checkInput);
      if (checked.errors.length > 0) {
        return apiError(checked.errors[0], 400);
      }
    }

    if (!rawText.trim() && attachments.length === 0) {
      return apiError("Message text cannot be empty.", 400);
    }

    const snapBefore = store.getSnapshot();
    const rawConvoId = typeof body.conversationId === "string" ? body.conversationId : "";
    let session =
      rawConvoId && rawConvoId !== "new" && rawConvoId !== "pending"
        ? findSession(snapBefore.state, rawConvoId)
        : null;

    if (!session && rawConvoId && rawConvoId !== "new" && rawConvoId !== "pending") {
      return apiError("This conversation could not be found.", 404);
    }
    const { endpointToProvider } = buildProviderEndpointMap(snapBefore.state.providers);
    const requested = [body.endpoint, endpointParam, body.agent_id]
      .filter((hint): hint is string => typeof hint === "string")
      .map((hint) => endpointToProvider.get(hint) ?? snapBefore.state.providers.find((p) => p.id === hint))
      .find(Boolean);
    const provider = requested ?? (session
      ? snapBefore.state.providers.find((p) => p.id === session?.providerInstanceId)
      : resolveProvider(snapBefore.state.providers, typeof body.endpoint === "string" ? body.endpoint : endpointParam));

    if (!provider) {
      return apiError("Connect Provider in Settings or switch to an available account.", 400);
    }

    const localPaths = body.isRegenerate ? [] : actions?.localPaths ?? [];
    if (localPaths.length && ((actions?.referenceAccount && actions.referenceAccount !== provider.id) || provider.kind === "api" || (session?.id ?? "") !== actions?.sessionId)) {
      return apiError("Remove local references or use a local agent in this chat.", 400);
    }
    if (attachments.length && provider.kind === "api") return apiError(TEXT_ONLY, 400);
    if (provider.enabled === false) return apiError("Provider unavailable.", 400);
    if (snapBefore.models[provider.id]?.loading || !snapBefore.models[provider.id] || snapBefore.models[provider.id]?.error) {
      await store.loadModels(provider.id);
    }

    if (!available(provider)) return apiError("Provider unavailable. Switch providers or connect an account in Settings.", 400);
    const catalog = store.getSnapshot().models[provider.id];
    const selected = typeof body.model === "string" && body.model ? body.model :
      (session?.providerInstanceId === provider.id && session.model !== "default" ? session.model : undefined);
    if (!catalog?.models.length || (selected && !buildModelMapping(catalog).displayModels.includes(selected)
        && !catalog.models.some(m => m.id === selected))) return apiError("Choose an available model.", 400);
    if (provider.kind !== "api") {
      const model = selected && (buildModelMapping(catalog).fromDisplay(selected) ?? selected);
      const quota = quotaState(provider.id, store.getSnapshot().usage?.[provider.id], model);
      if (quota.reason) return apiError(quota.reason, 400);
    }
    const existedBefore = Boolean(session);
    if (!session) {
      const requestedProject = typeof body.chatProjectId === "string" ? body.chatProjectId : "";
      const project = resolveProject(requestedProject);
      if (requestedProject && !project) return apiError("Project not found.", 404);
      const createdId = await store.createSession(project?.id ?? STANDALONE_PROJECT_ID, provider.id, titleFromPrompt(rawText.trim() || (attachments[0]?.provenance === "paste" ? new TextDecoder().decode(base64ToBytes(attachments[0].dataBase64)) : attachments[0]?.name) || ""),
        actions?.sessionId === "" ? actions.consumeDraftAccess?.(provider.id) : undefined);
      if (!createdId) {
        return apiError(store.getSnapshot().error || "Failed to create chat session.", 400);
      }
      session = findSession(store.getSnapshot().state, createdId);
      if (!session) return apiError("Created session was not found in store.", 500);
      if(actions?.draftBudget && actions.referenceAccount===provider.id){
        try{await store.budget(provider.id,createdId,actions.draftBudget)}
        catch{return apiError("Could not save your task budget. Nothing sent.",400)}
      }
    } else if (!store.getSnapshot().transcripts[session.id]) {
      await store.open(session.id);
    }

    const currentSnap = store.getSnapshot();
    const history = currentSnap.transcripts[session.id]?.messages ?? [];
    const intendedRetry = body.isRegenerate === true && !body.isEdited;
    const retryingUser = intendedRetry && history.at(-1)?.retryable ? history.at(-2) : undefined;
    if (intendedRetry && (!retryingUser || retryingUser.role !== "user" ||
        retryingUser.text !== rawText || retryingUser.turnSettings?.providerId !== provider.id || attachments.length)) {
      return apiError("This response cannot be retried in place. Send a new message with the selected provider.", 409);
    }
    const startIndex = retryingUser ? history.length - 2 : history.length;
    // LibreChat keys its active generation and Stop control by conversation ID.
    const streamId = session.id;
    const prior = latestStreamByConvo.get(session.id);
    const generationCreatedAt = Math.max(Date.now(), (prior?.generationCreatedAt ?? 0) + 1);
    const userMessageId = retryingUser?.id ??
      (typeof body.messageId === "string" && body.messageId &&
        (!attachments.length || /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(body.messageId))
        ? body.messageId : crypto.randomUUID());
    const responseMessageId =
      typeof body.responseMessageId === "string" && body.responseMessageId
        ? body.responseMessageId
        : crypto.randomUUID();
    const parentMessageId =
      typeof body.parentMessageId === "string" && body.parentMessageId ? body.parentMessageId : NO_PARENT;

    const { idToEndpoint } = buildProviderEndpointMap(currentSnap.state.providers);
    const resolvedEndpoint = idToEndpoint.get(provider.id) ?? kindToEndpoint(provider.kind);
    const modelMap = buildModelMapping(currentSnap.models[provider.id]);
    const rawModel = typeof body.model === "string" ? body.model : undefined;
    const switchingProvider = existedBefore && provider.id !== session.providerInstanceId;
    const sessionHasDefaultModel = session.model == null || session.model === "default";
    let modelToSend: string | null | undefined;
    if (rawModel === undefined) {
      modelToSend = switchingProvider ? null : undefined;
    } else if (
      existedBefore &&
      !switchingProvider &&
      sessionHasDefaultModel &&
      rawModel === modelMap.defaultDisplay
    ) {
      modelToSend = undefined;
    } else {
      modelToSend = modelMap.fromDisplay(rawModel);
    }
    const resolvedBackendModel = modelToSend === undefined ? (session.model ?? null) : modelToSend;
    const displayModel = modelMap.toDisplay(resolvedBackendModel);
    const override = body.reasoningOverride as { key?: unknown; value?: unknown } | undefined;
    const composerEffort = override &&
      (override.key === "reasoning_effort" || override.key === "effort" || override.key === "thinkingLevel") &&
      typeof override.value === "string" ? override.value : undefined;
    const rawEffort = composerEffort ?? (
      (typeof body.effort === "string" && body.effort) ||
      (typeof body.reasoning_effort === "string" && body.reasoning_effort) ||
      (typeof body.thinkingLevel === "string" && body.thinkingLevel) ||
      null);
    const effortToSend: Effort | null | undefined = provider.kind === "api"
      ? (rawEffort && modelMap.effortsByDisplay[displayModel]?.includes(rawEffort) ? rawEffort : null) :
      rawEffort === "" || rawEffort === "auto" || rawEffort === "unset" ? null :
        rawEffort && ["minimal", "low", "medium", "high", "xhigh", "max"].includes(rawEffort) ? rawEffort : undefined;
    const modeToSend = body.mode === "plan" ? ("plan" as const) : undefined;

    if (prior?.active || findSession(store.getSnapshot().state, session.id)?.status === "running") {
      return apiError("This conversation already has a running response.", 409);
    }
    if (!retryingUser && history.some(message => message.id === userMessageId)) {
      return apiError("This message has already been submitted.", 409);
    }
    const accountLabel = provider.label || "Account";
    const turnSettings: TurnConfiguration = retryingUser?.turnSettings ?? {
      providerId: provider.id, providerKind: provider.kind, accountLabel,
      model: resolvedBackendModel,
      effort: effortToSend === undefined ? (switchingProvider ? null : session.effort ?? null) : effortToSend,
    };
    const previous = history.slice(0, startIndex).reverse().find(item => item.role === "user");
    const changes = configurationChanges(previous?.turnSettings, turnSettings);
    if (prior) streamsById.delete(prior.streamId);

    const stream: ActiveStream = {
      streamId,
      sessionId: session.id,
      conversationId: session.id,
      generationCreatedAt,
      userMessageId,
      responseMessageId,
      parentMessageId,
      startIndex,
      endpoint: resolvedEndpoint,
      model: displayModel,
      accountLabel: turnSettings.accountLabel,
      providerKind: turnSettings.providerKind,
      providerId: provider.id,
      onRetryStatus: actions?.retryStatus,
      active: true,
      aborted: false,
      frames: [],
      stepIndex: 0,
      textStepIds: new Map(),
      textEmittedLengths: new Map(),
      toolTrackers: new Map(),
      errorEmittedIds: new Set(),
      openedChildren: new Set(),
      listeners: new Set(),
    };
    streamsById.set(streamId, stream);
    latestStreamByConvo.set(session.id, stream);

    const createdUserMessage = {
      messageId: userMessageId,
      conversationId: session.id,
      parentMessageId,
      isCreatedByUser: true,
      sender: "User",
      endpoint: resolvedEndpoint,
      model: displayModel,
      ...(localRefs.length && {xim3kLocal:localRefs}),
      text: rawText,
      content: [{ type: "text", text: rawText }],
      createdAt: new Date(generationCreatedAt).toISOString(),
      updatedAt: new Date(generationCreatedAt).toISOString(),
      ...(consumedIds.length && { files: consumedIds.map(id => {
        const info = fileInfo(stagedFiles.get(id)!);
        return { ...info, filepath: info.filepath + "?session=" + encodeURIComponent(session.id) +
          "&message=" + encodeURIComponent(userMessageId) };
      }) }),
      ...(changes.length > 0 && { xim3kChanges: changes }),
    };

    pushFrame(stream, {
      created: true,
      streamId,
      generationCreatedAt,
      generationProtocolVersion: PROTOCOL_VERSION,
      message: createdUserMessage,
      turn: { responseMessageId },
    });

    // A provider can publish hundreds of deltas per second. Revisit this turn
    // only when its session tree, transcript or a delegated child changed.
    let priorSnapshot = store.getSnapshot();
    stream.unsub = store.subscribe(() => {
      const next = store.getSnapshot();
      const last = priorSnapshot;
      priorSnapshot = next;
      if (next.state === last.state && next.transcripts[stream.sessionId] === last.transcripts[stream.sessionId]) {
        let changed = false;
        for (const id of stream.openedChildren) {
          if (next.transcripts[id] !== last.transcripts[id]) { changed = true; break; }
        }
        if (!changed) return;
      }
      syncStreamProgress(stream);
    });

    if (actions?.sessionId === "" && !existedBefore && consumedIds.length) {
      promotion = { session: session.id, message: userMessageId, ids: new Set(consumedIds) };
    }
    const accepted = await store.send(session.id, rawText, {
      messageId: userMessageId, turnSettings, localPaths, localReferences:localRefs,
      ...(session.titleSetByUser === false && session.title === "New chat" && { topic: titleFromPrompt(rawText) }),
      ...(retryingUser && { retryMessageId: retryingUser.id }),
      ...(switchingProvider && { providerId: provider.id }),
      ...(modelToSend !== undefined && { model: modelToSend }),
      ...(effortToSend !== undefined && { effort: effortToSend }),
      ...(modeToSend && { mode: modeToSend }),
      ...(attachments.length > 0 && { attachments }),
    });
    if (accepted) {
      if (!existedBefore) actions?.promoted?.(session.id);
      if (localPaths.length) actions?.pathsAccepted?.(localPaths);
      for (const id of consumedIds) {
        const file = stagedFiles.get(id);
        if (!file) continue;
        file.owner = session.id;
        committing.set(id, userMessageId);
        drafts()?.update("upload:" + id, null);
        // Keep the bytes in memory until native lookup verifies both the message
        // reference and the encrypted file. The durable copy now belongs to the chat.
        void store.attachment(session.id, userMessageId, id).then(data => {
          if (data === file.dataBase64 && stagedFiles.get(id) === file) {
            committing.delete(id);
            stagedFiles.delete(id);
          }
        }).catch(() => {});
      }
      if (session.titleSetByUser === false && session.title === "New chat" && titleFromPrompt(rawText) !== "New chat") {
        await store.load();
        if (typeof window !== "undefined") window.document.querySelector<HTMLIFrameElement>("iframe[title=LibreChat]")?.contentWindow?.dispatchEvent(new Event("xim3k-title-updated"));
      }
    } else if (consumedIds.length) {
      if (promotion?.message === userMessageId) promotion = undefined;
      const draft = drafts();
      const key = "filesDraft_" + (rawConvoId || "new");
      if (!draft?.get(key)) draft?.update(key, JSON.stringify({
        fileIds: consumedIds, pastedTextIds: consumedIds.filter(id => stagedFiles.get(id)?.provenance === "paste"),
      }));
    }

    return json({
      streamId,
      conversationId: session.id,
      generationCreatedAt,
      generationProtocolVersion: PROTOCOL_VERSION,
      status: "started",
    });
  };

  const handleStreamSse = (streamId: string, request: Request, resume: boolean) => {
    const stream = streamsById.get(streamId);
    if (!stream) return apiError("Generation stream not found.", 404);

    const encoder = new TextEncoder();
    const encodeSse = (frame: unknown) => encoder.encode(`event: message\ndata: ${JSON.stringify(frame)}\n\n`);
    let cleanup: (() => void) | undefined;

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const finish = () => {
          if (closed) return;
          closed = true;
          cleanup?.();
          try {
            controller.close();
          } catch {
            // Stream already closed by consumer.
          }
        };

        if (resume) {
          controller.enqueue(encodeSse({ sync: true, streamId, generationProtocolVersion: PROTOCOL_VERSION }));
        }
        for (const frame of stream.frames) {
          controller.enqueue(encodeSse(frame));
        }
        if (!stream.active) {
          finish();
          return;
        }

        const listener = (frame: unknown | null) => {
          if (closed) return;
          if (frame === null) {
            finish();
            return;
          }
          controller.enqueue(encodeSse(frame));
        };
        stream.listeners.add(listener);

        const onAbort = () => {
          stream.listeners.delete(listener);
          finish();
        };
        request.signal.addEventListener("abort", onAbort, { once: true });
        cleanup = () => {
          stream.listeners.delete(listener);
          request.signal.removeEventListener("abort", onAbort);
        };
      },
      cancel() {
        cleanup?.();
      },
    });

    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
      },
    });
  };

  const handleUpload = async (request: Request, owner = "") => {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return apiError("Expected multipart/form-data upload.", 400);
    }
    const entry = form.get("file");
    if (entry == null || typeof entry === "string") {
      return apiError("Upload is missing a file field.", 400);
    }
    if (entry.size > ATTACH_LIMITS.fileBytes) {
      return apiError("File exceeds the 8 MB per-file limit.", 400);
    }
    const endpoint = String(form.get("endpoint") ?? "");
    const { endpointToProvider } = buildProviderEndpointMap(store.getSnapshot().state.providers);
    if (endpointToProvider.get(endpoint)?.kind === "api") return apiError(TEXT_ONLY, 400);
    let name = entry.name;
    if (form.has("file_id")) {
      try { name = decodeURIComponent(name); } catch { /* literal percent in a filename */ }
    }
    const fileName = sanitizeFileName(name || "file");
    const mime = entry.type.toLowerCase() || "application/octet-stream";
    if (mime.startsWith("image/") && !/^image\/(png|jpeg|gif|webp)$/.test(mime)) {
      return apiError("Unsupported image format. Use PNG, JPEG, GIF or WebP.", 415);
    }
    const fileId = crypto.randomUUID();
    const bytes = new Uint8Array(await entry.arrayBuffer());
    const dataBase64 = bytesToBase64(bytes);
    const nowIso = new Date().toISOString();

    if ([...stagedFiles.values()].reduce((total, file) => total + file.bytes, bytes.length) > ATTACH_LIMITS.totalBytes * 2)
      return apiError("Pending drafts exceed 48 MB. Remove an unused upload.", 400);
    if (stagedFiles.size >= MAX_STAGED_FILES) {
      return apiError("Too many pending uploads. Remove unused attachments from drafts and try again.", 400);
    }
    stagedFiles.set(fileId, {
      owner, provenance: String(form.get("provenance") || "file"),
      fileId,
      name: fileName,
      mime,
      bytes: bytes.byteLength,
      dataBase64,
      createdAt: nowIso,
    });

    const file = stagedFiles.get(fileId)!;
    drafts()?.update("upload:" + fileId, JSON.stringify(file));
    try { await drafts()?.flush(); }
    catch {
      forgetUpload(fileId);
      return apiError("Could not save encrypted upload. Reattach the file.", 500);
    }
    return json({ ...fileInfo(file), originalName: fileName, object: "file", usage: 0,
      temp_file_id: form.get("file_id") || fileId });
  };

  const isUnsupportedFeaturePath = (path: string): string | null => {
    const prefixes: [string, string][] = [
      ["/api/share", "Shared links"],
      ["/api/memories", "Memories"],
      ["/api/keys", "User API keys"],
      ["/api/api-keys", "API keys"],
      ["/api/auth/2fa", "Two-factor authentication"],
      ["/api/auth/passkey", "Passkey authentication"],
      ["/api/auth/login", "Password login"],
      ["/api/auth/register", "Account registration"],
      ["/api/schedules", "Scheduled tasks"],
      ["/api/mcp", "External MCP management"],
      ["/api/actions", "Custom actions"],
      ["/api/prompts", "Prompt library"],
      ["/api/user/plugins", "User plugins"],
      ["/api/balance", "Token balance"],
      ["/api/transactions", "Transactions"],
      ["/api/code-environments", "Remote code environments"],
      ["/api/files/speech", "Speech synthesis and transcription"],
      ["/api/files/trash", "File trash"],
      ["/api/agents/tools", "Agent tools"],
    ];
    for (const [prefix, label] of prefixes) {
      if (path === prefix || path.startsWith(`${prefix}/`)) return label;
    }
    if (path === "/api/search") return "Global message search";
    if (
      path === "/api/convos/fork" ||
      path === "/api/convos/duplicate" ||
      path === "/api/convos/import" ||
      path === "/api/convos/all" ||
      path === "/api/convos/pin" ||
      path === "/api/convos/seen" ||
      path === "/api/convos/unread" ||
      path.startsWith("/api/convos/archive")
    ) {
      return "Conversation archiving, pinning, forking, or import";
    }
    if (path === "/api/messages/branch" || /^\/api\/messages\/[^/]+\/[^/]+\/feedback$/.test(path)) {
      return "Message branching and feedback";
    }
    if (
      path === "/api/agents/chat/resume" ||
      path === "/api/agents/chat/compact" ||
      path.startsWith("/api/agents/chat/steer") ||
      path.startsWith("/api/agents/chat/queued-turns")
    ) {
      return "Steer, queued turns, compaction, and resume";
    }
    if (/^\/api\/projects\/[^/]+\/files/.test(path)) return "Project file attachments";
    if (/^\/api\/convos\/[^/]+\/subagents\/[^/]+\/control$/.test(path)) {
      return "Subagent mid-run control";
    }
    return null;
  };

  const bridge: LibreChatBridge = {
    leaveDraft() { promotion = undefined; },
    forgetGeneration(sessionId: string) {
      const stream = latestStreamByConvo.get(sessionId);
      if (stream) {
        closeStream(stream);
        streamsById.delete(stream.streamId);
      }
      latestStreamByConvo.delete(sessionId);
    },
    async request(request: Request, actions?: Xim3kActions): Promise<Response> {
      if (disposed) return apiError("LibreChat bridge has been disposed.", 503);
      const method = request.method.toUpperCase();
      const parsed = normalizeApiPath(request.url);
      if (!parsed) return apiError("Not found.", 404);
      const { path, url } = parsed;
      restoreUploads();
      if (actions?.sessionId || (method === "POST" && /^\/api\/files(?:\/images)?$/.test(path))) promotion = undefined;
      if (path === "/api/xim3k/profile") {
        if (method === "GET") return json({name: await localName()});
        const body = await readJsonBody(request);
        if (method !== "POST" || typeof body?.name !== "string") return apiError("Invalid name", 400);
        return json({name: await localName(body.name)});
      }
      if (path === "/api/xim3k/retry-status" && method === "GET") {
        const stream = latestStreamByConvo.get(actions?.sessionId ?? "");
        return json(stream?.retryStatus ?? null);
      }
      if (path === "/api/xim3k/retry-cancel" && method === "POST") {
        const stream = latestStreamByConvo.get(actions?.sessionId ?? "");
        const body = await readJsonBody(request);
        const { endpointToProvider } = buildProviderEndpointMap(store.getSnapshot().state.providers);
        const provider = typeof body?.endpoint === "string" && endpointToProvider.get(body.endpoint);
        if (stream?.active && stream.retryStatus && provider && provider.id !== stream.providerId) {
          stream.aborted = true;
          await store.interrupt(stream.sessionId);
        }
        return json({ ok: true });
      }
      if (path.startsWith("/api/xim3k/")) return xim3k(path.slice("/api/xim3k/".length), request, actions);

      if (path === "/health") {
        return method === "GET"
          ? new Response("OK", { status: 200 })
          : apiError("Method not allowed.", 405, { allow: "GET" });
      }

      if (path === "/api/files/speech/config/get") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        return json({ engineTTS: "browser", ttsExternal: false, speechToText: false, sttExternal: false });
      }

      const unsupported = isUnsupportedFeaturePath(path);
      if (unsupported) {
        return apiError(`${unsupported} is not supported in the local desktop workspace.`, 501);
      }

      // ---- Auth & startup ----
      if (path === "/api/auth/refresh") {
        if (method !== "POST") return apiError("Method not allowed.", 405);
        return json({ token: LOCAL_SESSION_TOKEN, user: {...LOCAL_USER, name: await localName() ?? ""} });
      }
      if (path === "/api/auth/logout") {
        if (method !== "POST") return apiError("Method not allowed.", 405);
        return json({ message: "Local workspace session remains active." });
      }
      if (path === "/api/user") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        return json({...LOCAL_USER, name: await localName() ?? ""});
      }
      if (path === "/api/user/terms") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        return json({ termsAccepted: true });
      }
      if (path === "/api/user/settings/favorites" || path === "/api/user/settings/pinned-order" || path === "/api/user/settings/favorites/tools") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        return json([]);
      }
      const roleMatch = /^\/api\/roles\/([^/]+)$/.exec(path);
      if (roleMatch) {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const roleName = decodeURIComponent(roleMatch[1]);
        if (roleName !== "USER" && roleName !== "ADMIN") return apiError("Unknown role.", 404);
        return json({ name: roleName, permissions: DEFAULT_ROLES });
      }
      if (path === "/api/config") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        await prepareCatalog(actions);
        const snap = store.getSnapshot();
        const endpoints = buildEndpointsPayload();
        const { idToEndpoint } = buildProviderEndpointMap(snap.state.providers);
        const recent = snap.state.projects.flatMap(p => p.sessions)
          .filter(s => !s.orchestrator && !s.parentSessionId && s.model && snap.models[s.providerInstanceId]?.models.some(m => m.id === s.model)
            && Object.hasOwn(endpoints, idToEndpoint.get(s.providerInstanceId) ?? ""))
          .sort((a,b) => Number(new Date(b.updatedAt)) - Number(new Date(a.updatedAt)))[0];
        const defaultEndpoint = (recent && idToEndpoint.get(recent.providerInstanceId)) || Object.keys(endpoints)[0];
        const defaultProvider = defaultEndpoint ? resolveProvider(snap.state.providers, defaultEndpoint) : undefined;
        const defaultModel =
          defaultProvider && snap.models[defaultProvider.id]?.models.length
            ? buildModelMapping(snap.models[defaultProvider.id]).toDisplay(recent?.model)
            : undefined;
        return json({
          appTitle: "xim3k_hub",
          buildInfo: __HUB_BUILD__,
          serverDomain: "",
          discordLoginEnabled: false,
          facebookLoginEnabled: false,
          githubLoginEnabled: false,
          googleLoginEnabled: false,
          openidLoginEnabled: false,
          appleLoginEnabled: false,
          samlLoginEnabled: false,
          passkeyLoginEnabled: false,
          openidLabel: "",
          openidImageUrl: "",
          openidAutoRedirect: false,
          samlLabel: "",
          samlImageUrl: "",
          emailLoginEnabled: false,
          registrationEnabled: false,
          socialLoginEnabled: false,
          passwordResetEnabled: false,
          emailEnabled: false,
          allowNameChange: false,
          allowEmailChange: false,
          showBirthdayIcon: false,
          helpAndFaqURL: "",
          sharedLinksEnabled: false,
          publicSharedLinksEnabled: false,
          balance: { enabled: false },
          transactions: { enabled: false },
          interface: {
            landingFooter: false,
            modelSelect: true,
            endpointsMenu: true,
            parameters: true,
            sidePanel: true,
            presets: false,
            prompts: false,
            multiConvo: false,
            temporaryChat: false,
            bookmarks: false,
            ...(defaultEndpoint && { defaultEndpoint, ...(defaultModel && { defaultModel }) }),
          },
          conversationTitleOwnershipVersion: 1,
        });
      }
      if (path === "/api/banner") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        return json(null);
      }
      if (path === "/api/search/enable") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        return json(false);
      }
      if (path === "/api/presets" || path === "/api/tags") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        return json([]);
      }
      if (path === "/api/files/config") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        return json({
          endpoints: {
            default: {
              fileLimit: ATTACH_LIMITS.files,
              fileSizeLimit: ATTACH_LIMITS.fileBytes,
              totalSizeLimit: ATTACH_LIMITS.totalBytes,
            },
          },
          serverFileSizeLimit: ATTACH_LIMITS.fileBytes,
          avatarSizeLimit: 0,
        });
      }

      // ---- Endpoints, models, agents ----
      if (path === "/api/endpoints") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        // The model catalog refresh also refreshes this endpoint's effort metadata.
        await prepareCatalog(actions);
        return json(buildEndpointsPayload());
      }
      if (path === "/api/models") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const snap = store.getSnapshot();
        const { idToEndpoint, endpointToProvider } = buildProviderEndpointMap(snap.state.providers);
        const requestedEndpoint = url.searchParams.get("endpoint");
        const targets = (requestedEndpoint
          ? ([endpointToProvider.get(requestedEndpoint)].filter(Boolean) as AgentProvider[])
          : snap.state.providers).filter(p => p.enabled !== false);

        if (requestedEndpoint) await Promise.allSettled(targets.map(p => store.loadModels(p.id)));
        else await prepareCatalog(actions);
        const after = store.getSnapshot();
        const out: Record<string, string[]> = {};
        for (const p of targets) {
          const ep = idToEndpoint.get(p.id);
          if (ep && available(p) && after.models[p.id]?.models.length) out[ep] = buildModelMapping(after.models[p.id]).displayModels;
        }
        return json(out);
      }
      if (path === "/api/endpoints/reasoning-capabilities") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const ep = url.searchParams.get("endpoint");
        const provider = resolveProvider(store.getSnapshot().state.providers, ep);
        if (!provider) return apiError("Unknown endpoint.", 404);
        await store.loadModels(provider.id);
        if (!available(provider)) return apiError("Provider unavailable.", 404);
        const { effortsByDisplay } = buildModelMapping(store.getSnapshot().models[provider.id]);
        return json({
          endpoint: ep,
          expiresInMs: 60_000,
          models: Object.fromEntries(
            Object.entries(effortsByDisplay).map(([modelName, supported_efforts]) => [
              modelName,
              { supported_efforts },
            ]),
          ),
        });
      }
      if (path === "/api/agents") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        return json({ object: "list", data: [], first_id: "", last_id: "", has_more: false });
      }

      // ---- Projects ----
      if (path === "/api/projects") {
        if (method === "GET") {
          const snap = store.getSnapshot();
          syncProjectsMap(snap.state.projects);
          let list = sortProjects(snap.state.projects.filter((p) => p.id !== STANDALONE_PROJECT_ID)).map(toChatProject);
          const search = url.searchParams.get("search")?.trim().toLowerCase();
          if (search) list = list.filter((p) => p.name.toLowerCase().includes(search));
          const sortBy = url.searchParams.get("sortBy");
          const dir = url.searchParams.get("sortDirection") === "asc" ? 1 : -1;
          if (sortBy === "createdAt" || sortBy === "lastConversationAt") {
            list.sort((a, b) => {
              const av = Date.parse((sortBy === "createdAt" ? a.createdAt : a.lastConversationAt) ?? "") || 0;
              const bv = Date.parse((sortBy === "createdAt" ? b.createdAt : b.lastConversationAt) ?? "") || 0;
              return (av - bv) * dir;
            });
          } else if (sortBy === "name" && dir === -1) {
            list.reverse();
          }
          const offset = Math.max(0, Number(url.searchParams.get("cursor") ?? 0) || 0);
          const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50));
          const page = list.slice(offset, offset + limit);
          const nextCursor = offset + page.length < list.length ? String(offset + page.length) : null;
          return json({ projects: page, nextCursor });
        }
        if (method === "POST") {
          const body = await readJsonBody(request);
          if (!body) return apiError("Invalid JSON request body.", 400);
          const name = typeof body.name === "string" ? body.name : undefined;
          const folder =
            typeof body.path === "string" && body.path.trim()
              ? body.path.trim()
              : await store.pickFolder();
          if (!folder) return apiError("A workspace folder must be selected to create a project.", 400);
          const createdId = await store.createProject(folder, name);
          if (!createdId) return apiError(store.getSnapshot().error || "Failed to create project.", 400);
          const project = store.getSnapshot().state.projects.find((p) => p.id === createdId);
          return project ? json(toChatProject(project), 201) : apiError("Project not found after creation.", 500);
        }
        return apiError("Method not allowed.", 405);
      }

      const projectConvMatch = /^\/api\/projects\/conversations\/([^/]+)$/.exec(path);
      if (projectConvMatch) {
        return apiError("Moving conversations between workspace folders is not supported.", 501);
      }

      const projectIdMatch = /^\/api\/projects\/([^/]+)$/.exec(path);
      if (projectIdMatch) {
        const projectIdParam = decodeURIComponent(projectIdMatch[1]);
        const project = resolveProject(projectIdParam);
        if (!project) return apiError("Project not found.", 404);
        if (method === "GET") return json(toChatProject(project));
        if (method === "PATCH") {
          const body = await readJsonBody(request);
          if (!body) return apiError("Invalid JSON request body.", 400);
          if (typeof body.name === "string" && body.name.trim()) {
            const ok = await store.renameProject(project.id, body.name.trim());
            if (!ok) return apiError(store.getSnapshot().error || "Failed to rename project.", 400);
            const updated = resolveProject(project.id);
            return updated ? json(toChatProject(updated)) : apiError("Project not found.", 404);
          }
          // shortcut: xim3k_hub projects have no instructions/description fields, upgrade if AgentProject adds metadata
          return apiError("Only project renaming is supported by the local workspace store.", 501);
        }
        if (method === "DELETE") {
          const hexId = ensureProjectHex(project.id);
          const ok = await store.deleteProject(project.id);
          if (!ok) return apiError(store.getSnapshot().error || "Failed to delete project.", 400);
          for (const session of project.sessions) forgetDraft(session.id);
          return json({ message: "Project deleted", deletedProjectId: hexId });
        }
        return apiError("Method not allowed.", 405);
      }

      // ---- Chat streaming, status, active jobs, abort ----
      if (path === "/api/agents/chat/active") {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const activeJobIds = [...latestStreamByConvo.values()]
          .filter((s) => s.active)
          .map((s) => s.conversationId);
        return json({ activeJobIds });
      }
      if (path === "/api/agents/chat/abort") {
        if (method !== "POST") return apiError("Method not allowed.", 405);
        const body = await readJsonBody(request);
        if (!body) return apiError("Invalid JSON request body.", 400);
        const streamId = typeof body.streamId === "string" ? body.streamId : undefined;
        const convoId =
          (typeof body.conversationId === "string" && body.conversationId) ||
          (typeof body.chatId === "string" && body.chatId) ||
          undefined;
        const stream =
          (streamId && streamsById.get(streamId)) ||
          (convoId && latestStreamByConvo.get(convoId)) ||
          undefined;

        const targetSessionId = stream?.sessionId ?? convoId;
        if (!targetSessionId) return apiError("Missing conversationId or streamId.", 400);
        if (stream && typeof body.generationCreatedAt === "number" &&
            body.generationCreatedAt !== stream.generationCreatedAt) {
          return apiError("The requested response has already been replaced.", 409);
        }
        if (stream && !stream.active) {
          return json({
            success: true,
            generationProtocolVersion: PROTOCOL_VERSION,
            streamId: stream.streamId,
            settled: true,
            terminalStatus: stream.terminalStatus ?? "complete",
          });
        }
        if (stream) stream.aborted = true;
        await store.interrupt(targetSessionId);
        if (stream && stream.active) syncStreamProgress(stream);
        return json({
          success: true,
          generationProtocolVersion: PROTOCOL_VERSION,
          aborted: stream?.streamId ?? targetSessionId,
          streamId: stream?.streamId,
        });
      }
      const streamStatusMatch = /^\/api\/agents\/chat\/status\/([^/]+)$/.exec(path);
      if (streamStatusMatch) {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const convoId = decodeURIComponent(streamStatusMatch[1]);
        const stream = latestStreamByConvo.get(convoId);
        if (!stream) return json({ active: false, generationProtocolVersion: PROTOCOL_VERSION });
        return json({
          generationProtocolVersion: PROTOCOL_VERSION,
          active: stream.active,
          streamId: stream.streamId,
          status: stream.active ? "running" : (stream.terminalStatus ?? "complete"),
          createdAt: stream.generationCreatedAt,
          elapsedMs: Math.max(0, Date.now() - stream.generationCreatedAt),
        });
      }
      const streamSseMatch = /^\/api\/agents\/chat\/stream\/([^/]+)$/.exec(path);
      if (streamSseMatch) {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        return handleStreamSse(
          decodeURIComponent(streamSseMatch[1]),
          request,
          url.searchParams.get("resume") === "true",
        );
      }
      const chatEndpointMatch = /^\/api\/agents\/chat\/([^/]+)$/.exec(path);
      if (chatEndpointMatch) {
        if (method !== "POST") return apiError("Method not allowed.", 405);
        return handleChatStart(decodeURIComponent(chatEndpointMatch[1]), request, actions);
      }

      // ---- Nested subagents (must precede /api/convos/:id) ----
      const subagentContentMatch = /^\/api\/convos\/([^/]+)\/subagents\/([^/]+)\/tasks\/[^/]+\/content$/.exec(path);
      if (subagentContentMatch) {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const parentId = decodeURIComponent(subagentContentMatch[1]);
        const threadId = decodeURIComponent(subagentContentMatch[2]);
        const view = await buildSubagentThreadView(parentId, threadId);
        if (!view) return apiError("Subagent thread not found.", 404);
        const childMsgs = store.getSnapshot().transcripts[threadId]?.messages ?? [];
        const tMessages = convertTranscriptMessages(threadId, childMsgs);
        const lastAssistant = [...tMessages].reverse().find((m) => m.isCreatedByUser === false);
        return json({
          taskId: threadId,
          throughSequence: childMsgs.length,
          revision: childMsgs.length,
          targetThroughSequence: childMsgs.length,
          parentConversationId: parentId,
          threadId,
          messageId: String(lastAssistant?.messageId ?? `${threadId}:assistant:0`),
          parentMessageId: view.parentMessageId,
          sender: view.title,
          status: view.status,
          recovery: view.status === "running" ? "partial" : "complete",
          mode: "snapshot",
          content: Array.isArray(lastAssistant?.content) ? lastAssistant.content : [],
          runSteps: [],
        });
      }
      const subagentMessagesMatch = /^\/api\/convos\/([^/]+)\/subagents\/([^/]+)\/messages$/.exec(path);
      if (subagentMessagesMatch) {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const parentId = decodeURIComponent(subagentMessagesMatch[1]);
        const threadId = decodeURIComponent(subagentMessagesMatch[2]);
        const view = await buildSubagentThreadView(parentId, threadId);
        if (!view) return apiError("Subagent thread not found.", 404);
        const childMsgs = store.getSnapshot().transcripts[threadId]?.messages ?? [];
        return json({ messages: convertTranscriptMessages(threadId, childMsgs), earlier: null });
      }
      const subagentThreadMatch = /^\/api\/convos\/([^/]+)\/subagents\/([^/]+)$/.exec(path);
      if (subagentThreadMatch) {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const view = await buildSubagentThreadView(
          decodeURIComponent(subagentThreadMatch[1]),
          decodeURIComponent(subagentThreadMatch[2]),
        );
        return view ? json(view) : apiError("Subagent thread not found.", 404);
      }
      const parentSubagentsMatch = /^\/api\/convos\/([^/]+)\/subagents$/.exec(path);
      if (parentSubagentsMatch) {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const index = await buildParentSubagentIndex(decodeURIComponent(parentSubagentsMatch[1]));
        return index ? json(index) : apiError("Parent conversation not found.", 404);
      }

      // ---- Conversations ----
      if (path === "/api/convos") {
        if (method === "GET") {
          if (url.searchParams.get("isArchived") === "true" || url.searchParams.get("pinned") === "true") {
            return json({ conversations: [], nextCursor: null });
          }
          const snap = store.getSnapshot();
          syncProjectsMap(snap.state.projects);
          const projectFilter = url.searchParams.get("projectId");
          const resolvedProjectFilter = projectFilter ? resolveProject(projectFilter) : undefined;
          if (projectFilter && !resolvedProjectFilter) {
            return json({ conversations: [], nextCursor: null });
          }
          const search = url.searchParams.get("search")?.trim().toLowerCase();
          const endpointsFilter = new Set(url.searchParams.getAll("endpoints"));
          const createdAfter = Date.parse(url.searchParams.get("createdAfter") ?? "");
          const updatedAfter = Date.parse(url.searchParams.get("updatedAfter") ?? "");

          const display = conversationDisplay(snap.state.providers, snap.models);
          const rows: { session: AgentSession; project: AgentProject }[] = [];
          for (const project of snap.state.projects) {
            if (resolvedProjectFilter && project.id !== resolvedProjectFilter.id) continue;
            for (const session of project.sessions) {
              if (session.parentSessionId) continue;
              if (endpointsFilter.size && !endpointsFilter.has(display.endpoint(session.providerInstanceId))) continue;
              if (search && !session.title.toLowerCase().includes(search)) continue;
              if (Number.isFinite(createdAfter) && stampMs(session.createdAt) < createdAfter) continue;
              if (Number.isFinite(updatedAfter) && stampMs(session.updatedAt) < updatedAfter) continue;
              rows.push({ session, project });
            }
          }

          const sortedSessions = sortSessions(rows.map((r) => r.session));
          const projectBySession = new Map(rows.map((r) => [r.session.id, r.project]));
          const offset = Math.max(0, Number(url.searchParams.get("cursor") ?? 0) || 0);
          const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50));
          const page = sortedSessions.slice(offset, offset + limit)
            .map((session) => display.project(session, projectBySession.get(session.id)!));
          const nextCursor = offset + page.length < sortedSessions.length ? String(offset + page.length) : null;
          return json({ conversations: page, nextCursor });
        }
        if (method === "DELETE") {
          const body = await readJsonBody(request);
          const arg =
            body?.arg && typeof body.arg === "object"
              ? (body.arg as Record<string, unknown>)
              : body;
          const convoId = typeof arg?.conversationId === "string" ? arg.conversationId : "";
          if (!convoId) return apiError("conversationId is required.", 400);
          const state = store.getSnapshot().state;
          if (!findSession(state, convoId)) {
            return apiError("Conversation not found.", 404);
          }
          const children = descendantIds(state.projects.flatMap((project) => project.sessions), convoId);
          const ok = await store.deleteSession(convoId);
          if (!ok) return apiError(store.getSnapshot().error || "Failed to delete conversation.", 400);
          for (const id of [convoId, ...children]) {
            forgetDraft(id);
            bridge.forgetGeneration(id);
            historyRefreshes.delete(id);
          }
          return json({ acknowledged: true, deletedCount: 1 });
        }
        return apiError("Method not allowed.", 405);
      }

      if (path === "/api/convos/update") {
        if (method !== "POST") return apiError("Method not allowed.", 405);
        const body = await readJsonBody(request);
        const arg =
          body?.arg && typeof body.arg === "object" ? (body.arg as Record<string, unknown>) : body;
        const convoId = typeof arg?.conversationId === "string" ? arg.conversationId : "";
        const title = typeof arg?.title === "string" ? arg.title.trim() : "";
        if (!convoId || !title) return apiError("conversationId and title are required.", 400);
        if (!findSession(store.getSnapshot().state, convoId)) {
          return apiError("Conversation not found.", 404);
        }
        const ok = await store.renameSession(convoId, title);
        if (!ok) return apiError(store.getSnapshot().error || "Failed to rename conversation.", 400);
        const snap = store.getSnapshot();
        const session = findSession(snap.state, convoId);
        const project = projectOf(snap.state, convoId);
        return session && project
          ? json(toConversation(session, project, snap.state.providers, snap.models))
          : apiError("Conversation not found.", 404);
      }

      const genTitleMatch = /^\/api\/convos\/gen_title\/([^/]+)$/.exec(path);
      if (genTitleMatch) {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const convoId = decodeURIComponent(genTitleMatch[1]);
        const session = findSession(store.getSnapshot().state, convoId);
        if (!session) return apiError("Conversation not found.", 404);
        return json({ title: session.title || "New Chat" });
      }

      const convoByIdMatch = /^\/api\/convos\/([^/]+)$/.exec(path);
      if (convoByIdMatch) {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const convoId = decodeURIComponent(convoByIdMatch[1]);
        const snap = store.getSnapshot();
        const session = findSession(snap.state, convoId);
        const project = projectOf(snap.state, convoId);
        if (!session || !project) {
          return url.searchParams.get("missing") === "empty"
            ? new Response(null, { status: 204 })
            : apiError("Conversation not found.", 404);
        }
        refreshHistoryModels(session, actions?.modelsReady);
        return json(toConversation(session, project, snap.state.providers, snap.models));
      }

      // ---- Messages ----
      const messagesConvoMatch = /^\/api\/messages\/([^/]+)$/.exec(path);
      if (messagesConvoMatch) {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const convoId = decodeURIComponent(messagesConvoMatch[1]);
        if (convoId === "new" || convoId === "pending") return json([]);
        const initialSession = findSession(store.getSnapshot().state, convoId);
        if (!initialSession) {
          return apiError("Conversation not found.", 404);
        }
        if (!store.getSnapshot().transcripts[convoId]) {
          const start = performance.now();
          await store.open(convoId);
          performance.measure("xim3k:agents:history", { start });
        }
        refreshHistoryModels(initialSession, actions?.modelsReady);
        const rawMessages = store.getSnapshot().transcripts[convoId]?.messages ?? [];
        return json(convertTranscriptMessages(convoId, rawMessages));
      }

      // ---- Files (upload, download staged, delete) ----
      if (path === "/api/files" || path === "/api/files/images") {
        if (method === "GET") return json([...stagedFiles.values()].filter(f => !committing.has(f.fileId) && (!actions || f.owner === actions.sessionId)).map(fileInfo));
        if (method === "POST") return handleUpload(request, actions?.sessionId);
        if (method === "DELETE" && path === "/api/files") {
          const body = await readJsonBody(request);
          const list = Array.isArray(body?.files) ? body.files : [];
          const deletedFileIds: string[] = [];
          for (const item of list) {
            const id =
              item && typeof item === "object"
                ? ((item as { file_id?: unknown }).file_id as string | undefined)
                : undefined;
            if (id && !committing.has(id) && (!actions || stagedFiles.get(id)?.owner === actions.sessionId) && forgetUpload(id)) deletedFileIds.push(id);
          }
          return json({ message: "Files deleted", deletedFileIds });
        }
        return apiError("Method not allowed.", 405);
      }

      const fileDownloadMatch = /^\/api\/files\/download\/([^/]+)\/([^/]+)$/.exec(path);
      if (fileDownloadMatch) {
        if (method !== "GET") return apiError("Method not allowed.", 405);
        const fileId = decodeURIComponent(fileDownloadMatch[2]);
        if (fileDownloadMatch[1] !== LOCAL_USER_ID) return apiError("File not found.", 404);
        const staged = stagedFiles.get(fileId);
        const binding = actions?.sessionId === "" && promotion?.ids.has(fileId) ? promotion : undefined;
        const sid = binding?.session ?? actions?.sessionId;
        const mid = url.searchParams.get("message");
        if (committing.has(fileId) && (!sid || !findSession(store.getSnapshot().state, sid) ||
            (mid !== null && mid !== committing.get(fileId)))) return apiError("File not found.", 404);
        if ((url.searchParams.has("session") && url.searchParams.get("session") !== sid) ||
            (binding && mid !== null && mid !== binding.message) ||
            (staged && actions && staged.owner !== sid && !(binding && !staged.owner))) {
          return apiError("File not found.", 404);
        }
        const message = sid && (!staged || mid !== null)
          ? await store.attachmentMessage(sid, fileId, mid ?? binding?.message ?? null).catch(() => undefined)
          : undefined;
        if (mid !== null && (!mid || !message)) return apiError("File not found.", 404);
        const ref = message?.attachments?.find(a => a.id === fileId);
        const data = staged?.dataBase64 ?? (sid && message && ref
          ? await store.attachment(sid, message.id, fileId).catch(() => undefined) : undefined);
        if (data == null) return apiError("File not found.", 404);
        const mime = staged?.mime ?? ref?.mime ?? "";
        const rawBytes = base64ToBytes(data);
        const copy = new Uint8Array(rawBytes.byteLength);
        copy.set(rawBytes);
        return new Response(copy.buffer, {
          status: 200,
          headers: { "X-Content-Type-Options": "nosniff", "Content-Type": /^(image\/(png|jpeg|gif|webp)|text\/plain)$/.test(mime) ? mime : "application/octet-stream" },
        });
      }

      return apiError("Endpoint not available in the local desktop bridge.", 404, { path });
    },

    dispose() {
      disposed = true;
      for (const stream of streamsById.values()) {
        if (stream.active) {
          stream.aborted = true;
          closeStream(stream);
        }
      }
      streamsById.clear();
      latestStreamByConvo.clear();
      stagedFiles.clear();
      committing.clear();
      promotion = undefined;
      projectToHex.clear();
      hexToProject.clear();
    },
  };
  const xim3k = createXim3kApi(store, bridge.forgetGeneration);
  return bridge;
}
