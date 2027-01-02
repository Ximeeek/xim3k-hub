/**
 * /api/xim3k/ routes for LibreChat Settings.
 * GET providers, project, checkpoints, usage; POST providers/{add,remove,login,sub-agent},
 * project (save), models, vault/{pick,drop,scan}, checkpoints/{diff,revert}, activity, back.
 * Project/session context comes from the iframe route. Mutations also check the loaded IDs.
 */
import { findSession, resolveProviderKinds } from "./agentModel";
import type { ProjectSettings } from "./agentModel";
import type { AgentStore } from "./agentStore";
import { errorText } from "./model";

export type Xim3kActions = {
  localPaths?: string[];
  promoted?:(id:string)=>void;
  referenceAccount?: string;
  draftBudget?:import("./agentBudget").Budget;
  localReferences?: import("./agentModel").LocalReference[];
  pathsAccepted?: (paths: string[]) => void;
  consumeDraftAccess?: (providerId: string) => string | undefined;
  sessionId: string;
  projectId: () => Promise<string>;
  takeVaultDrop?: (projectId: string, token: string) => string[];
  openGraph: (id: string) => void;
  back: () => void;
  retryStatus?: (sessionId: string, message?: string) => void;
  modelsReady?: (history?: { conversationId: string; previousModel: string; model: string }) => void;
};

class ApiError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ApiError("Expected a JSON object.");
  return value as Record<string, unknown>;
};

function string(value: unknown, max = 4096, empty = false) {
  if (typeof value !== "string" || (!empty && !value.trim()) || value.length > max || value.includes("\0")) {
    throw new ApiError("Invalid text field.");
  }
  return value;
}

function settingsFrom(value: unknown, allowedPaths: ReadonlySet<string>): ProjectSettings {
  const { orchestrator, vaults } = object(value);
  const { prompt, providerId, model, effort } = object(orchestrator);
  const nullable = (input: unknown) => input === null ? null : string(input);
  if (!Array.isArray(vaults)) throw new ApiError("Invalid vault list.");
  const seen = new Set<string>();
  return {
    orchestrator: { prompt: string(prompt, 1_000_000, true), providerId: nullable(providerId), model: nullable(model), effort: nullable(effort) },
    vaults: vaults.map((value) => {
      const vault = object(value);
      const path = string(vault.path);
      if (!allowedPaths.has(path) || seen.has(path)) throw new ApiError("Invalid vault folder.");
      seen.add(path);
      if (!Array.isArray(vault.selected)) throw new ApiError("Invalid note selection.");
      const selected = vault.selected.map((value) => {
        const path = string(value);
        if (/[\\:]/.test(path) || path.replace(/\/$/, "").split("/").some((part) => !part || part === "." || part === "..")) {
          throw new ApiError("Invalid note path.");
        }
        return path;
      });
      return { path, label: string(vault.label), selected };
    }),
  };
}

const routes = {
  "providers/sign-in": "GET, POST", "providers/sign-in/close": "POST", "providers/rename": "POST",
  "providers/sign-in/open": "POST", "providers/sign-in/link": "POST", "providers/sign-in/code": "POST", "providers/email": "POST",
  "providers/access": "POST", "providers/install": "POST", "providers/job": "POST", "providers/cancel": "POST",
  "providers/quota": "POST", "providers/update-status": "POST", "providers/update": "POST", "providers/instructions": "POST",
  "providers/settings": "POST", "providers/configure": "POST",
  "providers/discover": "POST", "providers/api": "POST",
  providers: "GET", "providers/add": "POST", "providers/remove": "POST", "providers/login": "POST",
  "providers/sub-agent": "POST", project: "GET, POST", models: "POST",
  "vault/suggest": "POST", "vault/suggest/cancel": "POST", "vault/suggest/poll": "POST",
  "vault/pick": "POST", "vault/scan": "POST", "vault/drop": "POST", checkpoints: "GET",
  "checkpoints/diff": "POST", "checkpoints/revert": "POST", usage: "GET", meter: "GET", activity: "POST", back: "POST",
} as const;

