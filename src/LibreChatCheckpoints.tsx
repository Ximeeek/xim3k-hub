import { useEffect, useState } from "react";
import type { AgentStore } from "./agentStore";
import { useModal } from "./AgentDialog";

export function LibreChatCheckpoints({ store, sessionId, onClose, onReverted }: {
  store: AgentStore; sessionId: string; onClose: () => void; onReverted: () => void;
}) {
  const [checkpoints, setCheckpoints] = useState<Awaited<ReturnType<AgentStore["checkpoints"]>>>([]);
  const [diff, setDiff] = useState<Awaited<ReturnType<AgentStore["checkpointDiff"]>>>();
  const [confirm, setConfirm] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const modal = useModal(() => { if (!busy) onClose(); });
  useEffect(() => {
    if (!sessionId) { setError("Open a chat to view its checkpoints."); setBusy(false); return; }
    void store.checkpoints(sessionId).then(setCheckpoints, (failure) => setError(String(failure)))
      .finally(() => setBusy(false));
  }, [store, sessionId]);

  return (
    <dialog {...modal} className="librechat-checkpoints" aria-label="Chat checkpoints">
      <header><h2>Chat checkpoints</h2><button disabled={busy} onClick={onClose}>Close</button></header>
      {busy && <p role="status">Working…</p>}
      {error && <p role="alert">{error}</p>}
      {confirm ? (
        <section>
          <p>Restore the project to before this message? This undoes all later file changes in the project, including manual edits, and removes this message and all later messages from the chat.</p>
          <button disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</button>{" "}
          <button disabled={busy} onClick={() => {
            setBusy(true);
            setError("");
            void store.revertCheckpoint(sessionId, confirm).then(onReverted, (failure) => setError(String(failure)))
              .finally(() => setBusy(false));
          }}>Restore files and rewind chat</button>
        </section>
      ) : (
        <ul>
          {checkpoints.map(({ messageId, prompt, hasDiff }) => (
            <li key={messageId}>
              <span>{prompt || "Attachment message"}</span>{" "}
              <button disabled={busy || !hasDiff} onClick={() => {
                setBusy(true);
                setError("");
                setDiff(undefined);
                void store.checkpointDiff(sessionId, messageId).then(setDiff, (failure) => setError(String(failure)))
                  .finally(() => setBusy(false));
              }}>View diff</button>{" "}
              <button disabled={busy} onClick={() => { setConfirm(messageId); setError(""); }}>Revert to before</button>
            </li>
          ))}
        </ul>
      )}
      {!confirm && diff && <section><h3>Changed files</h3><pre>{diff.files || "No file changes."}</pre>
        {diff.patch && <><h3>Patch</h3><pre>{diff.patch}</pre></>}
      </section>}
    </dialog>
  );
}
