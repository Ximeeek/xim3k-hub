import { clientRefreshLabel, clientRefreshPending } from "./clientRefresh";

export interface ConfigField {
  key: string;
  label: string;
  description: string;
  secret?: boolean;
  placeholder?: string;
  defaultValue?: string;
  options?: { value: string; label: string }[];
}
export interface SetupProfile {
  id: string;
  label: string;
  description: string;
  values: Record<string, string>;
  clear?: string[];
  fields: string[];
  required?: string[];
}
export interface SetupSpec {
  schemaVersion: number;
  title: string;
  description: string;
  fields: ConfigField[];
  profiles: SetupProfile[];
}
export interface McpView {
  id: string;
  name: string;
  repository: string;
  description: string;
  category: string;
  maturity?: "development";
  tags: string[];
  transport: string;
  installed: boolean;
  installedVersion?: string | null;
  installedCommit?: string | null;
  latestCommit?: string | null;
  updateAvailable: boolean;
  installedAt?: string | null;
  toolCount?: number | null;
  configFields: ConfigField[];
  setup?: SetupSpec | null;
  error?: string | null;
  previousCommit?: string | null;
  canRollback?: boolean;
  /** Missing means a GitHub-installed source. */
  source?: "github" | "system";
  systemStatus?: "ready" | "missing";
}
export interface Activity {
  id?: string;
  timestamp?: string | number;
  time?: string | number;
  at?: string | number;
  kind?: string;
  action?: string;
  message?: string;
  title?: string;
  mcpId?: string;
  level?: string;
  status?: string;
}
export interface Dashboard {
  catalog: McpView[];
  preferences: { autoUpdate: boolean };
  runtime: {
    ready: boolean;
    nodeVersion?: string | null;
    path?: string | null;
    appLocation?: string | null;
    dataDirectory?: string | null;
    operatingSystem?: string | null;
    architecture?: string | null;
    cpuThreads?: number | null;
    systemDrive?: string | null;
    systemDriveFreeBytes?: number | null;
  };
  activity: Activity[];
  busy: (string | { id: string; stage?: string; operationId?: string; cancellable?: boolean; cancelRequested?: boolean })[];
  lastChecked?: string | number | null;
}
export interface Progress {
  id: string;
  stage: string;
  message: string;
  percent?: number;
  operationId?: string;
  cancellable?: boolean;
  cancelRequested?: boolean;
}
export type Page =
  | "catalog"
  | "roblox"
  | "installed"
  | "updates"
  | "activity"
  | "agent"
  | "clients"
  | "workspace"
  | "settings";
