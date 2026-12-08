import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent, MouseEvent, PointerEvent } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { ArrowRight, Check, CircleHelp, Focus, GitBranch, Grip, LoaderCircle, Minus, MousePointer2, Plus, RefreshCw, RotateCcw, ShieldCheck, Unplug } from "lucide-react";
import { SourceLogo } from "./SourceLogo";
import { ClientMark } from "./ClientMark";
import type { McpView } from "./model";
import { summarizeMcpUsage } from "./mcpUsageModel";
import type { McpUsageSnapshot } from "./mcpUsageModel";
import { connectionPath, connectionWritable, edgeState, fitGraph, graphBounds, graphLayout, GRAPH_POSITIONS_KEY, NODE_HEIGHT, NODE_WIDTH, nodeKey, parseNodePositions, zoomGraph } from "./workspaceModel";
import type { GraphPoint, GraphSelection, GraphViewport, NodePositions, WorkspaceClient } from "./workspaceModel";
import { connectionKey } from "./workspaceStore";
import type { WorkspaceStore } from "./workspaceStore";
import "./workspace.css";

const native = isTauri();
type Props = { installed: McpView[]; usage?: McpUsageSnapshot; store: WorkspaceStore; onClients: () => void; onExplore: () => void };
type LinkDrag = { id: string; pointer: number; from: GraphPoint; to: GraphPoint; start: GraphPoint; clientId?: string };
type NodeDrag = { key: string; pointer: number; start: GraphPoint; position: GraphPoint; moved: boolean };
type Pan = { pointer: number; x: number; y: number; start: GraphViewport };
const moved = (a: GraphPoint, b: GraphPoint, threshold = 6) => Math.hypot(a.x - b.x, a.y - b.y) >= threshold;
const boundedPoint = (point: GraphPoint) => ({ x: Math.max(-10000, Math.min(10000, point.x)), y: Math.max(-10000, Math.min(10000, point.y)) });

