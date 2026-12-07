import { AlertCircle, RefreshCw } from "lucide-react";
import { displayLocalPath } from "./privacy";

/** Blocks workspace actions until the first native dashboard actually arrives. */
export function StartupScreen({ error, onRetry }: {
  error: string;
  onRetry: () => void;
}) {
  return (
    <section className="startup-screen" aria-label="Opening xim3k hub" aria-busy={!error}>
      <div className="startup-content">
        <div className={`startup-emblem ${error ? "has-error" : ""}`} aria-hidden="true">
          <svg viewBox="0 0 40 40" fill="none">
            <rect width="40" height="40" rx="12" fill="currentColor" />
            <path d="M9 10h8l3 7 3-7h8l-8 10 8 10h-8l-3-7-3 7H9l8-10z" fill="var(--startup-mark-ink)" />
          </svg>
          <span className="startup-orbit" />
        </div>
        <h1>xim3k<span> hub</span></h1>
        {error ? (
          <div className="startup-failure">
            <p role="alert"><AlertCircle size={15} aria-hidden="true" />Your workspace could not be opened.</p>
            <p className="startup-error-detail">{displayLocalPath(error)}</p>
            <button className="button dark" onClick={onRetry}><RefreshCw size={14} aria-hidden="true" />Try again</button>
          </div>
        ) : (
          <div role="status" aria-live="polite">
            <p className="startup-stage">Opening your workspace</p>
            <p className="startup-caption">Loading your MCP library and preferences</p>
            <div className="startup-track" aria-hidden="true"><span /></div>
          </div>
        )}
      </div>
      <span className="startup-footnote">Your research tools, in one place.</span>
    </section>
  );
}