export interface ClientRefreshPolicy {
  mode: "automatic" | "client-action" | "new-session" | "app-restart" | "manual";
  label: string;
  instructions: string;
}
export interface ClientRuntime {
  running: boolean;
  stateUnknown?: boolean;
  refreshRequired?: boolean;
  refresh?: ClientRefreshPolicy;
  /** Legacy alias for a verified full-app restart fallback. */
  restartRequired: boolean;
  canRestart: boolean;
  message: string;
  hosts: string[];
}
export interface AiClient {
  id: string;
  name: string;
  description: string;
  surfaces: string[];
  detected: boolean;
  evidence: string[];
  configPath: string;
  format: string;
  docsUrl: string;
  restartHint: string;
  added: string[];
  connected: string[];
  conflicts: string[];
  problem: string | null;
  canConnect: boolean;
  autoSyncEnabled?: boolean;
  excluded?: string[];
  undoAvailable: boolean;
  undoProblem?: string | null;
  disconnectAvailable?: boolean;
  disconnectProblem?: string | null;
  lastConnectedAt: number | null;
  runtime?: ClientRuntime;
}
export interface ClientScan {
  clients: AiClient[];
  installedCount: number;
}
export interface ClientConnectionResult {
  clientId: string;
  added: string[];
  unchanged: string[];
  conflicts: string[];
  backupPath: string | null;
  operationId: string | null;
  message: string;
  runtime?: ClientRuntime;
}
export function aiClientStatus(client: AiClient, installedCount: number) {
  if (client.problem) return { label: "Needs attention", tone: "warning" };
  if (client.runtime?.stateUnknown) return { label: "Status unknown", tone: "warning" };
  if (client.conflicts.length)
    return { label: "Name conflict", tone: "warning" };
  if ((client.connected.length || client.autoSyncEnabled) && clientRefreshPending(client.runtime))
    return client.runtime?.refresh?.mode === "automatic"
      ? { label: "Auto refresh", tone: "neutral" }
      : { label: clientRefreshLabel(client.runtime), tone: "warning" };
  if (!client.detected) return { label: "Not detected", tone: "muted" };
  if (!installedCount)
    return client.autoSyncEnabled
      ? { label: "Auto-connect on", tone: "success" }
      : { label: "Ready to connect", tone: "neutral" };
  if (client.autoSyncEnabled && !client.connected.length && !client.added.length)
    return { label: "No MCPs selected", tone: "neutral" };
  if (client.connected.length && !client.added.length)
    return { label: "Configured", tone: "success" };
  if (client.connected.length)
    return { label: "Partly configured", tone: "neutral" };
  return { label: "Ready to connect", tone: "neutral" };
}
export function sortAiClients(clients: AiClient[]) {
  return [...clients].sort(
    (a, b) =>
      Number(b.detected) - Number(a.detected) || a.name.localeCompare(b.name),
  );
}
export function clientConfigVscode(json: string): string {
  const value: unknown = JSON.parse(json);
  if (
    !value ||
    typeof value !== "object" ||
    !("mcpServers" in value) ||
    !value.mcpServers ||
    typeof value.mcpServers !== "object" ||
    Array.isArray(value.mcpServers)
  )
    throw new Error("The hub returned an unsupported MCP configuration.");
  const servers = Object.fromEntries(
    Object.entries(value.mcpServers).map(([name, server]) => {
      if (
        !server ||
        typeof server !== "object" ||
        !("command" in server) ||
        typeof server.command !== "string"
      )
        throw new Error("The hub returned a server without a launch command.");
      return [name, { ...server, type: "stdio" }];
    }),
  );
  return JSON.stringify({ servers }, null, 2);
}
export type Filter = "all" | "bounty" | "hacking";
export const CATALOG: McpView[] = [
  {
    id: "nvd",
    name: "National Vulnerability Database",
    repository: "https://github.com/Ximeeek/nvd-mcp",
    description: "Research NVD vulnerability records, CVEs, CPEs, and severity data with exact source references.",
    category: "hacking-mcp",
    tags: ["Vulnerabilities", "CVE", "NVD"],
    transport: "stdio",
    installed: false,
    updateAvailable: false,
    configFields: [],
  },
  {
    id: "githubadvisories",
    name: "GitHub Advisories",
    repository: "https://github.com/Ximeeek/githubadvisories-mcp",
    description: "Read public GitHub security advisories, affected packages, and original vulnerability references.",
    category: "hacking-mcp",
    tags: ["Vulnerabilities", "GHSA", "Packages"],
    transport: "stdio",
    installed: false,
    updateAvailable: false,
    configFields: [],
  },
  {
    id: "osvdev",
    name: "OSV.dev",
    repository: "https://github.com/Ximeeek/osvdev-mcp",
    description: "Search open-source vulnerabilities and query exact package versions, package URLs, and commits through OSV.",
    category: "hacking-mcp",
    tags: ["Vulnerabilities", "Open source", "Packages"],
    transport: "stdio",
    installed: false,
    updateAvailable: false,
    configFields: [],
  },
  {
    id: "stackoverflow",
    name: "Stack Overflow",
    repository: "https://github.com/Ximeeek/stackoverflow-mcp",
    description:
      "Research programming questions through attributed posts, answers, and code. In development; may not work as expected.",
    category: "hacking-mcp",
    maturity: "development",
    tags: ["Programming", "Research", "Q&A"],
    transport: "stdio",
    installed: false,
    updateAvailable: false,
    configFields: [],
  },
  {
    id: "unknowncheats",
    name: "UnknownCheats",
    repository: "https://github.com/Ximeeek/unknowcheats-mcp",
    description:
      "Go deeper into hacking research. Structured forum sources, persistent browser sessions, and an offline index.",
    category: "hacking-mcp",
    tags: ["Hacking", "Game security", "Forums"],
    transport: "stdio",
    installed: false,
    updateAvailable: false,
    configFields: [],
  },
  {
    id: "reddit",
    name: "Reddit",
    repository: "https://github.com/Ximeeek/reddit-hacking-mcp",
    description:
      "Follow the conversation. Curated security communities, deep archive search, and research with context.",
    category: "hacking-mcp",
    tags: ["Communities", "Security research", "Archives"],
    transport: "stdio",
    installed: false,
    updateAvailable: false,
    configFields: [],
  },
  {
    id: "bugbounty-forum",
    name: "bugbounty.forum",
    repository: "https://github.com/Ximeeek/bugbounty-forum-mcp",
    description:
      "Connect the dots across bug bounty discussions, original reports, and the people behind them.",
    category: "hacking-mcp",
    tags: ["Bug bounty", "Web security", "Forums"],
    transport: "stdio",
    installed: false,
    updateAvailable: false,
    configFields: [],
  },
  {
    id: "underc0de",
    name: "Underc0de",
    repository: "https://github.com/Ximeeek/underc0de-mcp",
    description:
      "Explore a different perspective. Live forum sources, exact citations, and Spanish-language security research.",
    category: "hacking-mcp",
    tags: ["Web security", "Spanish", "Forums"],
    transport: "stdio",
    installed: false,
    updateAvailable: false,
    configFields: [],
  },
  {
    id: "elhacker",
    name: "elhacker.net",
    repository: "https://github.com/Ximeeek/elhacker-mcp",
    description:
      "Find the original thread. Native search, exact messages, topic history, and references from elhacker.net.",
    category: "hacking-mcp",
    tags: ["Web security", "Spanish", "Forums"],
    transport: "stdio",
    installed: false,
    updateAvailable: false,
    configFields: [],
  },
  {
    id: "roblox-studio",
    name: "Roblox Studio",
    repository: "https://create.roblox.com/docs/studio/mcp",
    description:
      "Let your AI inspect and edit the places open in Roblox Studio, through the MCP server built into Studio.",
    category: "roblox-mcp",
    tags: ["Roblox", "Game development", "Studio"],
    transport: "stdio",
    source: "system",
    systemStatus: "missing",
    installed: false,
    updateAvailable: false,
    configFields: [],
  },
];
export const PREVIEW: Dashboard = {
  catalog: CATALOG,
  preferences: { autoUpdate: true },
  runtime: { ready: false },
  activity: [],
  busy: [],
};
const libraryCategory: Partial<Record<Page, string>> = {
  catalog: "hacking-mcp",
  roblox: "roblox-mcp",
};
/** The Hacking and Roblox library views each list only their own category. */
export function categoryCatalog(catalog: McpView[], page: Page): McpView[] {
  const category = libraryCategory[page];
  return category ? catalog.filter((m) => m.category === category) : catalog;
}
/** Built into another app: nothing to install, update, or remove. */
export const isSystemSource = (m: McpView) => m.source === "system";
export const systemStatusLabel = (m: McpView) =>
  m.installed ? "Detected" : "Roblox Studio not found";
