import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { SkillSuggestProgress } from "./agentModel";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentStore } from "./agentStore";
import type { LibreChatBridge } from "./librechatBridge";
import { ProjectGraph } from "./ProjectGraph";
import { chatSessionId, settingsProjectId } from "./librechatSettingsContext";
import "./librechat-frame.css";

declare global {
  interface Window {
    xim3kDrafts?: Awaited<ReturnType<typeof openDrafts>>;
    xim3kLibreChatRequest?: (request: Request) => Promise<Response>;
  }
}

const isDraft = (key: string) => /^(textDraft_|filesDraft_)/.test(key);
let draftWrites = Promise.resolve();

async function openDrafts() {
  await draftWrites;
  const drafts = new Map(Object.entries(await invoke<Record<string, string>>("agent_drafts")));
  const legacy = Object.keys(localStorage).filter(isDraft);
  const save = () => invoke<void>("agent_save_drafts", { drafts: Object.fromEntries(drafts) });
  if (legacy.length) {
    for (const key of legacy) drafts.set(key, localStorage.getItem(key) ?? "");
    await save();
    for (const key of legacy) localStorage.removeItem(key);
  }
  let pending = false;
  return {
    isDraft,
    get: (key: string) => drafts.get(key) ?? null,
    keys: () => [...drafts.keys()],
    update(key: string, value: string | null) {
      if (!isDraft(key) || (drafts.get(key) ?? null) === value) return;
      if (value === null) drafts.delete(key);
      else drafts.set(key, value);
      if (pending) return;
      pending = true;
      draftWrites = draftWrites.then(() => {
        pending = false;
        return save();
      }).catch(() => console.error("Could not save encrypted drafts."));
    },
  };
}

export function LibreChatFrame({ store, bridge, onBack }: {
  store: AgentStore;
  bridge: LibreChatBridge | null;
  onBack: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [readyBridge, setReadyBridge] = useState<LibreChatBridge | null>(null);
  const [draftError, setDraftError] = useState(false);
  const [ready, setReady] = useState(false);
  const readyObserver = useRef<MutationObserver | null>(null);
  const observeReady = useCallback(() => {
    readyObserver.current?.disconnect();
    const doc = frame.current?.contentDocument;
    if (!doc?.documentElement) return;
    const check = () => {
      const composer = doc.querySelector<HTMLTextAreaElement>('textarea');
      if ((!composer || composer.disabled) && !doc.querySelector('[contenteditable="true"], [role="alert"]')) return;
      readyObserver.current?.disconnect();
      setReady(true);
    };
    readyObserver.current = new MutationObserver(check);
    readyObserver.current.observe(doc.documentElement, {
      childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"],
    });
    check();
  }, []);
  useEffect(() => {
    if (!readyBridge) return;
    // The load event handles normal navigation. This also covers a cached document already loaded.
    observeReady();
    const fallback = window.setTimeout(() => setReady(true), 8000);
    return () => {
      readyObserver.current?.disconnect();
      clearTimeout(fallback);
    };
  }, [readyBridge, observeReady]);
  const back = useRef(onBack);
  back.current = onBack;
  const [graphProject, setGraphProject] = useState<string | null>(null);
  const closeGraph = useCallback(() => setGraphProject(null), []);


  useEffect(() => {
    if (!bridge) return;
    let closed = false;
    let unlisten: (() => void) | undefined;
    let highlighted: HTMLElement | undefined;
    const highlight = (zone?: HTMLElement) => {
      if (zone === highlighted) return;
      highlighted?.removeAttribute("data-drag-over");
      highlighted = zone;
      highlighted?.setAttribute("data-drag-over", "true");
    };
    const suggestions = listen<SkillSuggestProgress>("agent-skill-suggest", ({ payload }) => {
      if (!closed) frame.current?.contentWindow?.postMessage(
        { type: "xim3k-skill-suggest", progress: payload }, window.location.origin,
      );
    }).catch(() => undefined);
    let drop: { token: string; projectId: string; paths: string[] } | undefined;
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (closed) return;
      if (payload.type === "leave") {
        highlight();
        return;
      }
      const iframe = frame.current;
      if (!iframe) return;
      const x = payload.position.x / window.devicePixelRatio;
      const y = payload.position.y / window.devicePixelRatio;
      const rect = iframe.getBoundingClientRect();
      const zone = document.elementFromPoint(x, y) === iframe
        ? iframe.contentDocument?.elementFromPoint(x - rect.left, y - rect.top)
            ?.closest<HTMLElement>("[data-vault-drop]") ?? undefined
        : undefined;
      if (payload.type !== "drop") {
        highlight(zone);
        return;
      }
      highlight();
      const projectId = zone?.dataset.vaultDrop;
      if (!projectId || !payload.paths.length) return;
      const token = crypto.randomUUID();
      drop = { token, projectId, paths: payload.paths };
      iframe.contentWindow?.postMessage({ type: "xim3k-vault-drop", token }, window.location.origin);
    }).then((stop) => {
      if (closed) stop();
      else unlisten = stop;
    }).catch((error) => console.warn("Folder drop unavailable:", error));

    const request = (incoming: Request) => {
      if (new URL(incoming.url).origin !== window.location.origin) {
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      const location = frame.current?.contentWindow?.location;
      const route = location && { pathname: location.pathname, search: location.search, origin: location.origin };
      return bridge.request(incoming, {
        sessionId: chatSessionId(route),
        projectId: () => settingsProjectId(store, bridge, route),
        takeVaultDrop: (id, token) => {
          if (drop?.token !== token || drop.projectId !== id) return [];
          const { paths } = drop;
          drop = undefined;
          return paths;
        },
        openGraph: setGraphProject,
        back: () => back.current(),
        modelsReady: () => {
          if (!closed) frame.current?.contentWindow?.postMessage({ type: "xim3k-models-ready" }, window.location.origin);
        },
      });
    };
    window.xim3kLibreChatRequest = request;
    void openDrafts().then((drafts) => {
      if (closed) return;
      window.xim3kDrafts = drafts;
      setReadyBridge(bridge);
    }).catch(() => { if (!closed) setDraftError(true); });
    return () => {
      closed = true;
      delete window.xim3kDrafts;
      highlight();
      unlisten?.();
      void suggestions.then((stop) => stop?.());
      if (window.xim3kLibreChatRequest === request) delete window.xim3kLibreChatRequest;
    };
  }, [bridge, store]);

  return (
    <section className="librechat-frame" aria-label="Agent workspace">
      {bridge && bridge === readyBridge && <iframe ref={frame} src="/librechat/index.html" title="LibreChat" data-ready={ready} onLoad={observeReady} />}
      {draftError && <p role="alert">Windows could not open your encrypted drafts. Return to the hub and retry. <button onClick={onBack}>Back to hub</button></p>}
      {!ready && !draftError && <div role="status" className="agent-loading"><LoaderCircle size={26} aria-hidden="true" />Opening Agents…</div>}
      {graphProject !== null && <ProjectGraph store={store} initialProjectId={graphProject} onClose={closeGraph} />}
    </section>
  );
}
