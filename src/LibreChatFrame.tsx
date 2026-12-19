import { listen } from "@tauri-apps/api/event";
import type { SkillSuggestProgress } from "./agentModel";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentStore } from "./agentStore";
import type { LibreChatBridge } from "./librechatBridge";
import { ProjectGraph } from "./ProjectGraph";
import { chatSessionId, settingsProjectId } from "./librechatSettingsContext";
import "./librechat-frame.css";

declare global {
  interface Window {
    xim3kLibreChatRequest?: (request: Request) => Promise<Response>;
  }
}

export function LibreChatFrame({ store, bridge, onBack, onLoaded }: {
  store: AgentStore;
  bridge: LibreChatBridge | null;
  onBack: () => void;
  onLoaded?: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [readyBridge, setReadyBridge] = useState<LibreChatBridge | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!readyBridge) return;
    const iframe = frame.current!;
    let observer: MutationObserver | undefined;
    const loaded = () => {
      const doc = iframe.contentDocument;
      if (!doc) return;
      const check = () => {
        if (!doc.querySelector('textarea, [contenteditable="true"], [role="alert"]')) return;
        observer?.disconnect();
        setReady(true);
        onLoaded?.();
      };
      observer = new MutationObserver(check);
      observer.observe(doc, { childList: true, subtree: true });
      check();
    };
    iframe.addEventListener("load", loaded);
    const fallback = window.setTimeout(() => setReady(true), 8000);
    return () => {
      observer?.disconnect();
      iframe.removeEventListener("load", loaded);
      clearTimeout(fallback);
    };
  }, [readyBridge, onLoaded]);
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
      });
    };
    window.xim3kLibreChatRequest = request;
    setReadyBridge(bridge);
    return () => {
      closed = true;
      highlight();
      unlisten?.();
      void suggestions.then((stop) => stop?.());
      if (window.xim3kLibreChatRequest === request) delete window.xim3kLibreChatRequest;
    };
  }, [bridge, store]);

  return (
    <section className="librechat-frame" aria-label="Agent workspace">
      {bridge && bridge === readyBridge && <iframe ref={frame} src="/librechat/index.html" title="LibreChat" data-ready={ready} />}
      {!ready && <div role="status" className="agent-loading">Opening Agents…</div>}
      {graphProject !== null && <ProjectGraph store={store} initialProjectId={graphProject} onClose={closeGraph} />}
    </section>
  );
}
