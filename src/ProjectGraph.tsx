import { Activity as ActivityIcon, ArrowUpRight, GitFork, X } from "lucide-react";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ProviderMark } from "./AgentChat";
import { useModal } from "./AgentDialog";
import { providerName } from "./agentModel";
import type { AgentSession } from "./agentModel";
import type { AgentStore } from "./agentStore";
import { activityStatus, projectGraphLayout } from "./projectActivity";
import type { Activity, ActivityItem, ProjectActivityStore } from "./projectActivity";
import "./project-graph.css";

function useActivity<T>(store: ProjectActivityStore, id: string, select: (activity: Activity) => T) {
  const subscribe = useCallback((listener: () => void) => store.subscribe(id, listener), [store, id]);
  return useSyncExternalStore(subscribe, () => select(store.get(id)));
}

const ProjectNode = memo(function ProjectNode({ store, session, x, y, selected, root, provider, label, onSelect }: {
  store: ProjectActivityStore; session: AgentSession; x: number; y: number; selected: boolean; root: boolean;
  provider: string | null; label: string; onSelect: (id: string) => void;
}) {
  const status = useActivity(store, session.id, (activity) => activityStatus(activity, session.status));
  const now = useActivity(store, session.id, (activity) => activity.now);
  const title = session.title || (root ? "Orchestrator" : "Agent");
  const description = [label, session.model || "Default model"].join(" · ");
  return (
    <button className="project-graph-node" type="button" aria-pressed={selected} data-status={status}
      onClick={() => onSelect(session.id)} style={{ left: x, top: y }}>
      <ProviderMark kind={provider} label={label} />
      <span className="project-node-copy">
        <strong title={title}>{title}</strong>
        <span title={description}>{description}</span>
        <span className="project-node-status" title={now || status}>{status}{now && now !== "Working" && ` · ${now}`}</span>
      </span>
    </button>
  );
});

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });

const ActivityRow = memo(function ActivityRow({ item, childTitle, onSelect }: {
  item: ActivityItem; childTitle?: string; onSelect: (id: string) => void;
}) {
  const { childSessionId, time, kind, state } = item;
  const check = kind === "test" || kind === "build" || kind === "lint";
  const result = state === "started" ? "Running" : state === "error" ? (check ? "Failed" : "Error")
    : state === "done" ? (check ? "Passed" : "Done") : "";
  return (
    <li className="project-activity-row" data-kind={kind}>
      <div>
        <time dateTime={new Date(time).toISOString()}>{timeFormat.format(time)}</time>
        <strong>{item.label}</strong>
        {result && <span className="project-activity-result" data-state={state}>{result}</span>}
      </div>
      {childSessionId && childTitle && <button type="button" onClick={() => onSelect(childSessionId)}>{childTitle} <ArrowUpRight size={14} aria-hidden="true" /></button>}
      {item.detail && <pre>{item.detail}</pre>}
      {item.text && <pre>{item.text}</pre>}
      {item.output && <pre>{item.output}</pre>}
    </li>
  );
});

