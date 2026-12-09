import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, KeyRound } from "lucide-react";
import type { AgentStore } from "./agentStore";
import { ProvidersDialog } from "./Agent";
import type { LibreChatBridge } from "./librechatBridge";
import { LibreChatCheckpoints } from "./LibreChatCheckpoints";
import "./librechat-frame.css";

declare global {
  interface Window {
    xim3kLibreChatRequest?: (request: Request) => Promise<Response>;
  }
}

export function LibreChatFrame({ store, bridge, onBack }: {
  store: AgentStore; bridge: LibreChatBridge | null; onBack: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [checkpointSession, setCheckpointSession] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const { state, providerStatus, error } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(() => {
    if (!bridge) return;
    const request = (incoming: Request) => {
      if (new URL(incoming.url).origin !== window.location.origin) {
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      return bridge.request(incoming);
    };
    window.xim3kLibreChatRequest = request;
    setReady(true);
    return () => {
      if (window.xim3kLibreChatRequest === request) delete window.xim3kLibreChatRequest;
    };
  }, [bridge]);

  return (
    <section className="librechat-frame" aria-label="Agent workspace">
      <header className="librechat-frame-bar">
        <button type="button" onClick={onBack}><ArrowLeft size={16} aria-hidden="true" /> Back to hub</button>
        <button type="button" disabled={!ready} onClick={() => {
          const path = frame.current?.contentWindow?.location.pathname ?? "";
          const id = /^\/librechat\/c\/([^/]+)\/?$/.exec(path)?.[1];
          setCheckpointSession(id && id !== "new" ? decodeURIComponent(id) : "");
        }}>Checkpoints</button>
        <button type="button" onClick={() => setAccountsOpen(true)}><KeyRound size={15} aria-hidden="true" /> Provider accounts</button>
      </header>
      {ready && <iframe ref={frame} src="/librechat/index.html" title="LibreChat" />}
      {checkpointSession !== null && <LibreChatCheckpoints store={store} sessionId={checkpointSession}
        onClose={() => setCheckpointSession(null)}
        onReverted={() => {
          bridge?.forgetGeneration(checkpointSession);
          setCheckpointSession(null);
          frame.current?.contentWindow?.location.replace(
            `/librechat/index.html?conversation=${encodeURIComponent(checkpointSession)}`,
          );
        }} />}
      {accountsOpen && (
        <ProvidersDialog
          store={store}
          providers={state.providers}
          status={providerStatus}
          error={error}
          onClose={() => setAccountsOpen(false)}
        />
      )}
    </section>
  );
}
