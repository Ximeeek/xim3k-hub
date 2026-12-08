import { useEffect, useId, useRef } from "react";
import { Info, LoaderCircle, RefreshCw, X } from "lucide-react";
import type { ClientRuntime } from "./model";
import { clientRefreshInstruction } from "./clientRefresh";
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
          <h2 id={title}>Refresh MCP servers</h2>
          <button type="button" className="icon-btn" aria-label="Remind me later"
            onClick={onLater} disabled={busy}><X size={17} /></button>
        </div>
        <div className="client-restart-symbol"><RefreshCw size={24} strokeWidth={1.5} /></div>
        <h3>{client.name} is already running.</h3>
        <p id={description} className="modal-description">
          Your configuration is saved. Try the client refresh method first. The hub cannot verify that an active agent session has loaded the new tools.
        </p>
        {client.runtime.hosts.length > 0 && (
          <div className="client-restart-hosts" aria-label="Running applications">
            {client.runtime.hosts.map((host) => <span key={host}>{host}</span>)}
          </div>
        )}
        <div className="client-restart-note">
          <Info size={16} aria-hidden="true" />
          <p>{clientRefreshInstruction(client.runtime)} {client.runtime.canRestart
            ? "As a last resort, finish active prompts first. An explicit app restart asks the trusted application to close normally and reopen; it never forces termination."
            : "A full application restart is only a last resort if the client controls cannot load the saved servers."}</p>
        </div>
        {error && <p className="client-restart-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button ref={laterButton} type="button" className="button light" onClick={onLater} disabled={busy}>
            Done
          </button>
          {client.runtime.canRestart && (
            <button type="button" className="button dark" onClick={onRestart} disabled={busy}>
              {busy ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
              {busy ? "Restarting…" : "Restart app (last resort)"}
            </button>
          )}
        </div>
        <p className="client-restart-footnote">The hub tracks the saved configuration generation; it does not claim the client loaded the servers.</p>
      </div>
    </dialog>
  );
}
