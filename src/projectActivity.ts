import type { AgentEnvelope, AgentEvent, AgentSession, AgentStatus } from "./agentModel";
import { connectionPath, NODE_HEIGHT, NODE_WIDTH } from "./workspaceModel";

export const ACTIVITY_ITEM_LIMIT = 500;
export const ACTIVITY_TEXT_LIMIT = 4096;

type ToolKind = "edit" | "create" | "read" | "search" | "command" | "test" | "build" | "lint" | "web" | "delegate" | "tool";
type ToolEvent = Extract<AgentEvent, { kind: "tool" }>;
type ActivityStatus = "idle" | "working" | "done" | "error";
export type ActivityItem = {
  id: string;
  time: number;
  kind: "thinking" | "text" | "error" | ToolKind;
  label: string;
  detail?: string;
  text?: string;
  output?: string;
  state?: ToolEvent["state"];
  childSessionId?: string;
};

export type Activity = {
  status?: ActivityStatus;
  now: string;
  items: readonly ActivityItem[];
  run: number;
  sequence: number;
};

const EMPTY: Activity = { now: "", items: [], run: 0, sequence: 0 };
const head = (value: string) => value.length > ACTIVITY_TEXT_LIMIT ? value.slice(0, ACTIVITY_TEXT_LIMIT - 1) + "…" : value;
const tail = (value: string) => value.length > ACTIVITY_TEXT_LIMIT ? "…" + value.slice(1 - ACTIVITY_TEXT_LIMIT) : value;
const fields = (value: unknown) => (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
const string = (...values: unknown[]) => values.find((value): value is string => typeof value === "string" && value.length > 0) ?? "";
const names = (name: string, pattern: RegExp) => pattern.test(name.trim());

function commandKind(command: string): "test" | "build" | "lint" | "command" {
  const segments = command.toLowerCase().split(/&&|\|\||[;|\n]/);
  for (const [kind, pattern] of [
    ["test", /^(?:(?:npm|pnpm|yarn|bun|cargo|uv|go|dotnet|make|just|gradle|mvn|\.\/gradlew)(?:\s+(?:run|exec))*\s+(?:test|check)(?:\b|:)|(?:vitest|jest|pytest|playwright\s+test|python\s+-m\s+(?:pytest|unittest))\b)/],
    ["lint", /^(?:(?:npm|pnpm|yarn|bun|make|just)(?:\s+run)?\s+lint\b|cargo\s+(?:clippy|fmt)\b|eslint\b|ruff\s+check\b)/],
    ["build", /^(?:(?:npm|pnpm|yarn|bun|cargo|go|dotnet|make|just|gradle|\.\/gradlew)(?:\s+run)?\s+build\b|mvn\s+(?:package|compile)\b|(?:tsc|vite\s+build|cmake)\b)/],
  ] as const) {
    if (segments.some((segment) => pattern.test(segment.trim().replace(/^(?:(?:[\w]+=[^\s]+|npx|pnpm exec)\s+)+/, "")))) return kind;
  }
  return "command";
}

export function classifyTool(event: ToolEvent): Omit<ActivityItem, "id" | "time" | "state" | "output"> {
  const { name, input, toolUseId } = event;
  const args = fields(input);
  const tool = name.split("__").at(-1) ?? name;
  const childSessionId = event.childSessionId || (toolUseId.startsWith("delegate-") ? toolUseId.slice(9) : undefined);
  const command = head(string(args.command, args.cmd, args.command_line));
  const location = Array.isArray(args.locations) ? fields(args.locations[0]) : {};
  const path = head(string(args.file_path, args.filePath, args.path, args.target_file, location.path));
  const creates = names(tool, /^(write|write_file|create|create_file|notebookwrite)$/i);
  if (childSessionId || names(tool, /^(delegate|delegate_task|spawn_agent|agent|task)$/i)) {
    return { kind: "delegate", label: "Delegate to agent", detail: head(string(args.title, args.description, args.task, args.prompt, input)), childSessionId };
  }
  if (names(tool, /^(web.?search|web.?fetch|browse|browser.*|fetch|search_web|open_url)$/i)) {
    return { kind: "web", label: "Use web", detail: head(string(args.query, args.url, args.search_term)) };
  }
  if (command || names(tool, /^(bash|shell|terminal|exec_command|run_command|commandExecution|command_execution|powershell|execute|terminal_run)$/i)) {
    const detail = command || head(string(input));
    const kind = commandKind(detail);
    const labels = { test: "Run tests", build: "Build", lint: "Check lint", command: "Run command" };
    return { kind, label: labels[kind], detail };
  }
  if (creates || names(tool, /^(edit|edit_file|multi.?edit|replace|str_replace|apply.?patch|file.?change|notebookedit)$/i)) {
    const changes = Array.isArray(args.changes) ? args.changes.slice(0, 40).map(fields) : [];
    const edits = Array.isArray(args.edits) ? args.edits.slice(0, 40).map(fields) : [args];
    const patch = head(string(args.patch, args.diff, args.patch_text, args.patchText, input));
    const paths = changes.map((change) => head(string(change.path))).filter(Boolean);
    const patchPaths = Array.from(patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm), (match) => match[1]);
    const created = creates || (changes.length > 0 && changes.every((change) => /^(add|create)$/i.test(string(change.kind, fields(change.kind).type))))
      || (patchPaths.length > 0 && !/^\*\*\* (?:Update|Delete) File:/m.test(patch));
    const replacements = edits.flatMap((edit) => {
      const before = head(string(edit.old_string, edit.oldText, edit.old_text, edit.old));
      const after = head(string(edit.new_string, edit.newText, edit.new_text, edit.new));
      return [...(before ? before.split("\n").map((line) => "- " + line) : []),
        ...(after ? after.split("\n").map((line) => "+ " + line) : [])];
    });
    const text = patch || changes.map((change) => head(string(change.diff, change.patch))).filter(Boolean).join("\n")
      || replacements.join("\n") || string(args.content);
    return { kind: created ? "create" : "edit", label: created ? "Create file" : "Edit file",
      detail: path || head([...paths, ...patchPaths].join("\n")), text: head(text) };
  }
  if (names(tool, /^(read|read_file|view_file|open_file|ls|list_files|list_directory)$/i)) {
    return { kind: "read", label: "Read files", detail: path || head(string(input)) };
  }
  if (names(tool, /^(glob|grep|search|rg|find|search_files|file_search|code_search|ripgrep)$/i)) {
    return { kind: "search", label: "Search files", detail: head([string(args.pattern, args.query), path].filter(Boolean).join(" · ")) };
  }
  const detail = path || head(string(args.query, args.description, input));
  return { kind: "tool", label: head(name) || "Tool call", detail };
}

