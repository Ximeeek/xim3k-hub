import { describe, expect, it } from "vitest";
import { edgeState, fitGraph, graphBounds, graphLayout, parseNodePositions, zoomGraph } from "./workspaceModel";

describe("workspace graph", () => {
  it("keeps every node inside the graph, including a large client collection", () => {
    for (const [sources, clients] of [[0, 0], [6, 2], [1, 18], [24, 3]]) {
      const layout = graphLayout(sources, clients);
      for (const point of [...layout.sources, ...layout.clients]) {
        expect(point.x).toBeGreaterThanOrEqual(0);
        expect(point.y).toBeGreaterThanOrEqual(0);
        expect(point.x + 216).toBeLessThanOrEqual(layout.width);
        expect(point.y + 68).toBeLessThanOrEqual(layout.height);
      }
      const fitted = fitGraph(720, 450, layout);
      expect(fitted.x).toBeGreaterThanOrEqual(0);
      expect(fitted.y).toBeGreaterThanOrEqual(0);
    }
  });
  it("preserves the world point under the pointer while zooming", () => {
    const start = { x: 25, y: 60, scale: 0.6 };
    const anchor = { x: 420, y: 240 };
    const next = zoomGraph(start, 0.9, anchor);
    expect((anchor.x - next.x) / next.scale).toBeCloseTo((anchor.x - start.x) / start.scale);
    expect((anchor.y - next.y) / next.scale).toBeCloseTo((anchor.y - start.y) / start.scale);
    expect(zoomGraph(start, 10, anchor).scale).toBe(1.8);
  });
  it("never presents a modified connection as safely removable", () => {
    const connected = { mcpId: "test", enabled: true, connected: true, removable: false, conflict: false, problem: null };
    expect(edgeState(connected)).toBe("protected");
    expect(edgeState({ ...connected, removable: true })).toBe("connected");
    expect(edgeState({ ...connected, conflict: true })).toBe("attention");
    expect(edgeState(undefined)).toBe("excluded");
  });
  it("fits freely moved nodes, including negative coordinates", () => {
    const points = [{ x: -800, y: -350 }, { x: 1200, y: 900 }];
    const viewport = fitGraph(800, 500, graphBounds(points));
    for (const point of points) {
      expect(viewport.x + point.x * viewport.scale).toBeGreaterThanOrEqual(0);
      expect(viewport.y + point.y * viewport.scale).toBeGreaterThanOrEqual(0);
      expect(viewport.x + (point.x + 216) * viewport.scale).toBeLessThanOrEqual(800);
      expect(viewport.y + (point.y + 68) * viewport.scale).toBeLessThanOrEqual(500);
    }
  });
  it("ignores malformed, unbounded and unexpected stored node positions", () => {
    expect(parseNodePositions("broken")).toEqual({});
    expect(parseNodePositions(JSON.stringify({
      "mcp:reddit": { x: 17, y: -25 }, "client:codex": { x: 10001, y: 0 },
      "client:cursor": { x: "12", y: 0 }, "__proto__": { x: 0, y: 0 },
    }))).toEqual({ "mcp:reddit": { x: 17, y: -25 } });
  });
  it("can fit both extremes of the allowed layout at a small canvas size", () => {
    const viewport = fitGraph(500, 340, graphBounds([{ x: -10000, y: -10000 }, { x: 10000, y: 10000 }]));
    expect(viewport.x - 10000 * viewport.scale).toBeGreaterThanOrEqual(0);
    expect(viewport.y - 10000 * viewport.scale).toBeGreaterThanOrEqual(0);
    expect(viewport.x + 10216 * viewport.scale).toBeLessThanOrEqual(500);
    expect(viewport.y + 10068 * viewport.scale).toBeLessThanOrEqual(340);
  });
});