export function selectCatalog(
  catalog: McpView[],
  page: Page,
  filter: Filter,
  query: string,
): McpView[] {
  const normalized = query.trim().toLocaleLowerCase();
  return categoryCatalog(catalog, page).filter((m) => {
    if (page === "installed" && !m.installed) return false;
    if (page === "updates" && (!m.installed || !m.updateAvailable))
      return false;
    if (
      filter === "bounty" &&
      !["bugbounty-forum", "underc0de", "elhacker", "reddit", "nvd", "githubadvisories", "osvdev"].includes(m.id)
    )
      return false;
    if (filter === "hacking" && !["unknowncheats", "reddit"].includes(m.id))
      return false;
    return (
      !normalized ||
      [m.name, m.description, m.repository, ...m.tags]
        .join(" ")
        .toLocaleLowerCase()
        .includes(normalized)
    );
  });
}
export function shortCommit(value?: string | null) {
  return value?.slice(0, 7) || "—";
}
export function envPrefix(id: string) {
  return (
    (
      {
        unknowncheats: "UC_",
        underc0de: "UNDERC0DE_",
        elhacker: "ELHACKER_",
        "bugbounty-forum": "BBF_",
        reddit: "REDDIT_",
        stackoverflow: "STACKOVERFLOW_",
        nvd: "NVD_",
        githubadvisories: "GITHUBADVISORIES_",
        osvdev: "OSVDEV_",
      } as Record<string, string>
    )[id] || ""
  );
}
export function allowedEnvKey(id: string, key: string) {
  return (
    key.length <= 128 &&
    /^[A-Z][A-Z0-9_]*$/.test(key) &&
    Boolean(envPrefix(id)) &&
    key.startsWith(envPrefix(id))
  );
}
export function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong. Please try again.";
}
export function isBusy(dashboard: Dashboard, id: string) {
  return dashboard.busy.some((item) =>
    typeof item === "string" ? item === id : item.id === id,
  );
}
export function niceDate(value?: string | number | null) {
  if (value == null) return "Not checked yet";
  const d = new Date(
    typeof value === "number" && value < 1e12 ? value * 1000 : value,
  );
  return Number.isNaN(d.valueOf())
    ? "Just now"
    : d.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}
export function clientConfigToml(json: string): string {
  const value: unknown = JSON.parse(json);
  if (
    !value ||
    typeof value !== "object" ||
    !("mcpServers" in value) ||
    !value.mcpServers ||
    typeof value.mcpServers !== "object"
  )
    throw new Error("The hub returned an unsupported MCP configuration.");
  return (
    Object.entries(value.mcpServers)
      .map(([id, server]: [string, unknown]) => {
        if (
          !server ||
          typeof server !== "object" ||
          !("command" in server) ||
          typeof server.command !== "string"
        )
          throw new Error(
            "The hub returned a server without a launch command.",
          );
        const target = `mcp_servers.${JSON.stringify(id)}`;
        const rows = [
          `[${target}]`,
          `command = ${JSON.stringify(server.command)}`,
        ];
        if ("args" in server) {
          if (
            !Array.isArray(server.args) ||
            !server.args.every((arg) => typeof arg === "string")
          )
            throw new Error("The hub returned invalid launch arguments.");
          rows.push(`args = ${JSON.stringify(server.args)}`);
        }
        if (
          "env" in server &&
          server.env &&
          typeof server.env === "object" &&
          Object.keys(server.env).length
        ) {
          rows.push("", `[${target}.env]`);
          for (const [key, entry] of Object.entries(server.env)) {
            if (typeof entry !== "string")
              throw new Error(
                "The hub returned a non-string environment value.",
              );
            rows.push(`${JSON.stringify(key)} = ${JSON.stringify(entry)}`);
          }
        }
        return rows.join("\n");
      })
      .join("\n\n") + "\n"
  );
}