const liveLabels = { thinking: "Thinking", text: "Responding" } as const;

function lastMatching(items: readonly ActivityItem[], match: (item: ActivityItem) => boolean) {
  for (let index = items.length - 1; index >= 0; index--) {
    if (match(items[index])) return index;
  }
  return -1;
}

export function reduceActivity(activity: Activity = EMPTY, event: AgentEvent, time: number): Activity {
  switch (event.kind) {
    case "status": {
      if (event.status === "running") {
        return activity.status === "working" ? activity : { ...activity, status: "working", now: "Working", run: activity.run + 1 };
      }
      const status = event.status === "idle" && activity.status === "done" ? "done" : event.status;
      return status === activity.status ? activity : { ...activity, status, now: "" };
    }
    case "done":
      return { ...activity, status: "done", now: "" };
    case "exited":
      return activity.status === "working" ? { ...activity, status: "idle", now: "" } : activity;
    case "session":
    case "usage":
    case "context":
    case "tokens":
    case "retrying":
      return activity;
  }

  const run = activity.status === "working" || event.kind === "error" || (event.kind === "tool" && event.state !== "started")
    ? activity.run : activity.run + 1;
  const sequence = activity.sequence + 1;
  const toolKey = event.kind === "tool" && event.toolUseId.startsWith("delegate-") ? "delegation" : run;
  const id = event.kind === "error" ? `error:${sequence}` : event.kind === "tool" ? `${toolKey}:tool:${event.toolUseId}`
    : `${run}:${event.kind}:${event.messageId}`;
  const index = lastMatching(activity.items, (item) => item.id === id);
  const previous = activity.items[index];
  let item: ActivityItem;
  let status: ActivityStatus = event.kind === "error" ? "error" : "working";
  let now: string;
  if (event.kind === "tool") {
    const info = event.state !== "started" && event.input == null && previous
      ? previous : classifyTool(event);
    item = { ...info, id, time: previous?.time ?? time, state: event.state,
      childSessionId: info.childSessionId ?? previous?.childSessionId,
      output: event.output == null ? previous?.output : tail(event.output) };
    if (event.state !== "started") status = activity.status ?? "working";
    const active = event.state === "started" ? item : activity.items[lastMatching(activity.items,
      (entry) => (entry.id.startsWith(`${run}:tool:`) || entry.childSessionId !== undefined) && entry.id !== id && entry.state === "started")];
    now = active ? [active.label, active.detail?.split("\n", 1)[0]].filter(Boolean).join(" · ") : "Working";
  } else {
    now = event.kind === "error" ? "" : liveLabels[event.kind];
    item = { id, time: previous?.time ?? time, kind: event.kind, label: now || "Error",
      text: event.kind === "error" ? head(event.message) : tail((previous?.text ?? "") + event.delta) };
  }
  const items = index < 0 ? [...activity.items.slice(1 - ACTIVITY_ITEM_LIMIT), item] : activity.items.slice();
  if (index >= 0) items[index] = item;
  return { items, now: status === "working" ? now : "", status, run, sequence };
}

