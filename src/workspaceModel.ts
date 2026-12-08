import type { McpView, ClientRuntime } from "./model";

export interface WorkspaceEdge {
  mcpId: string;
  enabled: boolean;
  connected: boolean;
  removable: boolean;
  conflict: boolean;
  problem: string | null;
}
export interface WorkspaceClient {
  id: string;
  name: string;
  running: boolean;
  stateUnknown?: boolean;
  restartRequired: boolean;
  refreshRequired?: boolean;
  refresh?: ClientRuntime["refresh"];
  refreshMessage?: string;
  problem: string | null;
  edges: WorkspaceEdge[];
}
export interface WorkspaceGraph {
  clients: WorkspaceClient[];
}
export interface WorkspaceChange {
  clientId: string;
  mcpId: string;
  enabled: boolean;
  changed: boolean;
  message: string;
  runtime?: ClientRuntime;
}
export type GraphSelection = { kind: "mcp" | "client"; id: string };
export type GraphPoint = { x: number; y: number };
export type GraphViewport = GraphPoint & { scale: number };
export type NodePositions = Record<string, GraphPoint>;
export const GRAPH_POSITIONS_KEY = "xim3k-hub:graph-positions:v1";
export const nodeKey = (kind: "mcp" | "client", id: string) => `${kind}:${id}`;

export function connectionWritable(edge: WorkspaceEdge | undefined, client: WorkspaceClient, enabled: boolean) {
  return !client.problem && Boolean(edge) && !edge?.conflict && !edge?.problem && (enabled ? !edge?.connected : Boolean(edge?.removable));
}
export function parseNodePositions(raw: string | null): NodePositions {
  try {
    const parsed: unknown = JSON.parse(raw || "null");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).slice(0, 256).filter(([key, value]) =>
      /^(mcp|client):[a-z0-9-]{1,80}$/.test(key) && value && typeof value === "object" &&
      Number.isFinite(value.x) && Number.isFinite(value.y) && Math.abs(value.x) <= 10000 && Math.abs(value.y) <= 10000));
  } catch { return {}; }
}
export function graphBounds(points: GraphPoint[]) {
  if (!points.length) return { x: 0, y: 0, width: 920, height: 410 };
  const x = Math.min(...points.map((point) => point.x)) - 40;
  const y = Math.min(...points.map((point) => point.y)) - 50;
  return { x, y,
    width: Math.max(...points.map((point) => point.x + NODE_WIDTH)) - x + 40,
    height: Math.max(...points.map((point) => point.y + NODE_HEIGHT)) - y + 40 };
}

export const NODE_WIDTH = 216;
export const NODE_HEIGHT = 68;
export function graphLayout(sourceCount: number, clientCount: number) {
  const count = Math.max(sourceCount, clientCount, 1);
  const width = 920;
  const height = Math.max(410, count * 92 + 68);
  const points = (length: number, x: number) => Array.from({ length }, (_, index) => ({
    x, y: (height - (length - 1) * 92 - NODE_HEIGHT) / 2 + index * 92,
  }));
  return { width, height, sources: points(sourceCount, 60), clients: points(clientCount, width - NODE_WIDTH - 60) };
}
export function fitGraph(width: number, height: number, graph: { width: number; height: number; x?: number; y?: number }): GraphViewport {
  const scale = Math.max(0.01, Math.min(1.25, (width - 30) / graph.width, (height - 28) / graph.height));
  return { scale, x: (width - graph.width * scale) / 2 - (graph.x || 0) * scale, y: (height - graph.height * scale) / 2 - (graph.y || 0) * scale };
}
export function zoomGraph(current: GraphViewport, scale: number, anchor: GraphPoint): GraphViewport {
  const next = Math.max(0.01, Math.min(1.8, scale));
  return { scale: next,
    x: anchor.x - (anchor.x - current.x) * next / current.scale,
    y: anchor.y - (anchor.y - current.y) * next / current.scale };
}
export function connectionPath(from: GraphPoint, to: GraphPoint): string {
  const distance = Math.max(60, Math.abs(to.x - from.x) * 0.52);
  return `M ${from.x} ${from.y} C ${from.x + distance} ${from.y}, ${to.x - distance} ${to.y}, ${to.x} ${to.y}`;
}
export function edgeState(edge: WorkspaceEdge | undefined) {
  if (edge?.problem || edge?.conflict) return "attention";
  if (edge?.connected && !edge.removable) return "protected";
  if (edge?.connected) return "connected";
  if (edge?.enabled) return "missing";
  return "excluded";
}
export function workspaceSources(catalog: readonly McpView[]) {
  return catalog.filter((source) => source.installed);
}
export const WORKSPACE_HINT_KEY = "xim3k-hub:workspace-introduction:v1";