export function WorkspaceGraph({ installed, usage, store, onClients, onExplore }: Props) {
  const { graph, loading, error, feedback, feedbackError, pending } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const pendingCount = Object.keys(pending).length;
  const [selection, setSelection] = useState<GraphSelection | null>(null);
  const [viewport, setViewport] = useState<GraphViewport>({ x: 0, y: 0, scale: 1 });
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [positions, setPositions] = useState<NodePositions>(() => {
    try { return parseNodePositions(localStorage.getItem(GRAPH_POSITIONS_KEY)); } catch { return {}; }
  });
  const [drag, setDrag] = useState<LinkDrag | null>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  const [panning, setPanning] = useState(false);
  const [movingNode, setMovingNode] = useState<string | null>(null);
  const [linkSource, setLinkSource] = useState<string | null>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const pan = useRef<Pan | null>(null);
  const nodeDrag = useRef<NodeDrag | null>(null);
  const handledPortDrag = useRef(false);
  const suppressNodeClick = useRef<string | null>(null);
  const fittedSize = useRef("");
  const dragging = useRef(false);
  const layout = useMemo(() => graphLayout(installed.length, graph.clients.length), [installed.length, graph.clients.length]);
  const sourcePosition = (id: string, index: number) => positions[nodeKey("mcp", id)] || layout.sources[index];
  const clientPosition = (id: string, index: number) => positions[nodeKey("client", id)] || layout.clients[index];
  const bounds = graphBounds([...installed.map((source, index) => sourcePosition(source.id, index)), ...graph.clients.map((client, index) => clientPosition(client.id, index))]);
  const scope = installed.map((source) => source.id).sort().join(",");
  const fit = () => setViewport(fitGraph(size.width, Math.max(100, size.height - 60), bounds));

  useEffect(() => {
    const check = () => { if (!document.hidden && !dragging.current) void store.refresh(); };
    window.addEventListener("focus", check);
    const timer = window.setInterval(check, 5000);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", check); };
  }, [store]);
  useEffect(() => { void store.refresh(); }, [scope, store]);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(element);
    const wheel = (event: WheelEvent) => {
      event.preventDefault(); event.stopPropagation();
      if (dragging.current) return;
      const rect = element.getBoundingClientRect();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1);
      setViewport((current) => zoomGraph(current, current.scale * Math.exp(-Math.max(-800, Math.min(800, delta)) * 0.002), { x: event.clientX - rect.left, y: event.clientY - rect.top }));
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => { observer.disconnect(); element.removeEventListener("wheel", wheel); };
  }, []);
  useEffect(() => {
    const key = `${size.width}:${size.height}`;
    if (fittedSize.current !== key && !loading && size.width && size.height) {
      fittedSize.current = key;
      setViewport(fitGraph(size.width, Math.max(100, size.height - 60), bounds));
    }
  }, [loading, size, bounds]);
  useEffect(() => {
    if (!selection) return;
    if (selection.kind === "mcp" && !installed.some((source) => source.id === selection.id) ||
      selection.kind === "client" && !graph.clients.some((client) => client.id === selection.id)) setSelection(null);
  }, [scope, graph.clients, selection, installed]);
  useEffect(() => {
    if (movingNode) return;
    try { localStorage.setItem(GRAPH_POSITIONS_KEY, JSON.stringify(positions)); } catch { /* Dragging still works when storage is unavailable. */ }
  }, [positions, movingNode]);

  const selectedSource = selection?.kind === "mcp" ? installed.find((source) => source.id === selection.id) : undefined;
  const selectedClient = selection?.kind === "client" ? graph.clients.find((client) => client.id === selection.id) : undefined;
  const point = (event: { clientX: number; clientY: number }): GraphPoint => {
    const rect = canvas.current!.getBoundingClientRect();
    return { x: (event.clientX - rect.left - viewport.x) / viewport.scale, y: (event.clientY - rect.top - viewport.y) / viewport.scale };
  };
  const screenPoint = (event: { clientX: number; clientY: number }) => ({ x: event.clientX, y: event.clientY });
  const startNode = (event: PointerEvent<HTMLButtonElement>, key: string, position: GraphPoint) => {
    if (event.button !== 0 || dragging.current) return;
    event.stopPropagation(); suppressNodeClick.current = null;
    event.currentTarget.setPointerCapture(event.pointerId);
    nodeDrag.current = { key, pointer: event.pointerId, start: screenPoint(event), position, moved: false };
    dragging.current = true;
  };
  const selectNode = (event: MouseEvent, kind: "mcp" | "client", id: string) => {
    if (event.detail !== 0 && suppressNodeClick.current === nodeKey(kind, id)) { suppressNodeClick.current = null; return; }
    setSelection({ kind, id }); setLinkSource(null);
  };
  const moveNodeWithKey = (event: KeyboardEvent, key: string, position: GraphPoint) => {
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    const step = event.shiftKey ? 48 : 16;
    setPositions((current) => ({ ...current, [key]: boundedPoint({ x: position.x + (event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0), y: position.y + (event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0) }) }));
  };
  const startLink = (event: PointerEvent<HTMLButtonElement>, index: number) => {
    if (event.button !== 0 || dragging.current || loading || error || !native) return;
    event.preventDefault(); event.stopPropagation(); handledPortDrag.current = false;
    event.currentTarget.setPointerCapture(event.pointerId);
    const id = installed[index].id, position = sourcePosition(id, index);
    setSelection({ kind: "mcp", id }); setLinkSource(id);
    setDrag({ id, pointer: event.pointerId, from: { x: position.x + NODE_WIDTH, y: position.y + NODE_HEIGHT / 2 }, to: point(event), start: screenPoint(event) });
    dragging.current = true;
  };
  const startUnlink = (event: PointerEvent<HTMLButtonElement>, client: WorkspaceClient, index: number) => {
    if (event.button !== 0 || dragging.current || linkSource || !selectedSource || !native || error || loading) return;
    const edge = client.edges.find((item) => item.mcpId === selectedSource.id);
    if (!edge?.connected || disconnectLocked(selectedSource.id) || !connectionWritable(edge, client, false)) return;
    event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId);
    const start = sourcePosition(selectedSource.id, installed.findIndex((source) => source.id === selectedSource.id)), end = clientPosition(client.id, index);
    setDrag({ id: selectedSource.id, clientId: client.id, pointer: event.pointerId, from: { x: start.x + NODE_WIDTH, y: start.y + NODE_HEIGHT / 2 }, to: { x: end.x, y: end.y + NODE_HEIGHT / 2 }, start: screenPoint(event) });
    dragging.current = true;
  };
  const cancelGesture = () => {
    if (drag && !drag.clientId) handledPortDrag.current = true;
    if (nodeDrag.current?.moved) {
      const { key, position } = nodeDrag.current;
      setPositions((current) => ({ ...current, [key]: position })); suppressNodeClick.current = key;
    }
    nodeDrag.current = null; pan.current = null; dragging.current = false;
    setMovingNode(null); setPanning(false); setDrag(null); setDropId(null); setLinkSource(null);
  };
  const stopPointer = (event: PointerEvent<HTMLDivElement>) => {
    if (drag?.pointer === event.pointerId) {
      const didMove = moved(drag.start, screenPoint(event), 10);
      if (drag.clientId) {
        const port = canvas.current?.querySelector<HTMLElement>(`[data-workspace-client="${drag.clientId}"] .workspace-port.input`);
        const rect = port?.getBoundingClientRect();
        const returned = rect && event.clientX >= rect.left - 8 && event.clientX <= rect.right + 8 && event.clientY >= rect.top - 8 && event.clientY <= rect.bottom + 8;
        if (didMove && !returned) store.change(drag.clientId, drag.id, false);
      } else if (didMove) {
        handledPortDrag.current = true;
        const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-workspace-client]");
        if (target?.dataset.workspaceClient) store.change(target.dataset.workspaceClient, drag.id, true);
      }
      if (didMove || drag.clientId) setLinkSource(null);
      setDrag(null); setDropId(null);
    }
    if (nodeDrag.current?.pointer === event.pointerId) {
      if (nodeDrag.current.moved) suppressNodeClick.current = nodeDrag.current.key;
      nodeDrag.current = null; setMovingNode(null);
    }
    pan.current = null; setPanning(false); dragging.current = false;
  };
  const zoom = (factor: number) => setViewport((current) => zoomGraph(current, current.scale * factor, { x: size.width / 2, y: size.height / 2 }));
  const connectedCount = graph.clients.reduce((sum, client) => sum + client.edges.filter((edge) => edge.connected).length, 0);
  const activityFor = (id: string) => {
    if (!usage || usage.status === "loading") return { summary: null, unknown: true, reason: "Checking MCP activity · disconnect locked" };
    if (usage.status !== "ready") return { summary: null, unknown: true, reason: "Activity unavailable · disconnect locked" };
    const entry = usage.entries.find((item) => item.id === id);
    if (!entry) return { summary: null, unknown: true, reason: "Activity unavailable · disconnect locked" };
    const summary = summarizeMcpUsage(entry);
    return { summary, unknown: summary.untracked, reason: summary.untracked ? "Activity unknown · disconnect locked" : "" };
  };
  const activeMcp = (id: string) => (activityFor(id).summary?.activeRequests ?? 0) > 0;
  const clientIsActive = (mcpId: string, clientId: string, clientName: string) =>
    activityFor(mcpId).summary?.active.some((client) => client.clientId === clientId || client.name === clientName) ?? false;
  const disconnectLocked = (id: string) => {
    const activity = activityFor(id);
    return activity.unknown || (activity.summary?.activeRequests ?? 0) > 0;
  };
  const activeClientNames = (id: string) => activityFor(id).summary?.active.map((client) => client.name) ?? [];
  const routeRow = (client: WorkspaceClient, source: McpView) => {
    const edge = client.edges.find((item) => item.mcpId === source.id), state = edgeState(edge);
    const connected = Boolean(edge?.connected), saving = connectionKey(client.id, source.id) in pending;
    const activity = activityFor(source.id), working = (activity.summary?.activeRequests ?? 0) > 0;
    const clientActive = clientIsActive(source.id, client.id, client.name);
    const locked = connected && (working || activity.unknown);
    const detail = saving ? "Saving…" : client.problem || edge?.problem || (locked && working ? clientActive ? `Active call · ${client.name}` : `MCP busy · ${activeClientNames(source.id).join(", ") || "another client"}` : locked ? activity.reason : state === "protected" ? "Edited outside the hub · protected" : state === "attention" ? "Existing entry · kept unchanged" : connected ? "Configured" : edge?.enabled ? "Missing · reconnect to repair" : "Not connected");
    return <div className={`workspace-route ${saving ? "is-saving" : ""}`} key={`${client.id}:${source.id}`}>
      <div><strong>{selectedSource ? client.name : source.name}</strong><span className={working && connected ? "route-active" : activity.unknown && connected ? "route-warning" : state === "attention" || state === "protected" ? "route-warning" : ""}>{detail}</span></div>
      <button className={`workspace-route-toggle ${connected ? "connected" : ""} ${locked && working ? "working" : ""}`} type="button" role="switch" aria-checked={connected} aria-label={`${source.name} to ${client.name}`} aria-busy={saving || (locked && working)}
        disabled={!native || loading || Boolean(error) || locked || !connectionWritable(edge, client, !connected)} title={locked ? detail : undefined} onClick={() => store.change(client.id, source.id, !connected)}><span /></button>
    </div>;
  };

  return <section className="workspace-page" aria-label="Connection graph">
    <div className="workspace-heading">
      <div><div className="eyebrow"><span /> YOUR TOOLS. YOUR CONNECTIONS.</div><h1>Personal workspace<span>.</span></h1><p>Shape how your MCPs connect to the AI you work with.</p></div>
      <button className="button light" onClick={onClients}>Manage AI clients<ArrowRight size={14} /></button>
    </div>
    <div className="workspace-graph-shell" aria-busy={pendingCount > 0}>
      <div className="workspace-graph-toolbar"><span><GitBranch size={14} />Connection map</span><div><span>{installed.length} MCPs</span><span>{graph.clients.length} clients</span><strong>{connectedCount} links</strong></div></div>
      <div className="workspace-graph-body">
        <div className={`workspace-canvas ${panning ? "is-panning" : ""} ${drag ? "is-linking" : ""} ${movingNode ? "is-moving-node" : ""}`} ref={canvas} aria-label="MCP connection canvas" tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.preventDefault(); cancelGesture(); return; }
            if (event.target !== event.currentTarget) return;
            if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
              event.preventDefault(); setViewport((current) => ({ ...current, x: current.x + (event.key === "ArrowLeft" ? 40 : event.key === "ArrowRight" ? -40 : 0), y: current.y + (event.key === "ArrowUp" ? 40 : event.key === "ArrowDown" ? -40 : 0) }));
            }
            if (event.key === "+" || event.key === "=") { event.preventDefault(); zoom(1.18); }
            if (event.key === "-") { event.preventDefault(); zoom(1 / 1.18); }
            if (event.key.toLowerCase() === "f") { event.preventDefault(); fit(); }
          }}
          onPointerDown={(event) => {
            if (event.button !== 0 || dragging.current || (event.target as Element).closest("button, .workspace-wire-hit")) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            pan.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, start: viewport }; dragging.current = true; setPanning(true);
          }}
          onPointerMove={(event) => {
            if (nodeDrag.current?.pointer === event.pointerId) {
              const current = nodeDrag.current;
              if (!current.moved && !moved(current.start, screenPoint(event))) return;
              current.moved = true; setMovingNode(current.key);
              setPositions((previous) => ({ ...previous, [current.key]: boundedPoint({ x: current.position.x + (event.clientX - current.start.x) / viewport.scale, y: current.position.y + (event.clientY - current.start.y) / viewport.scale }) }));
            } else if (drag?.pointer === event.pointerId) {
              setDrag({ ...drag, to: point(event) });
              if (!drag.clientId) setDropId(document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-workspace-client]")?.dataset.workspaceClient || null);
            } else if (pan.current?.pointer === event.pointerId) {
              const current = pan.current; setViewport({ ...current.start, x: current.start.x + event.clientX - current.x, y: current.start.y + event.clientY - current.y });
            }
          }} onPointerUp={stopPointer} onPointerCancel={cancelGesture} onLostPointerCapture={() => { if (dragging.current) cancelGesture(); }}>
          <div className="workspace-stage" style={{ width: layout.width, height: layout.height, transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})` }}>
            <svg className="workspace-wires" width={layout.width} height={layout.height}>
              {installed.flatMap((source, sourceIndex) => graph.clients.map((client, clientIndex) => {
                const edge = client.edges.find((item) => item.mcpId === source.id);
                if (!edge?.connected || drag?.clientId === client.id && drag.id === source.id) return null;
                const highlighted = selection?.id === source.id || selection?.id === client.id;
                const start = sourcePosition(source.id, sourceIndex), end = clientPosition(client.id, clientIndex);
                const path = connectionPath({ x: start.x + NODE_WIDTH, y: start.y + NODE_HEIGHT / 2 }, { x: end.x, y: end.y + NODE_HEIGHT / 2 });
                return <g key={`${source.id}:${client.id}`}><path aria-hidden="true" className={`workspace-wire ${highlighted ? "highlighted" : ""} ${selection && !highlighted ? "dimmed" : ""} ${!edge.removable ? "protected" : ""} ${connectionKey(client.id, source.id) in pending ? "pending" : ""} ${clientIsActive(source.id, client.id, client.name) ? "working" : ""}`} d={path} />
                  <path className="workspace-wire-hit" d={path} onPointerDown={(event) => { event.stopPropagation(); setSelection({ kind: "mcp", id: source.id }); setLinkSource(null); }}><title>{source.name} to {client.name}</title></path></g>;
              }))}
              {drag && <path aria-hidden="true" className={`workspace-wire preview ${drag.clientId ? "disconnecting" : ""}`} d={connectionPath(drag.from, drag.to)} />}
            </svg>
            {installed.map((source, index) => {
              const position = sourcePosition(source.id, index), key = nodeKey("mcp", source.id);
              const working = activeMcp(source.id);
              return <div className={`workspace-node source ${selection?.id === source.id ? "selected" : ""} ${movingNode === key ? "is-moving" : ""} ${working ? "is-working" : ""}`} key={source.id} style={{ left: position.x, top: position.y }} data-workspace-source={source.id}>
                <button className="workspace-node-main" onPointerDown={(event) => startNode(event, key, position)} onKeyDown={(event) => moveNodeWithKey(event, key, position)} onClick={(event) => selectNode(event, "mcp", source.id)} aria-pressed={selection?.id === source.id} aria-label={`Select ${source.name}`} title="Drag to move · Arrow keys when focused">
                  <SourceLogo id={source.id} /><span><strong>{source.name}</strong><small className={disconnectLocked(source.id) && !working ? "route-warning" : ""}>{working ? `In use · ${activeClientNames(source.id).join(", ") || "AI client"}` : disconnectLocked(source.id) ? activityFor(source.id).reason : `${graph.clients.filter((client) => client.edges.some((edge) => edge.mcpId === source.id && edge.connected)).length} connections`}</small></span>
                </button>
                <button className={`workspace-port output ${linkSource === source.id ? "armed" : ""}`} aria-label={`Link ${source.name} to a client`} disabled={Boolean(error) || loading || !native} onPointerDown={(event) => startLink(event, index)} onClick={(event) => {
                  if (handledPortDrag.current && event.detail !== 0) { handledPortDrag.current = false; return; }
                  handledPortDrag.current = false; setSelection({ kind: "mcp", id: source.id }); setLinkSource(source.id);
                }}><span /></button>
              </div>;
            })}
            {graph.clients.map((client, index) => {
              const position = clientPosition(client.id, index), key = nodeKey("client", client.id);
              const edge = selectedSource && client.edges.find((item) => item.mcpId === selectedSource.id);
              const detachable = !linkSource && edge?.connected && !disconnectLocked(selectedSource!.id) && connectionWritable(edge, client, false);
              return <div className={`workspace-node client ${selection?.id === client.id ? "selected" : ""} ${dropId === client.id ? "drop-target" : ""} ${movingNode === key ? "is-moving" : ""}`} key={client.id} style={{ left: position.x, top: position.y }} data-workspace-client={client.id}>
                <button className={`workspace-port input ${detachable ? "detachable" : ""}`} aria-label={detachable ? `Drag to disconnect ${selectedSource!.name} from ${client.name}` : `Connect selected MCP to ${client.name}`} title={detachable ? "Drag away to disconnect · Drop back or Esc to cancel" : "Connect selected MCP"}
                  disabled={(!linkSource && !detachable) || Boolean(error) || loading || !native} onPointerDown={(event) => startUnlink(event, client, index)} onClick={() => { if (linkSource) { store.change(client.id, linkSource, true); setLinkSource(null); } }}><span /></button>
                <button className="workspace-node-main" onPointerDown={(event) => startNode(event, key, position)} onKeyDown={(event) => moveNodeWithKey(event, key, position)} onClick={(event) => selectNode(event, "client", client.id)} aria-pressed={selection?.id === client.id} aria-label={`Select ${client.name}`} title="Drag to move · Arrow keys when focused">
                  <ClientMark id={client.id} running={client.running} name={client.name} /><span><strong>{client.name}</strong><small className={client.stateUnknown || client.refreshRequired || client.problem ? "route-warning" : ""}>{client.problem ? "Needs attention" : client.stateUnknown ? "Status unknown" : client.refreshRequired ? client.refresh?.label || "Refresh needed" : `${client.edges.filter((item) => item.connected).length} connections`}</small></span>
                </button>
              </div>;
            })}
          </div>
          {(loading || !installed.length || !graph.clients.length) && <div className="workspace-canvas-empty">
            <span className="workspace-empty-icon">{loading ? <LoaderCircle size={24} className="spin" /> : <GitBranch size={26} />}</span><strong>{loading ? "Mapping your workspace…" : !installed.length ? "Your next tool starts here." : "Give your tools a destination."}</strong>
            <p>{loading ? "Reading saved client connections." : !installed.length ? "Install an MCP to start shaping your workspace." : "Click Connect in AI clients. That client and its connections will appear here."}</p>
            {!loading && <button className="button dark" onClick={!installed.length ? onExplore : onClients}>{!installed.length ? "Explore MCPs" : "Open AI clients"}<ArrowRight size={13} /></button>}
          </div>}
          <div className="workspace-zoom" aria-label="Canvas controls">
            <button onClick={() => zoom(1 / 1.18)} aria-label="Zoom out"><Minus size={14} /></button><span aria-label="Zoom level">{Math.round(viewport.scale * 100)}%</span><button onClick={() => zoom(1.18)} aria-label="Zoom in"><Plus size={14} /></button><i />
            <button onClick={fit} aria-label="Fit graph"><Focus size={15} /></button><button onClick={() => {
              cancelGesture(); setPositions({});
              setViewport(fitGraph(size.width, Math.max(100, size.height - 60), graphBounds([...layout.sources, ...layout.clients])));
            }} aria-label="Reset graph layout" title="Reset node positions"><RotateCcw size={13} /></button>
          </div>
          {(linkSource || drag?.clientId) && <div className="workspace-link-hint" role="status">{drag?.clientId ? "Release away from the port to disconnect. Drop back or Esc to cancel." : "Choose an input port on an AI client. Esc to cancel."}</div>}
        </div>
        <aside className="workspace-inspector" aria-label="Connection details">
          {selectedSource || selectedClient ? <>
            <div className="workspace-inspector-heading">{selectedSource ? <SourceLogo id={selectedSource.id} /> : <ClientMark id={selectedClient!.id} />}<div><small>{selectedSource ? "MCP CONNECTIONS" : "CLIENT CONNECTIONS"}</small><h2>{selectedSource?.name || selectedClient?.name}</h2></div></div>
            <p>{selectedSource ? "Choose which connected AI clients receive this MCP. Drag a highlighted input port away to disconnect." : "Choose the MCPs available to this AI client."}</p>
            {selectedSource && <button className="workspace-connect-all" disabled={!native || Boolean(error || loading) || !graph.clients.some((client) => connectionWritable(client.edges.find((edge) => edge.mcpId === selectedSource.id), client, true))} onClick={() => { for (const client of graph.clients) store.change(client.id, selectedSource.id, true); }}><Plus size={12} />Connect to all clients</button>}
            {selectedClient && <div className="workspace-restart-note workspace-client-note" aria-live="polite"><RefreshCw size={14} /><p>{selectedClient.refreshRequired ? selectedClient.refreshMessage || selectedClient.refresh?.instructions || "Review the client's MCP refresh controls." : "Connections save in the background. MCP refresh behavior depends on the client."}<button onClick={onClients}>Review in AI clients<ArrowRight size={11} /></button></p></div>}
            {selectedSource && activeMcp(selectedSource.id) && <div className="workspace-active-note"><LoaderCircle size={13} className="spin" /><span>Active call · {activeClientNames(selectedSource.id).join(", ") || "AI client"}. Disconnecting existing routes is locked until the call finishes.</span></div>}
            {selectedSource && !activeMcp(selectedSource.id) && disconnectLocked(selectedSource.id) && <div className="workspace-active-note is-unknown"><CircleHelp size={13} /><span>{activityFor(selectedSource.id).reason}. Wait for the hub to confirm the MCP is idle.</span></div>}
            <div className="workspace-route-list">{selectedSource ? graph.clients.map((client) => routeRow(client, selectedSource)) : installed.map((source) => routeRow(selectedClient!, source))}</div>
            {!graph.clients.length && <p>No clients connected yet. Add one from AI clients.</p>}
          </> : <div className="workspace-inspector-intro"><span><MousePointer2 size={21} /></span><h2>A workspace that fits you.</h2><p>Select a tool or client to shape its connections.</p><div><Grip size={15} /><p>Drag nodes to arrange them. Drag a tool’s output port to connect it.</p></div><div><Unplug size={15} /><p>Select an MCP, then drag a highlighted client port away to disconnect.</p></div><div><ShieldCheck size={15} /><p>Other settings and edited entries stay protected.</p></div></div>}
          <div className="workspace-inspector-foot"><CircleHelp size={13} /><p>{pendingCount ? "Changes are saving in the background. You can keep editing or switch tabs." : "Lines show saved configuration. They do not indicate active MCP calls."}</p></div>
        </aside>
      </div>
      <div className={`workspace-feedback ${error || feedbackError ? "is-error" : ""}`} role="status" aria-live="polite"><span>{error || (pendingCount ? `Saving ${pendingCount} connection${pendingCount === 1 ? "" : "s"} in the background…` : feedback) || "New installs join your connected clients automatically. Your exclusions are remembered."}</span>{error ? <button onClick={() => void store.refresh()}><RefreshCw size={12} />Retry scan</button> : pendingCount ? <LoaderCircle size={12} className="spin" /> : !feedbackError && <Check size={12} />}</div>
    </div>
    <div className="workspace-page-foot"><span><ShieldCheck size={13} />Only hub-managed connections are changed.</span><span>Drag nodes to move · Drag background to pan · Scroll to zoom · F to fit</span></div>
  </section>;
}
