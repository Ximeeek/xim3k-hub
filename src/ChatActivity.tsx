import { useState, useSyncExternalStore } from "react";
import { Activity, ChevronUp } from "lucide-react";
import type { AgentStore } from "./agentStore";

export function ChatActivity({ store, open }: { store: AgentStore; open: (id: string) => void }) {
  const [expanded, setExpanded] = useState(() => localStorage.getItem("hub:activity") !== "closed");
  const read = () => {
    const { state, transcripts } = store.getSnapshot();
    return JSON.stringify(state.projects.flatMap(project => project.sessions
      .filter(s => s.status === "running" && !s.parentSessionId)
      .map(s => [s.id, s.title || project.name, transcripts[s.id]?.retry ? "Retrying" : "Running"])));
  };
  const chats: string[][] = JSON.parse(useSyncExternalStore(store.subscribe, read));
  if (!chats.length) return null;
  return <div className="chat-activity">
    <button aria-expanded={expanded} aria-label={`Active chats (${chats.length})`} onClick={() => {
      localStorage.setItem("hub:activity", expanded ? "closed" : "open");
      setExpanded(!expanded);
    }}><Activity size={16} />{chats.length}{expanded && <ChevronUp size={14} />}</button>
    {expanded && <div>{chats.map(([id, name, status]) =>
      <button key={id} onClick={() => open(id)} title={name}><span>{name}</span><small>{status}</small></button>
    )}</div>}
  </div>;
}
