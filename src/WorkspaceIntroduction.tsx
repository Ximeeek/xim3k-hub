import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, X } from "lucide-react";
import { WORKSPACE_HINT_KEY } from "./workspaceModel";

export function dismissWorkspaceIntroduction() {
  try { localStorage.setItem(WORKSPACE_HINT_KEY, "seen"); } catch { /* Private storage can be unavailable. */ }
  window.dispatchEvent(new Event("hub:workspace-introduced"));
}

export function WorkspaceIntroduction({ enabled, onOpen }: { enabled: boolean; onOpen: () => void }) {
  const [show, setShow] = useState(false);
  const [position, setPosition] = useState({ left: 240, top: 110 });
  const dismissed = useRef(false);
  useEffect(() => {
    const dismiss = () => { dismissed.current = true; setShow(false); };
    window.addEventListener("hub:workspace-introduced", dismiss);
    let seen = dismissed.current;
    try { seen ||= localStorage.getItem(WORKSPACE_HINT_KEY) === "seen"; } catch { /* Treat inaccessible storage as a first visit. */ }
    if (!enabled || seen) { setShow(false); return () => window.removeEventListener("hub:workspace-introduced", dismiss); }
    const timer = window.setTimeout(() => setShow(true), 1000);
    return () => { window.clearTimeout(timer); window.removeEventListener("hub:workspace-introduced", dismiss); };
  }, [enabled]);
  useEffect(() => {
    if (!show) return;
    const positionHint = () => {
      const anchor = document.querySelector(".workspace-launch")?.getBoundingClientRect();
      if (anchor) setPosition({ left: Math.min(window.innerWidth - 286, anchor.right + 12), top: Math.max(10, Math.min(window.innerHeight - 220, anchor.top + 2)) });
    };
    positionHint();
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") dismissWorkspaceIntroduction(); };
    window.addEventListener("resize", positionHint);
    document.addEventListener("keydown", escape);
    return () => { window.removeEventListener("resize", positionHint); document.removeEventListener("keydown", escape); };
  }, [show]);
  if (!show) return null;
  return createPortal(<aside className="workspace-introduction" aria-label="Your connection map is ready" style={position}>
    <button aria-label="Dismiss workspace introduction" onClick={dismissWorkspaceIntroduction}><X size={13} /></button>
    <span>MEET YOUR WORKSPACE</span><h2>Make your own connections.</h2><p>Your first tool is ready. Open Personal workspace to map your MCPs and choose which AI clients receive them.</p>
    <button className="button dark" style={{ position: "static" }} onClick={() => { dismissWorkspaceIntroduction(); onOpen(); }}>Explore your map<ArrowRight size={12} /></button>
  </aside>, document.body);
}
