import { useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ArrowRight, Check, CircleHelp, Focus, GitBranch, Grip, LoaderCircle, Minus, MousePointer2, Plus, RefreshCw, ShieldCheck, Unplug } from "lucide-react";
import { SourceLogo } from "./SourceLogo";
import { ClientMark } from "./ClientMark";
import { errorText } from "./model";
import type { McpView } from "./model";
import { connectionPath, edgeState, fitGraph, graphLayout, NODE_HEIGHT, NODE_WIDTH, zoomGraph } from "./workspaceModel";
import type { GraphPoint, GraphSelection, GraphViewport, WorkspaceChange, WorkspaceClient, WorkspaceEdge, WorkspaceGraph as GraphData } from "./workspaceModel";
import "./workspace.css";

const native = isTauri();
type Props = { installed: McpView[]; notify: (message: string, error?: boolean) => void; onClients: () => void; onExplore: () => void };
type Drag = { id: string; pointer: number; from: GraphPoint; to: GraphPoint };
type Pan = { pointer: number; x: number; y: number; start: GraphViewport };

function writable(edge: WorkspaceEdge | undefined, client: WorkspaceClient, enabled: boolean) {
  return !client.problem && Boolean(edge) && !edge?.conflict && !edge?.problem && (enabled ? !edge?.connected : Boolean(edge?.removable));
}

