import { listen } from "@tauri-apps/api/event";
import { errorText } from "./model";
import { ProjectActivityStore } from "./projectActivity";
import { EMPTY_MODELS, EMPTY_STATE, addUserMessage, applyAgentEvent, attachmentKind, descendantIds, emptyTranscript, findSession, newIds, projectOf, sessionSettings, setProviderSubAgent,
  setSessionSettings, setSessionStatus, toAgentState, toGitDiff, toGitStatus, toModelsState, toProviderKinds } from "./agentModel";
import type { AgentEnvelope, AgentMessage, AgentMode, AgentProvider, AgentSession, AgentState, AttachmentPayload, Effort, GitDiff, GitState,
  ModelsState, ProviderKind, ProviderKindInfo, ProviderSignIn, ProviderStatus, ProviderUpdate, ProviderUsage, Transcript, TurnConfiguration } from "./agentModel";

import type { ProjectSettings, VaultScan } from "./agentModel";

type Transport = {
  call: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  listen: (handler: (envelope: AgentEnvelope) => void) => Promise<() => void>;
  /** Limit windows and token totals; all provider instances when `providerId` is null. */
  usage: (providerId: string | null, force?: boolean) => Promise<ProviderUsage[]>;
  listenUsage: (handler: (usage: ProviderUsage) => void) => Promise<() => void>;
};
export type AgentSnapshot = {
  state: AgentState;
  providerKinds: readonly ProviderKindInfo[];
  loading: boolean;
  error: string;
  transcripts: Readonly<Record<string, Transcript>>;
  updates?: Readonly<Record<string, {status?: ProviderUpdate; running: boolean; failure?: string; completed?: boolean}>>;
  providerStatus: Readonly<Record<string, ProviderStatus>>;
  /** By provider instance id. */
  models: Readonly<Record<string, ModelsState>>;
  /** By project id; an entry exists once a project's git status was requested. */
  git: Readonly<Record<string, GitState>>;
  /** By provider instance id; filled by `refreshUsage` and the `agent-usage` event. */
  usage: Readonly<Record<string, ProviderUsage>>;
};
export interface SendOptions { localReferences?: AgentMessage["localReferences"]; localPaths?: string[]; topic?: string; providerId?: string; model?: string | null; effort?: Effort | null; mode?: AgentMode; attachments?: AttachmentPayload[]; messageId?: string; turnSettings?: TurnConfiguration; retryMessageId?: string }

/** App-owned so sessions keep updating their status dots while another page is open.
 * Checkpoint commands propagate errors to their dialog.
 */
export class AgentStore {
  readonly projectActivity = new ProjectActivityStore();
  private snapshot: AgentSnapshot = { state: EMPTY_STATE, providerKinds: [], loading: true, error: "", transcripts: {}, providerStatus: {}, models: {}, git: {}, usage: {} };
  private listeners = new Set<() => void>();
  private gitRequest = new Map<string, number>();
  private modelLoads = new Map<string, Promise<void>>();
  private modelFailures = new Map<string, number>();
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  constructor(private transport: Transport) {}

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(patch: Partial<AgentSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }
  private fail(failure: unknown) { this.publish({ error: errorText(failure), loading: false }); }