export function createXim3kApi(store: AgentStore, forgetGeneration: (sessionId: string) => void) {
  const pickedVaults = new Map<string, Set<string>>();
  const snapshot = store.getSnapshot;
  const providerData = () => {
    const { state: { providers }, providerKinds, providerStatus } = snapshot();
    return { providers, kinds: resolveProviderKinds(providerKinds, providers), status: providerStatus };
  };
  return async (route: string, request: Request, actions?: Xim3kActions): Promise<Response> => {
    try {
      if (!Object.hasOwn(routes, route)) throw new ApiError("Unknown settings endpoint.", 404);
      const allow = routes[route as keyof typeof routes];
      if (!allow.split(", ").includes(request.method)) {
        return Response.json({ message: "Method not allowed." }, { status: 405, headers: { Allow: allow } });
      }
      if (!actions) throw new ApiError("Workspace unavailable.", 503);
      const body = request.method === "POST"
        ? object(await request.json().catch(() => { throw new ApiError("Invalid JSON."); }))
        : {};
      const provider = () => {
        const id = string(body.id);
        const account = snapshot().state.providers.find((item) => item.id === id);
        if (!account) throw new ApiError("Provider account not found.", 404);
        return account;
      };
      const requireSuccess = async (result: Promise<boolean>) => {
        if (!await result) throw new ApiError(snapshot().error || "Provider operation failed.", 500);
      };
      const projectId = async () => {
        const id = await actions.projectId();
        if (!id || id !== string(body.projectId) || !snapshot().state.projects.some((item) => item.id === id)) {
          throw new ApiError("This project is no longer open.", 409);
        }
        return id;
      };
      const pathsFor = async (id: string) => new Set([
        ...((await store.projectSettings(id)).vaults.map(({ path }) => path)),
        ...(pickedVaults.get(id) ?? []),
      ]);

      switch (route) {
        case "providers":
          return Response.json(providerData());
        case "providers/sign-in": {
          const signIn = request.method === "POST" ? await store.signIn(string(body.kind)) : await store.signInStatus();
          if (signIn?.state === "connected" && !snapshot().state.providers.some((p) => p.id === signIn.providerId)) await store.load();
          return Response.json({ signIn, ...providerData() });
        }
        case "providers/sign-in/close":
          await store.closeSignIn(string(body.attemptId));
          break;
        case "providers/sign-in/link":
          return Response.json(await store.signInLink(string(body.attemptId)));
        case "providers/sign-in/open":
          await store.openSignIn(string(body.attemptId));
          break;
        case "providers/sign-in/code":
          await store.submitSignIn(string(body.attemptId), string(body.code, 1024));
          break;
        case "providers/email":
          return Response.json(await store.accountEmail(provider().id));
        case "providers/quota": {
          const account = provider();
          await store.refreshUsage(account.id, true, body.force === true);
          return Response.json(snapshot().usage[account.id] ?? null);
        }
        case "providers/update-status":
          return Response.json(await store.checkProviderUpdate(string(body.kind)));
        case "providers/access":
          return Response.json(await store.accessOptions(provider().id, await actions.projectId(), body.save ? string(body.save) : undefined));
        case "providers/install":
          return Response.json(await store.updateProvider(string(body.kind), true));
        case "providers/job":
          return Response.json(await store.cliJob(string(body.kind)));
        case "providers/cancel":
          return Response.json(await store.cancelCliJob(string(body.kind), string(body.operationId)));
        case "providers/update":
          return Response.json(await store.updateProvider(string(body.kind)));
        case "providers/instructions":
          await store.openProviderInstructions(string(body.kind));
          break;
        case "providers/rename":
          await requireSuccess(store.renameProvider(provider().id, string(body.label, 60)));
          return Response.json(providerData());
        case "providers/settings":
          return Response.json(await store.apiSettings(provider().id));
        case "providers/configure": {
          const changes = typeof body.enabled === "boolean" ? { enabled: body.enabled } : {
            models: [...new Set(string(body.models, 100000).split(/[,\n]/).map(s => s.trim()).filter(Boolean))],
            thinking: object(body.thinking),
          };
          await requireSuccess(store.updateApi(provider().id, changes));
          return Response.json(providerData());
        }
        case "providers/discover":
        case "providers/api": {
          const config = { base: string(body.base), key: string(body.key),
            models: string(body.models, 100000, true).split(/[,\n]/).map(s => s.trim()).filter(Boolean) };
          if (route === "providers/discover") return Response.json(await store.discoverModels(config));
          const before = new Set(snapshot().state.providers.map(({ id }) => id));
          await requireSuccess(store.addApi(config, string(body.label, 60)));
          return Response.json({ ...providerData(), id: snapshot().state.providers.find(({ id }) => !before.has(id))?.id });
        }
        case "providers/add": {
          const kind = string(body.kind);
          if (!providerData().kinds.some((item) => item.kind === kind)) throw new ApiError("Unknown provider type.");
          const before = new Set(snapshot().state.providers.map(({ id }) => id));
          await requireSuccess(store.addProvider(kind, string(body.label, 60).trim()));
          const added = snapshot().state.providers.find((item) => item.kind === kind && !before.has(item.id));
          if (added) void store.refreshProviderStatus(added);
          return Response.json({ ...providerData(), id: added?.id });
        }
        case "providers/remove": {
          const account = provider();
          await requireSuccess(store.removeProvider(account.id));
          return Response.json(providerData());
        }
        case "providers/login":
          await requireSuccess(store.loginProvider(provider().id));
          break;
        case "providers/sub-agent":
          if (typeof body.allow !== "boolean") throw new ApiError("Expected a boolean.");
          await requireSuccess(store.setProviderSubAgent(provider().id, body.allow));
          return Response.json(providerData());
        case "project": {
          if (request.method === "POST") {
            const id = await projectId();
            const previous = await store.projectSettings(id);
            const settings = settingsFrom(body.settings, new Set([
              ...previous.vaults.map(({ path }) => path), ...(pickedVaults.get(id) ?? []),
            ]));
            const providerId = settings.orchestrator.providerId;
            if (providerId !== null && providerId !== previous.orchestrator.providerId &&
              !snapshot().state.providers.some((item) => item.id === providerId)) {
              throw new ApiError("Provider account not found.", 404);
            }
            const saved = await store.setProjectSettings(id, settings);
            for (const { path } of saved.vaults) pickedVaults.get(id)?.delete(path);
            return Response.json(saved);
          }
          const id = await actions.projectId();
          const project = snapshot().state.projects.find((item) => item.id === id);
          if (!project) return Response.json(null);
          const [settings, rules] = await Promise.all([
            store.projectSettings(id),
            store.defaultOrchestratorRules().then((text) => ({ text }), (error) => ({ error: errorText(error) })),
          ]);
          return Response.json({ id, name: project.name, settings, rules, ...providerData(),
            defaultProviderId: project.sessions.find((session) => session.orchestrator)?.providerInstanceId });
        }
        case "models": {
          const { id } = provider();
          if (body.force !== undefined && typeof body.force !== "boolean") throw new ApiError("Expected a boolean.");
          await store.loadModels(id, body.force === true);
          return Response.json(snapshot().models[id]);
        }
        case "vault/pick": {
          const id = await projectId();
          const path = await store.pickVaultFolder();
          if (path) {
            const paths = pickedVaults.get(id) ?? new Set<string>();
            paths.add(path);
            pickedVaults.set(id, paths);
          }
          return Response.json(path);
        }
        case "vault/drop": {
          const id = await projectId();
          const paths = actions.takeVaultDrop?.(id, string(body.token)) ?? [];
          if (!paths.length) throw new ApiError("Drop the folder again.");
          const results = await Promise.all([...new Set(paths)].map(async (path) => {
            try {
              return { path, scan: await store.scanVault(path) };
            } catch (error) {
              return { path, error: errorText(error) };
            }
          }));
          const allowed = pickedVaults.get(id) ?? new Set<string>();
          for (const result of results) if (result.scan) allowed.add(result.path);
          pickedVaults.set(id, allowed);
          return Response.json(results);
        }
        case "vault/suggest": {
          const id = await projectId();
          const path = string(body.path);
          if (!(await pathsFor(id)).has(path)) throw new ApiError("Choose this folder before picking skills.");
          if (pickedVaults.get(id)?.has(path)) await store.registerSkillVault(id, path);
          return Response.json(await store.suggestSkills(id, path));
        }
        case "vault/suggest/poll":
        case "vault/suggest/cancel": {
          const id = await projectId();
          const jobId = string(body.jobId, 36);
          if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(jobId)) {
            throw new ApiError("Invalid skill-picking job ID.");
          }
          const progress = await store.skillSuggestStatus(id, jobId);
          if (route === "vault/suggest/poll") return Response.json(progress);
          await store.cancelSkillSuggest(jobId);
          break;
        }
        case "vault/scan": {
          const id = await projectId();
          const path = string(body.path);
          if (!(await pathsFor(id)).has(path)) throw new ApiError("Choose this folder before scanning it.");
          return Response.json(await store.scanVault(path));
        }
        case "checkpoints": {
          const sessionId = actions.sessionId;
          if (!findSession(snapshot().state, sessionId)) return Response.json(null);
          const items = await store.checkpoints(sessionId);
          const times = new Map(snapshot().transcripts[sessionId]?.messages.map(({ id, createdAt }) => [id, createdAt]));
          return Response.json({ sessionId, items: items.map((item) => {
            const stamp = times.get(item.messageId);
            const time = stamp === undefined ? NaN : new Date(stamp).getTime();
            return { ...item, time: Number.isFinite(time) ? time : undefined };
          }) });
        }
        case "checkpoints/diff":
        case "checkpoints/revert": {
          const sid = string(body.sessionId);
          if (sid !== actions.sessionId || !findSession(snapshot().state, sid)) throw new ApiError("This chat is no longer open.", 409);
          const mid = string(body.messageId);
          if (!(await store.checkpoints(sid)).some((item) => item.messageId === mid)) throw new ApiError("Checkpoint not found.", 404);
          if (route === "checkpoints/diff") return Response.json(await store.checkpointDiff(sid, mid));
          if (body.confirmed !== true) throw new ApiError("Confirm the checkpoint restore first.");
          await store.revertCheckpoint(sid, mid);
          forgetGeneration(sid);
          break;
        }
        case "meter":
          if (!actions.sessionId || !findSession(snapshot().state, actions.sessionId)) {
            throw new ApiError("Chat not found.", 404);
          }
          return Response.json(await store.meter(actions.sessionId));
        case "usage": {
          await store.refreshUsage(undefined, true);
          const { state: { providers }, providerKinds, usage } = snapshot();
          return Response.json({ providers, kinds: providerKinds, usage });
        }
        case "activity":
          actions.openGraph(await actions.projectId());
          break;
        case "back":
          actions.back();
          break;
      }
      return Response.json({ ok: true });
    } catch (error) {
      return Response.json({ message: errorText(error) }, { status: error instanceof ApiError ? error.status : 500 });
    }
  };
}

