import { useId, useState } from "react";
import { ArrowUpRight, Bug, Check, Copy, LoaderCircle } from "lucide-react";
import type { McpView } from "./model";
import { errorText } from "./model";
import { Select } from "./Select";
import { BUG_DESCRIPTION_LIMIT, BUG_TITLE_LIMIT, bugReportUrl, bugTargets } from "./bugReport";
import "./report-bug.css";

export function ReportBug({ catalog, onOpen }: {
  catalog: readonly Pick<McpView, "id" | "name" | "repository">[];
  onOpen: (url: string) => void | Promise<void>;
}) {
  const prefix = useId();
  const targets = bugTargets(catalog);
  const [selected, setSelected] = useState("hub");
  const target = targets.find((item) => item.value === selected) || targets[0];
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [opening, setOpening] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const copyDraft = async () => {
    try {
      if (!navigator.clipboard) throw new Error("Clipboard access is unavailable.");
      await navigator.clipboard.writeText(`${title.trim()}\n\n${description.trim()}`);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2200);
    } catch {
      setError("Copy failed. Select the report fields and copy them manually.");
    }
  };
  return <section className="settings-panel report-bug-panel" aria-labelledby={`${prefix}-heading`}>
    <div className="settings-section-icon"><Bug size={20} /></div>
    <h2 id={`${prefix}-heading`}>Something out of place?</h2>
    <p>Send a useful report straight to the project that needs it.</p>
    <form onSubmit={(event) => {
      event.preventDefault();
      if (opening) return;
      setError("");
      let url: string;
      try { url = bugReportUrl(target, title, description); }
      catch (cause) { setError(errorText(cause)); return; }
      setOpening(true);
      void Promise.resolve().then(() => onOpen(url)).catch((cause) => setError(errorText(cause)))
        .finally(() => setOpening(false));
    }}>
      <div className="report-bug-project">
        <label htmlFor={`${prefix}-target`}>Project</label>
        <Select id={`${prefix}-target`} label="Report a bug in" value={target.value}
          options={targets} onChange={setSelected} />
      </div>
      <label className="report-bug-field" htmlFor={`${prefix}-title`}>
        <span>Short title</span>
        <input id={`${prefix}-title`} value={title} onChange={(event) => setTitle(event.target.value)}
          maxLength={BUG_TITLE_LIMIT} required placeholder="What went wrong?" autoComplete="off" />
      </label>
      <label className="report-bug-field" htmlFor={`${prefix}-description`}>
        <span>What happened?</span>
        <textarea id={`${prefix}-description`} value={description} onChange={(event) => setDescription(event.target.value)}
          maxLength={BUG_DESCRIPTION_LIMIT} required rows={3} placeholder="Describe what you did and what you expected to happen." />
      </label>
      <p className="report-bug-privacy" id={`${prefix}-privacy`}>GitHub requires sign-in to submit an issue. Copy report works offline; only your text is included. Keep passwords, tokens and private paths out of your report.</p>
      <div className="report-bug-footer">
        <span role="status" className="report-bug-error">{error}</span>
        <button className="button light" type="button" disabled={!title.trim() || !description.trim()} onClick={() => void copyDraft()}>
          {copied ? <Check size={13} /> : <Copy size={13} />}{copied ? "Copied" : "Copy report"}
        </button>
        <button className="button light" type="submit" disabled={opening || !title.trim() || !description.trim()}
          aria-describedby={`${prefix}-privacy`}>
          {opening ? <LoaderCircle size={13} className="spin" /> : <ArrowUpRight size={13} />}
          {opening ? "Opening GitHub…" : "Report a bug"}
        </button>
      </div>
    </form>
  </section>;
}
