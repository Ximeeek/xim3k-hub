import { useEffect, useMemo, useState } from "react";
import { Check, GitBranch, LoaderCircle, RefreshCw, TriangleAlert, X } from "lucide-react";
import { parseDiff } from "./agentModel";
import type { GitCode, GitDiff, GitState } from "./agentModel";
import type { AgentStore } from "./agentStore";

const STATUS_NAME: Record<GitCode, string> = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed", "?": "Untracked" };

/** Right-hand panel: changed files and the unified diff of the selected one (or all of them). */
export function Changes({ store, projectId, git, onClose }: { store: AgentStore; projectId: string; git: GitState | undefined; onClose: () => void }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const status = git?.status ?? null;
  const files = status?.files;
  const path = selected && files?.some((f) => f.path === selected) ? selected : null;
  const refresh = () => void store.loadGit(projectId);

  useEffect(() => { if (!git) refresh(); }, [projectId]);
  // `status` changes identity after every refresh, which also refreshes the open diff.
  useEffect(() => {
    if (!status?.isRepo || !files?.length) { setDiff(null); return; }
    let current = true;
    void store.gitDiff(projectId, path ?? undefined).then((result) => { if (current) setDiff(result); });
    return () => { current = false; };
  }, [store, projectId, path, status]);
  const parsed = useMemo(() => diff ? parseDiff(diff.diff) : null, [diff]);

  return (
    <aside className="agent-changes" aria-label="Changes">
      <header>
        <h2>Changes{files?.length ? <span className="agent-count">{files.length}</span> : null}</h2>
        {status?.branch && <span className="agent-chip" title="Current git branch"><GitBranch size={12} aria-hidden="true" />{status.branch}</span>}
        <span className="agent-spacer" />
        <button type="button" className="icon-btn" aria-label="Refresh changes" title="Refresh" disabled={git?.loading} onClick={refresh}>
          <RefreshCw size={14} className={git?.loading ? "spin" : undefined} /></button>
        <button type="button" className="icon-btn" aria-label="Close changes" title="Close (Ctrl+Shift+D)" onClick={onClose}><X size={15} /></button>
      </header>
      {!git || (git.loading && !status)
        ? <p className="agent-panel-note"><LoaderCircle size={13} className="spin" aria-hidden="true" /> Checking the repository...</p>
        : git.error || status?.error
        ? <div className="agent-panel-note bad" role="alert"><TriangleAlert size={16} aria-hidden="true" /><strong>Git is unavailable</strong><span>{git.error || status?.error}</span></div>
        : !status?.isRepo
        ? <div className="agent-panel-note"><GitBranch size={18} aria-hidden="true" /><strong>Not a git repository</strong><span>Run <code>git init</code> in the project folder to track changes.</span></div>
        : !files?.length
        ? <div className="agent-panel-note"><Check size={18} aria-hidden="true" /><strong>Working tree clean</strong><span>No uncommitted changes.</span></div>
        : <>
            <ul className="agent-file-list" aria-label="Changed files">
              <li><button type="button" aria-pressed={path === null} onClick={() => setSelected(null)}><span className="agent-all">All</span><span className="agent-file-name">All changes</span></button></li>
              {files.map((f) => {
                const slash = f.path.lastIndexOf("/");
                return (
                  <li key={f.path}><button type="button" aria-pressed={path === f.path} title={f.path} onClick={() => setSelected(f.path)}>
                    <span className={`agent-status s-${f.status === "?" ? "u" : f.status}`} aria-label={STATUS_NAME[f.status]}>{f.status}</span>
                    <span className="agent-file-name">{f.path.slice(slash + 1)}{slash >= 0 && <small> {f.path.slice(0, slash)}</small>}</span>
                    {f.staged && <span className="agent-staged" title="Staged" aria-label="Staged"><Check size={11} /></span>}
                  </button></li>);
              })}
            </ul>
            <div className="agent-diff-wrap">
              {!diff ? <p className="agent-panel-note"><LoaderCircle size={13} className="spin" aria-hidden="true" /> Loading diff...</p>
                : diff.error ? <p className="agent-panel-note bad" role="alert"><TriangleAlert size={14} aria-hidden="true" /> {diff.error}</p>
                : !parsed?.lines.length ? <p className="agent-panel-note">No textual changes to show.</p>
                : <div className="agent-diff" role="region" aria-label={`Diff of ${path ?? "all changes"}`} tabIndex={0}>
                    {parsed.lines.map((l, i) => (
                      <div key={i} className={`agent-diff-line ${l.kind}`}>
                        <span className="no" aria-hidden="true">{l.oldNo ?? ""}</span>
                        <span className="no" aria-hidden="true">{l.newNo ?? ""}</span>
                        <span className="sign">{l.kind === "add" ? "+" : l.kind === "del" ? "-" : ""}</span>
                        <code>{l.text}</code>
                      </div>))}
                  </div>}
              {(diff?.truncated || parsed?.clipped) && <p className="agent-truncated" role="status">The diff was truncated. Open the file in your editor to see the rest.</p>}
            </div>
          </>}
    </aside>
  );
}
