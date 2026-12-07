import { useEffect, useId, useRef } from "react";
import { Info, LoaderCircle, RefreshCw, X } from "lucide-react";
import type { ClientRuntime } from "./model";
import "./client-restart.css";

export interface RestartPrompt {
  id: string;
  name: string;
  runtime: ClientRuntime;
}

export function ClientRestartDialog({ client, busy, error, onLater, onRestart }: {
  client: RestartPrompt;
  busy: boolean;
  error: string;
  onLater: () => void;
  onRestart: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const laterButton = useRef<HTMLButtonElement>(null);
  const title = useId();
  const description = useId();
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    laterButton.current?.focus();
    return () => {
      element?.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return (
    <dialog ref={dialog} className="modal client-restart-dialog"
      aria-labelledby={title} aria-describedby={description} aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onLater();
      }}>
      <div className="modal-content">
        <div className="modal-heading">
          <h2 id={title}>Restart to load your MCPs</h2>
          <button type="button" className="icon-btn" aria-label="Remind me later"
            onClick={onLater} disabled={busy}><X size={17} /></button>
        </div>
        <div className="client-restart-symbol"><RefreshCw size={24} strokeWidth={1.5} /></div>
        <h3>{client.name} is already running.</h3>
        <p id={description} className="modal-description">
          Your configuration is saved. Restart the running client to discover the newly added tools.
        </p>
        {client.runtime.hosts.length > 0 && (
          <div className="client-restart-hosts" aria-label="Running applications">
            {client.runtime.hosts.map((host) => <span key={host}>{host}</span>)}
          </div>
        )}
        <div className="client-restart-note">
          <Info size={16} aria-hidden="true" />
          <p>{client.runtime.canRestart
            ? "Save your work and finish any active prompts first. The hub will ask the application to close normally, then reopen it. If it stays open, the restart will be paused."
            : client.runtime.message || "Restart this client manually, then return here. The hub will check its status again."}</p>
        </div>
        {error && <p className="client-restart-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button ref={laterButton} type="button" className="button light" onClick={onLater} disabled={busy}>
            {client.runtime.canRestart ? "Not now" : "I'll restart manually"}
          </button>
          {client.runtime.canRestart && (
            <button type="button" className="button dark" onClick={onRestart} disabled={busy}>
              {busy ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
              {busy ? "Restarting…" : "Restart now"}
            </button>
          )}
        </div>
        <p className="client-restart-footnote">Until then, this client stays marked <strong>Restart required</strong>.</p>
      </div>
    </dialog>
  );
}