function ProjectFeed({ store, session, sessionTitles, onSelect }: {
  store: ProjectActivityStore; session: AgentSession; sessionTitles: ReadonlyMap<string, string>; onSelect: (id: string) => void;
}) {
  const { items, now } = useActivity(store, session.id, (activity) => activity);
  const list = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  useLayoutEffect(() => {
    if (following && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [items, following]);
  return (
    <section className="project-activity-feed" aria-label="Agent activity">
      <header>
        <div><h3><ActivityIcon size={16} aria-hidden="true" />Activity</h3>{now && <p>{now}</p>}</div>
        {!following && <button type="button" onClick={() => setFollowing(true)}>Jump to latest</button>}
      </header>
      <div className="project-activity-scroll" ref={list} tabIndex={0} role="region" aria-label="Activity history"
        onScroll={(event) => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
          setFollowing(scrollHeight - scrollTop - clientHeight < 16);
        }}>
        {items.length ? <ol>{items.map((item) => <ActivityRow key={item.id} item={item}
          childTitle={sessionTitles.get(item.childSessionId ?? "")} onSelect={onSelect} />)}</ol> : <p className="project-graph-empty"><ActivityIcon size={28} aria-hidden="true" />No activity yet.</p>}
      </div>
    </section>
  );
}

const NO_SESSIONS: readonly AgentSession[] = [];
const ProjectTree = memo(function ProjectTree({ sessions, store, providers, providerKinds, selectedId, onSelect }: {
  sessions: readonly AgentSession[]; store: ProjectActivityStore; selectedId: string; onSelect: (id: string) => void;
  providers: ReturnType<AgentStore["getSnapshot"]>["state"]["providers"];
  providerKinds: ReturnType<AgentStore["getSnapshot"]>["providerKinds"];
}) {
  const { root, nodes, edges, width, height } = useMemo(() => projectGraphLayout(sessions), [sessions]);
  const accounts = useMemo(() => new Map(providers.map((provider) => [provider.id, provider.kind])), [providers]);
  return (
    <>
      <div className="project-graph-canvas" aria-label="Agent graph" role="region" tabIndex={0}>
        <div className="project-graph-stage" style={{ width, height }}>
          <svg width={width} height={height} aria-hidden="true">
            <g transform="matrix(0 1 1 0 0 0)">{edges.map(({ id, path }) => <path key={id} d={path} />)}</g>
          </svg>
          {nodes.map(({ session, x, y }) => {
            const provider = accounts.get(session.providerInstanceId) ?? null;
            return <ProjectNode key={session.id} store={store} session={session} x={x} y={y} selected={session.id === selectedId}
              root={session === root} provider={provider} label={providerName(provider ?? "", providerKinds)} onSelect={onSelect} />;
          })}
        </div>
      </div>
      {!sessions.some((session) => session.parentSessionId) && <p className="project-graph-hint"><GitFork size={15} aria-hidden="true" />No sub-agents yet.</p>}
    </>
  );
});

export const ProjectGraph = memo(function ProjectGraph({ store, initialProjectId, onClose }: {
  store: AgentStore; initialProjectId: string; onClose: () => void;
}) {
  const modal = useModal(onClose);
  const [projectId, setProjectId] = useState(initialProjectId);
  const [selectedId, setSelectedId] = useState("");
  const { projects, providers } = useSyncExternalStore(store.subscribe, () => store.getSnapshot().state);
  const providerKinds = useSyncExternalStore(store.subscribe, () => store.getSnapshot().providerKinds);
  const project = projects.find(({ id }) => id === projectId) ?? projects[0];
  const sessions = project?.sessions ?? NO_SESSIONS;
  const selected = sessions.find(({ id }) => id === selectedId) ?? sessions.find(({ orchestrator }) => orchestrator)
    ?? sessions.find(({ parentSessionId }) => !parentSessionId) ?? sessions[0];
  const sessionTitles = useMemo(() => new Map(sessions.map(({ id, title }) => [id, title || "Agent"])), [sessions]);

  return (
    <dialog {...modal} className="project-graph-dialog" aria-label="Project activity">
      <header>
        <h2><GitFork size={19} aria-hidden="true" />Project activity</h2>
        {project && <select aria-label="Project" value={project.id} onChange={(event) => {
          setProjectId(event.target.value);
          setSelectedId("");
        }}>
          {projects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>}
        <button type="button" aria-label="Close" title="Close" onClick={onClose}><X size={18} aria-hidden="true" /></button>
      </header>
      {selected ? <div className="project-graph-content">
        <ProjectTree sessions={sessions} store={store.projectActivity} providers={providers} providerKinds={providerKinds}
          selectedId={selected.id} onSelect={setSelectedId} />
        <ProjectFeed key={selected.id} store={store.projectActivity} session={selected} sessionTitles={sessionTitles} onSelect={setSelectedId} />
      </div> : <p className="project-graph-empty"><GitFork size={28} aria-hidden="true" />{project ? "No agents yet." : "No projects yet."}</p>}
    </dialog>
  );
});
