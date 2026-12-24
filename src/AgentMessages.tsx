/*
 * Message timeline adapted from LibreChat client/src/components/Chat/Messages:
 * - MessageIcon.tsx (author avatar slot beside assistant replies)
 * - Content/MarkdownComponents.tsx & Messages/Content/CodeBlock.tsx & Parts/CodeWindowHeader.tsx
 * - Content/Parts/ArtifactRow.tsx & WorkspaceChanges.tsx (disclosure tool rows & chevron motion)
 * - Content/Parts/LogContent.tsx (scrollable monospace tool output blocks)
 */
import { Fragment, memo, useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, Copy, File as FileIcon, FileText, Globe, Image as ImageIcon, ListChecks, LoaderCircle, Pencil, Search, Terminal, TriangleAlert, Wrench, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { delegateTask, lastTextLine, parseBlocks, parseInline, parseMarkdown, providerName, toolKind, toolSummary } from "./agentModel";
import type { AgentMessage, AgentProvider, AgentSession, InlinePart, ProviderKind, ProviderKindInfo, ToolKind, Transcript } from "./agentModel";
import type { AgentStore } from "./agentStore";
import { webUrl } from "./webLinks";
import { ProviderMark } from "./AgentChat";

const TOOL_ICON: Record<ToolKind, LucideIcon> = { shell: Terminal, read: FileText, edit: Pencil, search: Search, web: Globe, task: ListChecks, other: Wrench };

/** Code block header copy action (upstream: CodeWindowHeader.tsx). */
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = () => void navigator.clipboard?.writeText(text).then(() => {
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  }, () => {});
  const label = copied ? "Copied" : "Copy code";
  return (
    <button type="button" className="agent-code-copy lc-code-copy" aria-label={label} title={label} onClick={copy}>
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}

function Inline({ text }: { text: string }) {
  return <>{parseInline(text).map((part: InlinePart, i) => part.kind === "code" ? <code key={i}>{part.text}</code>
    : part.kind === "bold" ? <strong key={i}>{part.text}</strong>
    : part.kind === "link" ? <a key={i} className="agent-link" href={webUrl(part.url) ?? undefined} target="_blank" rel="noopener noreferrer">{part.text}</a>
    : <Fragment key={i}>{part.text.split(/(https?:\/\/[^\s<>]+[\w/=#-])/gi).map((token, j) => webUrl(token)
      ? <a key={j} className="agent-link" href={token} target="_blank" rel="noopener noreferrer">{token}</a> : token)}</Fragment>)}</>;
}

export const MessageRow = memo(function MessageRow({ message, streaming = false, providerKind = null, providerLabel }: {
  message: AgentMessage; streaming?: boolean; providerKind?: ProviderKind | null; providerLabel?: string;
}) {
  if (message.tool) return <ToolRow tool={message.tool} />;
  if (message.role === "user") {
    return (
      <div className="agent-msg user">
        <div className="agent-msg-bubble">
          {message.text && <p>{message.text}</p>}
          {message.attachments?.length ? (
            <ul className="agent-files sent" aria-label="Attachments">{message.attachments.map((a, i) => (
              <li key={i} className="agent-file">{a.kind === "image" ? <ImageIcon size={14} aria-hidden="true" /> : <FileIcon size={14} aria-hidden="true" />}<span title={a.name}>{a.name}</span></li>))}
            </ul>
          ) : null}
        </div>
      </div>
    );
  }
  return (
    <div className={`agent-msg assistant ${message.error ? "error" : ""} ${streaming ? "is-streaming" : ""}`.trim()} role={message.error ? "alert" : undefined}>
      {/* Author icon slot (upstream: Messages/MessageIcon.tsx) */}
      <span className="lc-msg-avatar" aria-hidden="true">
        {message.error ? <TriangleAlert size={14} /> : <ProviderMark kind={providerKind} label={providerLabel} />}
      </span>
      <div className="lc-msg-body">{parseBlocks(message.text).map((block, i) => block.kind === "code"
        ? <div key={i} className="agent-codeblock lc-codeblock" data-lang={block.lang || "text"}>
            <div className="lc-code-header">
              <span className="lc-code-lang">{block.lang || "text"}</span>
              <CopyButton text={block.text} />
            </div>
            <pre className="agent-code" tabIndex={0}><code>{block.text}</code></pre>
          </div>
        : parseMarkdown(block.text).map((md, j) => md.kind === "h" ? <h4 key={`${i}.${j}`} data-level={md.level}><Inline text={md.text} /></h4>
          : md.kind === "p" ? <p key={`${i}.${j}`}><Inline text={md.text} /></p>
          : md.kind === "ul" ? <ul key={`${i}.${j}`}>{md.items.map((item, k) => <li key={k}><Inline text={item} /></li>)}</ul>
          : <ol key={`${i}.${j}`}>{md.items.map((item, k) => <li key={k}><Inline text={item} /></li>)}</ol>))}</div>
    </div>
  );
});

type Tool = NonNullable<AgentMessage["tool"]>;
const toolOutput = (tool: Tool) => tool.output ?? (tool.state === "started" ? "Running..." : "No output.");
const StateIcon = ({ state }: { state: Tool["state"] }) => state === "started" ? <LoaderCircle size={13} className="spin" aria-label="Running" />
  : state === "done" ? <Check size={13} aria-label="Done" /> : <X size={13} aria-label="Failed" />;

/** A delegation to a sub-agent session: live state, the child's latest line while it runs, and the full result on demand. */
export function DelegationCard({ store, tool, childId, child, transcript, providers, providerKinds, onOpen }: {
  store: AgentStore; tool: Tool; childId: string; child: AgentSession | undefined; transcript: Transcript | undefined;
  providers: AgentProvider[]; providerKinds?: readonly ProviderKindInfo[]; onOpen: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const kind = providers.find((p) => p.id === child?.providerInstanceId)?.kind ?? null;
  const label = tool.name.replace(/^Sub-agent\s*·\s*/, "");
  const loaded = Boolean(transcript);
  // Events only feed transcripts that were opened, so a running child's transcript is loaded once.
  useEffect(() => { if (child && tool.state === "started" && !loaded) void store.open(child.id); }, [child?.id, tool.state, loaded, store]);
  const live = tool.state === "started" && transcript ? lastTextLine(transcript.messages) : "";
  return (
    <div className={`agent-delegate lc-delegate ${tool.state}`}>
      <div className="agent-delegate-head">
        <ProviderMark kind={kind} />
        <strong>Sub-agent</strong>
        <span className="agent-delegate-label" title={label}>{kind ? `${providerName(kind, providerKinds)} · ${label}` : label}</span>
        <span className="agent-tool-state"><StateIcon state={tool.state} /></span>
        <button type="button" className="agent-delegate-open" disabled={!child} aria-label={`Open sub-agent session ${label}`} onClick={() => onOpen(childId)}>
          Open<ArrowUpRight size={12} aria-hidden="true" />
        </button>
      </div>
      <p className="agent-delegate-task">{delegateTask(tool.input)}</p>
      {/* Hidden from assistive tech: it changes with every streamed line and would flood the conversation log. */}
      {live && <p className="agent-delegate-live" aria-hidden="true">{live}</p>}
      <button type="button" className="agent-delegate-more" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)}>
        <ChevronDown size={13} className="agent-chev" style={{ rotate: open ? "180deg" : undefined }} aria-hidden="true" />Result
      </button>
      <div id={panel} hidden={!open}>{open && <pre className="agent-code" tabIndex={0}><code>{toolOutput(tool)}</code></pre>}</div>
    </div>
  );
}

/** Disclosure tool row (upstream: Content/Parts/ArtifactRow.tsx, WorkspaceChanges.tsx). */
function ToolRow({ tool }: { tool: Tool }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const Icon = TOOL_ICON[toolKind(tool.name)];
  return (
    <div className={`agent-tool lc-tool-row ${tool.state}`}>
      <button type="button" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)}>
        <Icon size={14} aria-hidden="true" />
        <strong>{tool.name}</strong>
        <span className="agent-tool-input">{toolSummary(tool.input)}</span>
        <span className="agent-tool-state"><StateIcon state={tool.state} /></span>
        <ChevronDown size={13} className="agent-chev" style={{ rotate: open ? "180deg" : undefined }} aria-hidden="true" />
      </button>
      <div id={panel} hidden={!open}>
        {open && <pre className="agent-code" tabIndex={0}><code>{toolOutput(tool)}</code></pre>}
      </div>
    </div>
  );
}

