import { projectOf } from "./agentModel";
import type { AgentStore } from "./agentStore";
import { STANDALONE_PROJECT_ID, type LibreChatBridge } from "./librechatBridge";

function routeSegment(value: string) {
  try { return decodeURIComponent(value); }
  catch { return ""; }
}

export function chatSessionId(location?: Pick<Location, "pathname" | "search">) {
  const path = location?.pathname ?? "";
  const query = new URLSearchParams(location?.search);
  const chat = /^\/librechat\/c\/([^/]+)\/?$/.exec(path)?.[1];
  const raw = chat ? routeSegment(chat) : query.get("conversation");
  return raw && raw !== "new" ? raw : "";
}

export async function settingsProjectId(store: AgentStore, bridge: LibreChatBridge | null, location?: Pick<Location, "pathname" | "search" | "origin">) {
  const path = location?.pathname ?? "";
  const query = new URLSearchParams(location?.search);
  const sessionId = chatSessionId(location);
  const project = sessionId && projectOf(store.getSnapshot().state, sessionId);
  if (project) return project.id === STANDALONE_PROJECT_ID ? "" : project.id;

  const routeId = /^\/librechat\/projects\/([^/]+)\/?$/.exec(path)?.[1];
  const id = routeId ? routeSegment(routeId) : query.get("projectId");
  if (!id || !bridge || !location) return "";

  const response = await bridge.request(new Request(new URL("/api/projects/" + encodeURIComponent(id), location.origin)));
  if (!response.ok) return "";
  const { lastConversationId, description } = await response.json();
  const state = store.getSnapshot().state;
  const byPath = state.projects.filter((entry) => entry.path === description);
  return projectOf(state, lastConversationId)?.id ?? (byPath.length === 1 ? byPath[0].id : "");
}