export function WorkspaceGraph({ installed, notify, onClients, onExplore }: Props) {
  const [graph, setGraph] = useState<GraphData>({ clients: [] });
  const [loading, setLoading] = useState(native);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [working, setWorking] = useState<string | null>(null);
  const [selection, setSelection] = useState<GraphSelection | null>(null);
  const [viewport, setViewport] = useState<GraphViewport>({ x: 0, y: 0, scale: 1 });
  const [size, setSize] = useState({ width: 800, height: 500 });
  const [drag, setDrag] = useState<Drag | null>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const writing = useRef(false);
  const scanning = useRef<Promise<void> | null>(null);
  const alive = useRef(true);
  const request = useRef(0);
  const pan = useRef<Pan | null>(null);
  const handledPortDrag = useRef(false);
  const [panning, setPanning] = useState(false);
  const [linkSource, setLinkSource] = useState<string | null>(null);
  const layout = useMemo(() => graphLayout(installed.length, graph.clients.length), [installed.length, graph.clients.length]);
  const scope = installed.map((source) => source.id).sort().join(",");

  const refresh = async (quiet = false) => {
    if (!native || (quiet && writing.current)) return;
    if (scanning.current) {
      if (quiet) return;
      await scanning.current;
      if (!alive.current) return;
    }
    const token = ++request.current;
    const flight = (async () => { try {
      const next = await invoke<GraphData>("get_workspace_graph");
      if (!alive.current || token !== request.current) return;
      setGraph(next);
      setError("");
    } catch (failure) {
      if (alive.current && token === request.current) setError(errorText(failure));
    } finally {
      if (alive.current && token === request.current) setLoading(false);
    } })();
    scanning.current = flight;
    try { await flight; } finally { if (scanning.current === flight) scanning.current = null; }
  };
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;
  useEffect(() => {
    alive.current = true;
    const check = () => { if (!document.hidden) void latestRefresh.current(true); };
    window.addEventListener("focus", check);
    const timer = window.setInterval(check, 5000);
    return () => { alive.current = false; ++request.current; window.clearInterval(timer); window.removeEventListener("focus", check); };
  }, []);
  useEffect(() => { void latestRefresh.current(); }, [scope]);
  useEffect(() => {
    if (!canvas.current) return;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(canvas.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { setViewport(fitGraph(size.width, size.height, layout)); }, [layout, size]);
  useEffect(() => {
    if (!selection) return;
    if (selection.kind === "mcp" && !installed.some((source) => source.id === selection.id) ||
      selection.kind === "client" && !graph.clients.some((client) => client.id === selection.id)) setSelection(null);
  }, [scope, graph.clients, selection, installed]);

  const change = async (client: WorkspaceClient, sourceId: string, enabled: boolean) => {
    if (!native || writing.current || loading || error) return;
    const edge = client.edges.find((item) => item.mcpId === sourceId);
    if (!writable(edge, client, enabled)) return;
    writing.current = true;
    ++request.current;
    setWorking(`${client.id}:${sourceId}`);
    setFeedback("");
    try {
      const result = await invoke<WorkspaceChange>("set_workspace_connection", { clientId: client.id, mcpId: sourceId, enabled });
      notify(result.message);
      if (alive.current) setFeedback(result.message);
    } catch (failure) {
      const message = errorText(failure);
      notify(message, true);
      if (alive.current) setFeedback(message);
    } finally {
      // Read back the authoritative config. No optimistic checkmarks or edges.
      await refresh();
      writing.current = false;
      if (alive.current) setWorking(null);
    }
  };
  const connectAll = async (sourceId: string) => {
    if (!native || writing.current || loading || error) return;
    const targets = graph.clients.filter((client) => writable(client.edges.find((edge) => edge.mcpId === sourceId), client, true));
    if (!targets.length) return;
    writing.current = true;
    ++request.current;
    setWorking(`all:${sourceId}`);
    let completed = 0;
    const failed: string[] = [];
    try {
      for (const client of targets) {
        try {
          await invoke<WorkspaceChange>("set_workspace_connection", { clientId: client.id, mcpId: sourceId, enabled: true });
          ++completed;
        } catch { failed.push(client.name); }
      }
      const message = failed.length
        ? `${completed} connections saved. Check AI clients for: ${failed.join(", ")}.`
        : `${completed} connections saved. Running AI clients may need a restart.`;
      notify(message, Boolean(failed.length));
      if (alive.current) setFeedback(message);
    } finally {
      await refresh();
      writing.current = false;
      if (alive.current) setWorking(null);
    }
  };
  const point = (event: { clientX: number; clientY: number }): GraphPoint => {
    const bounds = canvas.current!.getBoundingClientRect();
    return { x: (event.clientX - bounds.left - viewport.x) / viewport.scale, y: (event.clientY - bounds.top - viewport.y) / viewport.scale };
  };
  const startLink = (event: PointerEvent<HTMLButtonElement>, index: number) => {
    if (working || error || !native) return;
    event.preventDefault(); event.stopPropagation();
    handledPortDrag.current = false;
    event.currentTarget.setPointerCapture(event.pointerId);
    const id = installed[index].id;
    const position = layout.sources[index];
    const from = { x: position.x + NODE_WIDTH, y: position.y + NODE_HEIGHT / 2 };
    setSelection({ kind: "mcp", id });
    setLinkSource(id);
    setDrag({ id, pointer: event.pointerId, from, to: point(event) });
  };
  const stopPointer = (event: PointerEvent<HTMLDivElement>) => {
    if (drag?.pointer === event.pointerId) {
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-workspace-client]");
      const client = graph.clients.find((item) => item.id === target?.dataset.workspaceClient);
      if (client) { handledPortDrag.current = true; void change(client, drag.id, true); setLinkSource(null); }
      setDrag(null); setDropId(null);
    }
    pan.current = null; setPanning(false);
  };
  const zoom = (factor: number) => setViewport((current) => zoomGraph(current, current.scale * factor, { x: size.width / 2, y: size.height / 2 }));
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      setViewport((current) => zoomGraph(current, current.scale * Math.exp(-event.deltaY * 0.002), { x: event.clientX - rect.left, y: event.clientY - rect.top }));
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, []);

  const selectedSource = selection?.kind === "mcp" ? installed.find((source) => source.id === selection.id) : undefined;
  const selectedClient = selection?.kind === "client" ? graph.clients.find((client) => client.id === selection.id) : undefined;
  const connectedCount = graph.clients.reduce((sum, client) => sum + client.edges.filter((edge) => edge.connected).length, 0);
  const routeRow = (client: WorkspaceClient, source: McpView) => {
    const edge = client.edges.find((item) => item.mcpId === source.id);
    const state = edgeState(edge);
    const connected = Boolean(edge?.connected);
    const pending = working === `${client.id}:${source.id}` || working === `all:${source.id}`;
    const disabled = !native || loading || Boolean(working || error) || !writable(edge, client, !connected);
    const detail = client.problem || edge?.problem || (state === "protected" ? "Edited outside the hub · protected" : state === "attention" ? "Existing entry · kept unchanged" : connected ? "Configured" : edge?.enabled ? "Missing · reconnect to repair" : "Not connected");
    return <div className="workspace-route" key={`${client.id}:${source.id}`}>
      <div><strong>{selectedSource ? client.name : source.name}</strong><span className={state === "attention" || state === "protected" ? "route-warning" : ""}>{detail}</span></div>
      <button className={`workspace-route-toggle ${connected ? "connected" : ""}`} type="button"
        role="switch" aria-checked={connected} aria-label={`${source.name} to ${client.name}`}
        disabled={disabled} onClick={() => void change(client, source.id, !connected)}>
        {pending ? <LoaderCircle size={13} className="spin" /> : <span />}
      </button>
    </div>;
  };

  return <section className="workspace-page" aria-label="Connection graph">
    <div className="workspace-heading">
      <div><div className="eyebrow"><span /> YOUR TOOLS. YOUR CONNECTIONS.</div><h1>Personal workspace<span>.</span></h1><p>Shape how your MCPs connect to the AI you work with.</p></div>
      <button className="button light" onClick={onClients}>Manage AI clients<ArrowRight size={14} /></button>
    </div>
    <div className="workspace-graph-shell" aria-busy={Boolean(working)}>
      <div className="workspace-graph-toolbar"><span><GitBranch size={14} />Connection map</span><div><span>{installed.length} MCPs</span><span>{graph.clients.length} clients</span><strong>{connectedCount} links</strong></div></div>
      <div className="workspace-graph-body">
        <div className={`workspace-canvas ${panning ? "is-panning" : ""} ${drag ? "is-linking" : ""}`} ref={canvas}
          aria-label="MCP connection canvas" tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === "Escape") { setDrag(null); setDropId(null); setLinkSource(null); return; }
            if (event.target !== event.currentTarget) return;
            if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
              event.preventDefault();
              setViewport((current) => ({ ...current, x: current.x + (event.key === "ArrowLeft" ? 40 : event.key === "ArrowRight" ? -40 : 0), y: current.y + (event.key === "ArrowUp" ? 40 : event.key === "ArrowDown" ? -40 : 0) }));
            }
            if (event.key === "+" || event.key === "=") { event.preventDefault(); zoom(1.18); }
            if (event.key === "-") { event.preventDefault(); zoom(1 / 1.18); }
            if (event.key.toLowerCase() === "f") setViewport(fitGraph(size.width, size.height, layout));
          }}
          onPointerDown={(event) => {
            if (event.button !== 0 || (event.target as Element).closest("button")) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            pan.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, start: viewport };
            setPanning(true);
          }}
          onPointerMove={(event) => {
            if (drag?.pointer === event.pointerId) {
              setDrag({ ...drag, to: point(event) });
              setDropId(document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-workspace-client]")?.dataset.workspaceClient || null);
            } else if (pan.current?.pointer === event.pointerId) {
              const current = pan.current;
              setViewport({ ...current.start, x: current.start.x + event.clientX - current.x, y: current.start.y + event.clientY - current.y });
            }
          }} onPointerUp={stopPointer} onPointerCancel={() => { setDrag(null); setDropId(null); pan.current = null; setPanning(false); }}>
          <div className="workspace-stage" style={{ width: layout.width, height: layout.height, transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})` }}>
            <span className="workspace-column-label" style={{ left: 60, top: 18 }}>INSTALLED MCPS</span>
            <span className="workspace-column-label" style={{ left: layout.width - NODE_WIDTH - 60, top: 18 }}>CONNECTED AI CLIENTS</span>
            <svg className="workspace-wires" width={layout.width} height={layout.height} aria-hidden="true">
              {installed.flatMap((source, sourceIndex) => graph.clients.map((client, clientIndex) => {
                const edge = client.edges.find((item) => item.mcpId === source.id);
                if (!edge?.connected) return null;
                const highlighted = selection?.id === source.id || selection?.id === client.id;
                const start = layout.sources[sourceIndex], end = layout.clients[clientIndex];
                return <path key={`${source.id}:${client.id}`} className={`workspace-wire ${highlighted ? "highlighted" : ""} ${selection && !highlighted ? "dimmed" : ""} ${!edge.removable ? "protected" : ""}`}
                  d={connectionPath({ x: start.x + NODE_WIDTH, y: start.y + NODE_HEIGHT / 2 }, { x: end.x, y: end.y + NODE_HEIGHT / 2 })} />;
              }))}
              {drag && <path className="workspace-wire preview" d={connectionPath(drag.from, drag.to)} />}
            </svg>
            {installed.map((source, index) => <div className={`workspace-node source ${selection?.id === source.id ? "selected" : ""}`} key={source.id}
              style={{ left: layout.sources[index].x, top: layout.sources[index].y }} data-workspace-source={source.id}>
              <button className="workspace-node-main" onClick={() => { setSelection({ kind: "mcp", id: source.id }); setLinkSource(null); }} aria-pressed={selection?.id === source.id} aria-label={`Select ${source.name}`}>
                <SourceLogo id={source.id} /><span><strong>{source.name}</strong><small>{graph.clients.filter((client) => client.edges.some((edge) => edge.mcpId === source.id && edge.connected)).length} connections</small></span>
              </button>
              <button className={`workspace-port output ${linkSource === source.id ? "armed" : ""}`} aria-label={`Link ${source.name} to a client`} disabled={Boolean(working || error) || !native}
                onPointerDown={(event) => startLink(event, index)} onClick={(event) => {
                  if (handledPortDrag.current && event.detail !== 0) { handledPortDrag.current = false; return; }
                  handledPortDrag.current = false;
                  setSelection({ kind: "mcp", id: source.id }); setLinkSource(source.id);
                }}><span /></button>
            </div>)}
            {graph.clients.map((client, index) => <div className={`workspace-node client ${selection?.id === client.id ? "selected" : ""} ${dropId === client.id ? "drop-target" : ""}`} key={client.id}
              style={{ left: layout.clients[index].x, top: layout.clients[index].y }} data-workspace-client={client.id}>
              <button className="workspace-port input" aria-label={`Connect selected MCP to ${client.name}`} disabled={!linkSource || Boolean(working || error) || !native}
                onClick={() => { if (linkSource) void change(client, linkSource, true); setLinkSource(null); }}><span /></button>
              <button className="workspace-node-main" onClick={() => { setSelection({ kind: "client", id: client.id }); setLinkSource(null); }} aria-pressed={selection?.id === client.id} aria-label={`Select ${client.name}`}>
                <ClientMark id={client.id} running={client.running} name={client.name} /><span><strong>{client.name}</strong><small className={client.restartRequired || client.problem ? "route-warning" : ""}>{client.problem ? "Needs attention" : client.restartRequired ? "Restart required" : `${client.edges.filter((edge) => edge.connected).length} connections`}</small></span>
              </button>
            </div>)}
          </div>
          {(loading || !installed.length || !graph.clients.length) && <div className="workspace-canvas-empty">
            <span className="workspace-empty-icon">{loading ? <LoaderCircle size={24} className="spin" /> : <GitBranch size={26} />}</span>
            <strong>{loading ? "Mapping your workspace…" : !installed.length ? "Your next tool starts here." : "Give your tools a destination."}</strong>
            <p>{loading ? "Reading saved client connections." : !installed.length ? "Install an MCP to start shaping your workspace." : "Click Connect in AI clients. That client and its connections will appear here."}</p>
            {!loading && <button className="button dark" onClick={!installed.length ? onExplore : onClients}>{!installed.length ? "Explore MCPs" : "Open AI clients"}<ArrowRight size={13} /></button>}
          </div>}
          <div className="workspace-zoom" aria-label="Canvas controls">
            <button onClick={() => zoom(1 / 1.18)} aria-label="Zoom out"><Minus size={14} /></button><span aria-label="Zoom level">{Math.round(viewport.scale * 100)}%</span>
            <button onClick={() => zoom(1.18)} aria-label="Zoom in"><Plus size={14} /></button><i />
            <button onClick={() => setViewport(fitGraph(size.width, size.height, layout))} aria-label="Fit graph"><Focus size={15} /></button>
          </div>
          {linkSource && <div className="workspace-link-hint" role="status">Choose an input port on an AI client. Esc to cancel.</div>}
        </div>
        <aside className="workspace-inspector" aria-label="Connection details">
          {selectedSource || selectedClient ? <>
            <div className="workspace-inspector-heading">{selectedSource ? <SourceLogo id={selectedSource.id} /> : <ClientMark id={selectedClient!.id} />}<div><small>{selectedSource ? "MCP CONNECTIONS" : "CLIENT CONNECTIONS"}</small><h2>{selectedSource?.name || selectedClient?.name}</h2></div></div>
            <p>{selectedSource ? "Choose which connected AI clients receive this MCP." : "Choose the MCPs available to this AI client."}</p>
            {selectedSource && <button className="workspace-connect-all" disabled={Boolean(working || error || loading) || !graph.clients.some((client) => writable(client.edges.find((edge) => edge.mcpId === selectedSource.id), client, true))}
              onClick={() => void connectAll(selectedSource.id)}><Plus size={12} />Connect to all clients</button>}
            {selectedClient?.restartRequired && <div className="workspace-restart-note"><RefreshCw size={14} /><p>Restart this AI client to apply connection changes.<button onClick={onClients}>Review in AI clients<ArrowRight size={11} /></button></p></div>}
            <div className="workspace-route-list">{selectedSource ? graph.clients.map((client) => routeRow(client, selectedSource)) : installed.map((source) => routeRow(selectedClient!, source))}</div>
            {!graph.clients.length && <p>No clients connected yet. Add one from AI clients.</p>}
          </> : <div className="workspace-inspector-intro"><span><MousePointer2 size={21} /></span><h2>A workspace that fits you.</h2><p>Select a tool or client to shape its connections.</p><div><Grip size={15} /><p>Drag a tool’s output port to an AI client to connect it.</p></div><div><Unplug size={15} /><p>Use the switches here to remove a connection.</p></div><div><ShieldCheck size={15} /><p>Other settings and edited entries stay protected.</p></div></div>}
          <div className="workspace-inspector-foot"><CircleHelp size={13} /><p>Lines show saved configuration. They do not indicate active MCP calls.</p></div>
        </aside>
      </div>
      <div className={`workspace-feedback ${error ? "is-error" : ""}`} role="status" aria-live="polite"><span>{error || feedback || (working ? "Saving your connection…" : "New installs join your connected clients automatically. Your exclusions are remembered.")}</span>{error && <button onClick={() => void refresh()}><RefreshCw size={12} />Retry scan</button>}{!error && !working && <Check size={12} />}</div>
    </div>
    <div className="workspace-page-foot"><span><ShieldCheck size={13} />Only hub-managed connections are changed.</span><span>Drag to pan · Ctrl + scroll to zoom · F to fit</span></div>
  </section>;
}