  /** Loads the tree and starts listening. Returns the disposer. */
  start = () => {
    const subscription = this.transport.listen(this.handleEvent).catch((failure) => { this.fail(failure); return () => {}; });
    const usageSubscription = this.transport.listenUsage((usage) => this.putUsage([usage])).catch((failure) => { this.fail(failure); return () => {}; });
    // Backend sub-agents create and finish sessions on their own; the Tauri event only says "re-read the tree".
    const changes = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window ? listen("agent-state", this.refreshSoon).catch(() => () => {}) : undefined;
    void this.load();
    return () => { clearTimeout(this.refreshTimer); void subscription.then((unlisten) => unlisten()); void usageSubscription.then((unlisten) => unlisten()); void changes?.then((unlisten) => unlisten()); };
  };
  /** Debounced: a burst of child sessions starting or finishing costs one read. */
  refreshSoon = () => {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.load(), 250);
  };
  load = async () => {
    try {
      const [state, rawKinds, cached] = await Promise.all([
        this.transport.call<AgentState>("agent_state"),
        this.transport.call<unknown>("agent_provider_kinds").catch(() => null),
        this.snapshot.loading ? this.transport.call<ProviderUsage[]>("agent_usage", { cachedOnly: true }).catch(() => []) : [],
      ]);
      if (cached?.length) this.putUsage(cached);
      this.projectActivity.syncSessions(state.projects.flatMap((project) => project.sessions.map((session) => session.id)));
      this.publish({
        state: toAgentState(state),
        ...(rawKinds != null && { providerKinds: toProviderKinds(rawKinds) }),
        loading: false,
        error: "",
      });
    } catch (failure) { this.fail(failure); }
  };
  handleEvent = (envelope: AgentEnvelope, previousState = this.snapshot.state) => {
    this.projectActivity.receive(envelope);
    const { sessionId, event } = envelope;
    if (event.kind === "context") {
      const session = findSession(previousState, sessionId);
      const value = event.reading;
      if (session && value.version === 1 && session.providerInstanceId === value.account &&
          (session.model ?? null) === value.model && (session.providerSessionId ?? null) === value.thread &&
          (!session.context || session.context.at <= value.at)) {
        this.publish({ state: setSessionSettings(previousState, sessionId, { context: value }) });
      }
      return;
    }
    const status = event.kind === "status" ? event.status : event.kind === "done" ? "idle" : event.kind === "error" ? "error" : null;
    let state = status ? setSessionStatus(previousState, sessionId, status) : previousState;
    if (event.kind === "session") {
      const current = findSession(state, sessionId);
      const changed = current?.providerSessionId !== event.providerSessionId;
      const effectiveModel = event.model ?? (changed ? null : current?.effectiveModel);
      state = setSessionSettings(state, sessionId, {
        providerSessionId: event.providerSessionId, effectiveModel,
        ...((changed || (current?.effectiveModel && current.effectiveModel !== effectiveModel)) && { context: null }),
      });
    }
    // A session that was never opened has no transcript; get_session supplies it later.
    const open = this.snapshot.transcripts[sessionId];
    const updated = open && applyAgentEvent(open, event);
    if (state !== this.snapshot.state || updated !== open) {
      this.publish({ state, ...(updated !== open && updated && { transcripts: { ...this.snapshot.transcripts, [sessionId]: updated } }) });
    }
    // A finished turn probably changed files; only projects whose git state was already requested are refreshed.
    const projectId = event.kind === "done" ? projectOf(state, sessionId)?.id : undefined;
    if (projectId && this.snapshot.git[projectId]) void this.loadGit(projectId);
  };
  dismissError = () => this.publish({ error: "" });

  /** Runs a mutating command and re-reads the tree. */
  private async run(command: string, args?: Record<string, unknown>) {
    try { await this.transport.call(command, args); }
    catch (failure) { this.fail(failure); return false; }
    await this.load();
    return true;
  }
  pickFolder = async () => {
    try { return await this.transport.call<string | null>("agent_pick_folder"); }
    catch (failure) { this.fail(failure); return null; }
  };
  createProject = async (path: string, name?: string) => {
    const before = this.snapshot.state.projects.map((p) => p.id);
    if (!await this.run("agent_create_project", { path, name })) return null;
    return newIds(before, this.snapshot.state.projects.map((p) => p.id))[0] ?? null;
  };
  renameProject = (id: string, name: string) => this.run("agent_rename_project", { id, name });
  deleteProject = async (id: string) => {
    const doomed = this.snapshot.state.projects.find((p) => p.id === id)?.sessions.map((s) => s.id) ?? [];
    const ok = await this.run("agent_delete_project", { id });
    if (ok) this.dropTranscripts(doomed);
    return ok;
  };
  createSession = async (projectId: string, providerInstanceId: string, title?: string, policy?: string) => {
    const all = (s: AgentState) => s.projects.flatMap((p) => p.sessions.map((x) => x.id));
    const before = all(this.snapshot.state);
    try {
      const session = await this.transport.call<AgentSession | undefined>("agent_create_session", {
        projectId, providerInstanceId, title, ...(policy && {policy}),
      });
      await this.load();
      return session?.id ?? newIds(before, all(this.snapshot.state))[0] ?? null;
    } catch (failure) { this.fail(failure); return null; }
  };
  renameSession = (id: string, title: string) => this.run("agent_rename_session", { id, title });
  deleteSession = async (id: string) => {
    // The backend deletes the session's sub-agent sessions with it.
    const doomed = [id, ...descendantIds(this.snapshot.state.projects.flatMap((p) => p.sessions), id)];
    const ok = await this.run("agent_delete_session", { id });
    if (ok) this.dropTranscripts(doomed);
    return ok;
  };
  private dropTranscripts(ids: string[]) {
    const transcripts = { ...this.snapshot.transcripts };
    for (const id of ids) delete transcripts[id];
    this.publish({ transcripts });
  }

  open = async (sessionId: string) => {
    const before = this.snapshot.transcripts[sessionId];
    try {
      const { session, messages } = await this.transport.call<{ session: AgentSession; messages: AgentMessage[] }>("agent_get_session", { id: sessionId });
      if (before !== this.snapshot.transcripts[sessionId]) return;
      this.publish({ state: setSessionSettings(setSessionStatus(this.snapshot.state, sessionId, session.status), sessionId, {
          ...sessionSettings(session), providerInstanceId: session.providerInstanceId, providerSessionId: session.providerSessionId,
          effectiveModel: session.effectiveModel, context: session.context,
        }),
        transcripts: { ...this.snapshot.transcripts, [sessionId]: { messages, status: session.status, lastRun: null } } });
    } catch (failure) { this.fail(failure); }
  };
  // Read through without replacing a transcript that may be streaming.
  attachmentMessage = async (sessionId: string, id: string, messageId: string | null) => {
    const matches = (m: AgentMessage) => m.role === "user" && (!messageId || m.id === messageId) &&
      m.attachments?.some(a => a.id === id);
    const cached = this.snapshot.transcripts[sessionId]?.messages.find(matches);
    if (cached) return cached;
    if (!findSession(this.snapshot.state, sessionId)) return;
    const { messages } = await this.transport.call<{ messages: AgentMessage[] }>("agent_get_session", { id: sessionId });
    return messages.find(matches);
  };
  attachment = (sessionId: string, messageId: string, id: string) =>
    this.transport.call<string>("agent_attachment", { sessionId, messageId, id });
  send = async (sessionId: string, prompt: string, { topic, providerId, model, effort, mode, attachments, localPaths, localReferences, messageId, turnSettings, retryMessageId }: SendOptions = {}) => {
    const names = attachments?.map((a) => ({ id: a.id, mime: a.mime, provenance: a.provenance, bytes: Math.floor(a.dataBase64.replace(/=+$/, "").length * 3 / 4), name: a.name, kind: attachmentKind(a.mime) }));
    const transcript = this.snapshot.transcripts[sessionId] ?? emptyTranscript();
    // Keep the configured model separate from provider-reported aliases.
    const previous = findSession(this.snapshot.state, sessionId);
    const switching = !!providerId && providerId !== previous?.providerInstanceId;
    const settings = setSessionSettings(this.snapshot.state, sessionId, {
      ...(switching && { providerInstanceId: providerId, providerSessionId: null, model: null, effort: null }),
      ...(model !== undefined && { model }),
      ...(effort !== undefined && { effort }),
      ...(mode && { mode }),
    });
    const next = retryMessageId
      ? { ...transcript, status: "running" as const, retry: undefined, messages: transcript.messages.slice(0, -1) }
      : addUserMessage(transcript, prompt, Date.now(), names, messageId ? {id:messageId,turnSettings,...(localPaths?.length && {localPaths,localReferences})} : undefined);
    this.publish({
      state: setSessionStatus(settings, sessionId, "running"),
      transcripts: { ...this.snapshot.transcripts, [sessionId]: next },
    });
    try {
      await this.transport.call("agent_send", {
        sessionId, prompt, topic, model: model === null ? "" : model, effort: effort ?? undefined,
        ...(effort === null && { clearEffort: true }),
        mode, attachments, ...(localPaths?.length && {localPaths}), messageId, retryMessageId, ...(providerId && { providerId }),
      });
      return true;
    }
    catch (failure) {
      const state = switching && previous ? setSessionSettings(this.snapshot.state, sessionId,
        { ...sessionSettings(previous), providerInstanceId: previous.providerInstanceId }) : this.snapshot.state;
      this.handleEvent({ sessionId, event: { kind: "error", message: errorText(failure) } }, state);
      return false;
    }
  };
  projectSettings = (projectId: string) => this.transport.call<ProjectSettings>("agent_project_settings", { projectId });
  setProjectSettings = (projectId: string, settings: ProjectSettings) =>
    this.transport.call<ProjectSettings>("agent_set_project_settings", { projectId, settings });
  pickVaultFolder = () => this.transport.call<string | null>("agent_pick_folder");
  registerSkillVault = (projectId: string, vaultPath: string) =>
    this.transport.call<void>("agent_register_skill_vault", { projectId, vaultPath });
  suggestSkills = (projectId: string, vaultPath: string) =>
    this.transport.call<{ jobId: string }>("agent_suggest_skills", { projectId, vaultPath });
  skillSuggestStatus = (projectId: string, jobId: string) =>
    this.transport.call<import("./agentModel").SkillSuggestProgress>("agent_skill_suggest_status", { projectId, jobId });
  cancelSkillSuggest = (jobId: string) =>
    this.transport.call<void>("agent_cancel_skill_suggest", { jobId });
  scanVault = (path: string) => this.transport.call<VaultScan>("agent_scan_vault", { path });
  defaultOrchestratorRules = () => this.transport.call<string>("agent_default_orchestrator_rules");

  checkpoints = (sessionId: string) => this.transport.call<{ messageId: string; prompt: string; hasDiff: boolean }[]>("plugin:agent-checkpoints|list", { sessionId });
  checkpointDiff = (sessionId: string, messageId: string) => this.transport.call<{ files: string; patch: string }>("plugin:agent-checkpoints|diff", { sessionId, messageId });
  revertCheckpoint = async (sessionId: string, messageId: string) => {
    await this.transport.call("plugin:agent-checkpoints|revert", { sessionId, messageId });
    await Promise.all([this.open(sessionId), this.load()]);
  };
  compact = (sessionId: string) => this.transport.call<void>("agent_compact", {sessionId});
  control = async (sessionId:string,cmd:Record<string,unknown>)=>{
    await this.transport.call("agent_control",{sessionId,cmd});
    if(cmd.action==="steer")await this.open(sessionId);
  };
  budget = async (account:string,sessionId:string|null,budget:import("./agentBudget").Budget,task?:string,stop=false)=>
    this.transport.call<void>("agent_budget",{account,sessionId,budget,task,stop});
  interrupt = async (sessionId: string) => {
    try { await this.transport.call("agent_interrupt", { sessionId }); }
    catch (failure) { this.fail(failure); }
  };

  signIn = (kind: string) => this.transport.call<ProviderSignIn>("agent_sign_in", { kind });
  signInStatus = () => this.transport.call<ProviderSignIn | null>("agent_sign_in_status");
  closeSignIn = (attemptId: string) => this.transport.call<void>("agent_sign_in_close", { attemptId });
  signInLink = (attemptId: string) => this.transport.call<string>("agent_sign_in_link", { attemptId });
  openSignIn = (attemptId: string) => this.transport.call<void>("agent_open_sign_in", { attemptId });
  submitSignIn = (attemptId: string, code: string) => this.transport.call<void>("agent_submit_sign_in", { attemptId, code });
  accountEmail = (id: string) => this.transport.call<string | null>("agent_account_email", { id });
  private checks = new Map<string, Promise<ProviderUpdate>>();
  private jobs = new Map<string, Promise<ProviderUpdate>>();
  checkProviderUpdate = (kind: string) => {
    const active = this.jobs.get(kind) ?? this.checks.get(kind);
    if (active) return active;
    const pending = this.transport.call<ProviderUpdate>("agent_provider_update_status", { kind }).then(status => {
      if (!this.jobs.has(kind) && !status.error) {
        this.publish({ updates: {...this.snapshot.updates, [kind]: {status, running:false}} });
      }
      return status;
    }).finally(() => this.checks.delete(kind));
    this.checks.set(kind, pending);
    return pending;
  };
  accessOptions = (providerId:string, projectId:string, save?:string) => this.transport.call("agent_access_options", {
    providerId,projectId:projectId || "00000000-0000-4000-8000-000000000001",save,
  });
  cliJob = (kind: string) => this.transport.call("agent_cli_job", {kind});
  cancelCliJob = (kind: string, operationId: string) => this.transport.call("agent_cancel_cli_job", {kind, operationId});
  updateProvider = (kind: string, install = false) => {
    const active = this.jobs.get(kind);
    if (active) return active;
    const status = this.snapshot.updates?.[kind]?.status;
    const pending = this.transport.call<ProviderUpdate>(install ? "agent_install_provider" : "agent_update_provider", { kind }).then(async result => {
      if (install && result.installed) await this.load();
      const failure = result.error || ((!install && result.outdated) || !result.installed ? "Update could not be verified." : undefined);
      this.publish({updates:{...this.snapshot.updates,[kind]:{status:result,running:false,failure,completed:!failure}}});
      if (!failure) for (const p of this.snapshot.state.providers.filter(p=>p.kind===kind)) {
        void this.refreshProviderStatus(p);
        if (this.snapshot.models[p.id]) void this.loadModels(p.id,true);
      }
      return failure ? {...result,error:failure} : result;
    }, error => {
      this.publish({updates:{...this.snapshot.updates,[kind]:{status,running:false,failure:errorText(error)}}});
      throw error;
    }).finally(()=>this.jobs.delete(kind));
    this.jobs.set(kind,pending);
    this.publish({updates:{...this.snapshot.updates,[kind]:{status,running:true}}});
    return pending;
  };
  openProviderInstructions = (kind: string) => this.transport.call<void>("agent_open_provider_instructions", { kind });
  renameProvider = (id: string, label: string) => this.run("agent_rename_provider", { id, label });
  apiSettings = (id: string) => this.transport.call("agent_api_settings", { id });
  updateApi = async (id: string, changes: object) => {
    if (!await this.run("agent_api_settings", { id, ...changes })) return false;
    await this.modelLoads.get(id);
    await this.loadModels(id, true);
    return true;
  };
  discoverModels = (config: object) => this.transport.call<string[]>("agent_api_models", { config });
  addApi = (config: object, label: string) => this.run("agent_api_add", { config, label });
  addProvider = (kind: ProviderKind, label: string) => this.run("agent_add_provider", { kind, label });
  /** Optimistic: the toggle flips at once and snaps back if the command is rejected. */
  setProviderSubAgent = async (id: string, allow: boolean) => {
    const before = this.snapshot.state.providers.find((p) => p.id === id)?.allowSubAgent;
    if (before === undefined) return false;
    this.publish({ state: setProviderSubAgent(this.snapshot.state, id, allow) });
    try { await this.transport.call("agent_set_provider_sub_agent", { id, allow }); return true; }
    catch (failure) {
      this.publish({ state: setProviderSubAgent(this.snapshot.state, id, before) });
      this.fail(failure);
      return false;
    }
  };
  removeProvider = (id: string) => this.run("agent_remove_provider", { id });
  loginProvider = async (id: string) => {
    try { await this.transport.call("agent_provider_login", { id }); return true; }
    catch (failure) { this.fail(failure); return false; }
  };
  refreshProviderStatus = async (provider: Pick<AgentProvider, "id">) => {
    let status: ProviderStatus;
    try { status = await this.transport.call<ProviderStatus>("agent_provider_status", { id: provider.id }); }
    catch (failure) { status = { installed: false, version: null, error: errorText(failure) }; }
    this.publish({ providerStatus: { ...this.snapshot.providerStatus, [provider.id]: status } });
  };

  /** Failed discovery backs off during background catalog refreshes. */
  loadModels = (providerId: string, force = false, background = false): Promise<void> => {
    const existing = this.modelLoads.get(providerId);
    if (existing) return existing;
    const current = this.snapshot.models[providerId];
    if (current?.authenticationRequired && !force) return Promise.resolve();
    if (current && !force && (!current.error || (background && (this.modelFailures.get(providerId) ?? 0) > Date.now()))) return Promise.resolve();
    const put = (next: ModelsState) => {
      if (!next.loading) {
        if (next.error) this.modelFailures.set(providerId, Date.now() + 30_000);
        else this.modelFailures.delete(providerId);
      }
      this.publish({ models: { ...this.snapshot.models, [providerId]: next } });
    };
    put({ ...(current ?? EMPTY_MODELS), loading: true });
    const run = this.transport.call("agent_models", { providerInstanceId: providerId })
      .then((raw) => put(toModelsState(raw)), (failure) => put({ ...EMPTY_MODELS, error: errorText(failure) }))
      .finally(() => { if (this.modelLoads.get(providerId) === run) this.modelLoads.delete(providerId); });
    this.modelLoads.set(providerId, run);
    return run;
  };
  loadGit = async (projectId: string) => {
    const request = (this.gitRequest.get(projectId) ?? 0) + 1;
    this.gitRequest.set(projectId, request);
    const put = (next: GitState) => { if (this.gitRequest.get(projectId) === request) this.publish({ git: { ...this.snapshot.git, [projectId]: next } }); };
    put({ status: this.snapshot.git[projectId]?.status ?? null, loading: true, error: "" });
    try { put({ status: toGitStatus(await this.transport.call("agent_git_status", { projectId })), loading: false, error: "" }); }
    catch (failure) { put({ status: null, loading: false, error: errorText(failure) }); }
  };
  private putUsage(items: ProviderUsage[]) {
    const usage = { ...this.snapshot.usage };
    // A slow reply must not overwrite a newer event.
    for (const item of items) if (!(Date.parse(usage[item.providerId]?.checkedAt ?? "") > Date.parse(item.checkedAt))) usage[item.providerId] = item;
    this.publish({ usage });
  }
  meter(sessionId: string) {
    return this.transport.call<import("./agentMeterModel").AgentMeter>("agent_meter", { sessionId });
  }
  refreshUsage = async (providerId?: string, propagateError = false, force?: boolean) => {
    try {
      const id = providerId ?? null;
      const result = force ? await this.transport.usage(id, true) : await this.transport.usage(id);
      this.putUsage(result);
    }
    catch (failure) {
      this.fail(failure);
      if (propagateError) throw failure;
    }
  };
  gitDiff = async (projectId: string, path?: string): Promise<GitDiff> => {
    try { return toGitDiff(await this.transport.call("agent_git_diff", { projectId, path })); }
    catch (failure) { return { diff: "", truncated: false, error: errorText(failure) }; }
  };
}