/** The conversation timeline. */
export function Timeline({ store, sessionId, messages, running, lastRun, sessions, transcripts, providers, providerKinds, onOpen }: {
  store: AgentStore; sessionId?: string | null; messages: readonly AgentMessage[]; running: boolean; lastRun: Transcript["lastRun"];
  sessions: readonly AgentSession[]; transcripts: Readonly<Record<string, Transcript>>; providers: AgentProvider[]; providerKinds?: readonly ProviderKindInfo[]; onOpen: (id: string) => void;
}) {
  const last = messages.at(-1);
  const streamingId = running && last?.role === "assistant" && !last.error ? last.id : null;
  const activeSession = sessionId ? sessions.find((s) => s.id === sessionId) : undefined;
  const providerKind = activeSession ? providers.find((p) => p.id === activeSession.providerInstanceId)?.kind ?? null : null;
  return (
    <>
      {messages.map((m) => m.tool && m.childSessionId
        ? <DelegationCard key={m.id} store={store} tool={m.tool} childId={m.childSessionId} providers={providers} providerKinds={providerKinds} onOpen={onOpen}
            child={sessions.find((s) => s.id === m.childSessionId)} transcript={transcripts[m.childSessionId]} />
        : <MessageRow key={m.id} message={m} streaming={m.id === streamingId} providerKind={providerKind} />)}
      {running && (
        <div className="agent-working" role="status" aria-label="Working">
          <span className="agent-working-pill">
            <span className="agent-dots" aria-hidden="true"><i /><i /><i /></span>
            <span className="agent-working-text">Working...</span>
          </span>
        </div>
      )}
      {!running && lastRun && <p className="agent-muted">Done in {(lastRun.durationMs / 1000).toFixed(1)}s{lastRun.costUsd != null && ` · $${lastRun.costUsd.toFixed(4)}`}</p>}
    </>
  );
}
