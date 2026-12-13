import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { AgentEnvelope, ProviderUsage } from "./agentModel";
import { AgentStore } from "./agentStore";
import { createLibreChatBridge } from "./librechatBridge";
import type { LibreChatBridge } from "./librechatBridge";
import { LibreChatFrame } from "./LibreChatFrame";
import { Titlebar } from "./Titlebar";
import "./agent-window.css";

/** The agent in its own window. It has its own store; the Rust backend is shared with the hub. */
export function AgentWindow() {
  const [store] = useState(() => new AgentStore({
    call: <T,>(command: string, args?: Record<string, unknown>) => invoke<T>(command, args),
    listen: (handler) => listen<AgentEnvelope>("agent-event", (e) => handler(e.payload)),
    usage: (providerId) => invoke<ProviderUsage[]>("agent_usage", { providerId }),
    listenUsage: (handler) => listen<ProviderUsage>("agent-usage", (e) => handler(e.payload)),
  }));
  const [bridge, setBridge] = useState<LibreChatBridge | null>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => store.start(), [store]);
  useEffect(() => {
    const created = createLibreChatBridge(store);
    setBridge(created);
    return () => created.dispose();
  }, [store]);
  // The window opens hidden. Show it once the chat has loaded and let the content ease in.
  const reveal = useCallback(() => {
    void getCurrentWindow().show().catch(() => undefined).finally(() => setShown(true));
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(reveal, 6000);
    return () => window.clearTimeout(timer);
  }, [reveal]);
  const back = useCallback(() => void invoke("back_to_hub"), []);
  return (
    <div className={"app-shell agent-window" + (shown ? " agent-window-in" : "")}>
      <Titlebar caption="Agent" />
      <LibreChatFrame store={store} bridge={bridge} onBack={back} onLoaded={reveal} />
    </div>
  );
}