export function activityStatus(activity: Activity, sessionStatus: AgentStatus): ActivityStatus {
  return activity.status ?? (sessionStatus === "running" ? "working" : sessionStatus);
}

type ScheduleFrame = (flush: () => void) => void;

export class ProjectActivityStore {
  private sessions = new Set<string>();
  private pending = new Map<string, Activity>();
  private snapshots = new Map<string, Activity>();
  private listeners = new Map<string, Set<() => void>>();
  private scheduled = false;

  constructor(private schedule: ScheduleFrame = (flush) => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(flush);
    else queueMicrotask(flush);
  }) {}

  get = (id: string) => this.snapshots.get(id) ?? EMPTY;

  subscribe = (id: string, listener: () => void) => {
    const listeners = this.listeners.get(id) ?? new Set();
    listeners.add(listener);
    this.listeners.set(id, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(id);
    };
  };

  syncSessions(ids: Iterable<string>) {
    const next = new Set(ids);
    for (const id of this.sessions) {
      if (next.has(id)) continue;
      this.pending.delete(id);
      if (this.snapshots.delete(id)) this.listeners.get(id)?.forEach((listener) => listener());
    }
    this.sessions = next;
  }

  receive({ sessionId, event }: AgentEnvelope, time = Date.now()) {
    // Events can precede the tree refresh that first reveals a child.
    const current = this.pending.get(sessionId) ?? this.get(sessionId);
    const next = reduceActivity(current, event, time);
    if (next === current) return;
    this.pending.set(sessionId, next);
    if (this.scheduled) return;
    this.scheduled = true;
    this.schedule(() => {
      const batch = this.pending;
      this.pending = new Map();
      this.scheduled = false;
      for (const [id, snapshot] of batch) this.snapshots.set(id, snapshot);
      for (const id of batch.keys()) this.listeners.get(id)?.forEach((listener) => listener());
    });
  }
}

export function projectGraphLayout(sessions: readonly AgentSession[]) {
  const root = sessions.find((session) => session.orchestrator) ?? sessions.find((session) => !session.parentSessionId) ?? sessions[0];
  const children = new Map<string, AgentSession[]>();
  for (const session of sessions) {
    if (!session.parentSessionId) continue;
    const siblings = children.get(session.parentSessionId) ?? [];
    siblings.push(session);
    children.set(session.parentSessionId, siblings);
  }
  const rows: AgentSession[][] = [];
  const depths = new Map<string, number>();
  const addTree = (start: AgentSession, depth: number) => {
    const queue = [{ session: start, depth }];
    for (let i = 0; i < queue.length; i++) {
      const entry = queue[i];
      if (depths.has(entry.session.id)) continue;
      depths.set(entry.session.id, entry.depth);
      (rows[entry.depth] ??= []).push(entry.session);
      for (const child of children.get(entry.session.id) ?? []) queue.push({ session: child, depth: entry.depth + 1 });
    }
  };
  if (root) addTree(root, 0);
  const ids = new Set(sessions.map(({ id }) => id));
  for (const session of sessions) {
    if (!session.parentSessionId || !ids.has(session.parentSessionId)) addTree(session, 1);
  }
  for (const session of sessions) addTree(session, 1);

  const column = NODE_WIDTH + 24;
  const row = NODE_HEIGHT + 48;
  const width = rows.reduce((max, items) => Math.max(max, items.length * column + 24), 0);
  const nodes = rows.flatMap((items, depth) => items.map((session, index) => ({
    session, x: (width - items.length * column) / 2 + 12 + index * column, y: 16 + depth * row,
  })));
  const positions = new Map(nodes.map((node) => [node.session.id, node]));
  const edges = nodes.flatMap(({ session, x, y }) => {
    const parent = positions.get(session.parentSessionId ?? "");
    if (!parent || depths.get(parent.session.id)! >= depths.get(session.id)!) return [];
    // The connection map draws horizontal curves. Transpose the coordinates for a top-down tree.
    return [{ id: session.id, path: connectionPath(
      { x: parent.y + NODE_HEIGHT, y: parent.x + NODE_WIDTH / 2 }, { x: y, y: x + NODE_WIDTH / 2 },
    ) }];
  });
  return { root, nodes, edges, width, height: rows.length * row - 16 };
}
