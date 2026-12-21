import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CSSProperties, ReactNode } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowDown,
  ArrowRight,
  ArrowUpRight,
  Bot,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FolderCheck,
  Github,
  GitBranch,
  Grid2X2,
  History,
  Info,
  Layers3,
  LoaderCircle,
  Moon,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  SquarePen,
  Sun,
  Terminal,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import {
  CATALOG,
  PREVIEW,
  allowedEnvKey,
  categoryCatalog,
  envPrefix,
  errorText,
  isBusy,
  isSystemSource,
  niceDate,
  selectCatalog,
  shortCommit,
  systemStatusLabel,
} from "./model";
import type { Dashboard, Filter, McpView, Page, Progress } from "./model";
import { Connections } from "./Clients";
import { displayLocalPath } from "./privacy";
import { Titlebar } from "./Titlebar";
import { beginOperation, cancellationToken, installProgress, operationLabel } from "./operations";
import type { McpAction } from "./operations";
import { useAppearance } from "./appearance";
import { AppearanceSettings } from "./AppearanceSettings";
import type { AppearanceProps } from "./AppearanceSettings";
import { ProgressBar } from "./ProgressBar";
import { SourceLogo } from "./SourceLogo";
import { Select } from "./Select";
import { applySetupProfile, selectedSetupProfile, setupError } from "./setupModel";
import "./mcp-setup.css";
import { AppUpdateBanner, AppUpdateNotice, AppUpdateScheduler, AppUpdateSettings, useAppUpdates } from "./AppUpdates";
import type { AppUpdates } from "./AppUpdates";
import { APP_VERSION } from "./version";
import { McpUsage, useMcpUsage } from "./McpUsage";
import type { McpUsageSnapshot } from "./mcpUsageModel";
import { searchShortcut } from "./selectNavigation";
import { StartupScreen } from "./StartupScreen";
import "./transfer-controls.css";
import { WorkspaceGraph } from "./WorkspaceGraph";
import { WorkspaceStore } from "./workspaceStore";
import { Agent } from "./Agent";
import { LibreChatFrame } from "./LibreChatFrame";
import { createLibreChatBridge, type LibreChatBridge } from "./librechatBridge";
import { AgentStore } from "./agentStore";
import type { AgentEnvelope, ProviderUsage } from "./agentModel";
import type { WorkspaceChange, WorkspaceGraph as WorkspaceGraphData } from "./workspaceModel";
import { WorkspaceIntroduction, dismissWorkspaceIntroduction } from "./WorkspaceIntroduction";
import { ReportBug } from "./ReportBug";
import {
  BrandMark,
  COLLAPSED_WIDTH,
  EASING,
  HUB_SIDEBAR_WIDTH,
  MOBILE_DRAWER_ID,
  MobileDrawerScrim,
  OpenSidebarButton,
  SidebarToggleButton,
  TRANSITION_MS,
  useSidebarController,
} from "./LibreChatShell";

const native = isTauri();
const shortcutLabel = searchShortcut(navigator.platform);
const pageTitles: Record<Page, string> = {
  catalog: "Discover",
  roblox: "Roblox MCPs",
  installed: "Your library",
  updates: "Updates",
  activity: "Activity",
  agent: "Agent",
  clients: "AI clients",
  workspace: "Personal workspace",
  settings: "Settings",
};
const sourceNotes: Record<string, { heading: string; items: string[] }> = {
  nvd: {
    heading: "Trace a CVE to its NVD record.",
    items: [
      "Research vulnerability records, CPE matches, and severity with source citations.",
      "Public research is keyless. An optional NIST NVD key increases the quota for API tools only.",
      "Choose automatic, HTTP, installed-browser, or existing local-helper access after installation.",
    ],
  },
  githubadvisories: {
    heading: "Read the advisory behind the dependency.",
    items: [
      "Research public GitHub advisory HTML, affected packages, and exact GHSA records.",
      "No GitHub account, token, or API key is required.",
      "Automatic recovery can prepare a local helper on Windows during research; discovery stays offline.",
    ],
  },
  osvdev: {
    heading: "Match the package, version, or commit.",
    items: [
      "Search OSV.dev HTML and use the official API for exact package-version, package-URL, and commit queries.",
      "No account or API key is required. Results retain aliases, source references, and coverage.",
      "Choose automatic, HTTP, or existing-helper access. Helper setup happens only when research needs it.",
    ],
  },
  unknowncheats: {
    heading: "A deeper view of the forum.",
    items: [
      "Research public threads and follow exact post citations.",
      "Reuse a persistent browser session when the forum requires one.",
      "Search saved content locally, with explicit coverage.",
    ],
  },
  reddit: {
    heading: "The context behind the conversation.",
    items: [
      "Research curated hacking and security communities.",
      "Search public archives and your own imported local archive.",
      "Read posts, comments, and author context with source references.",
    ],
  },
  "bugbounty-forum": {
    heading: "Every discussion has a source.",
    items: [
      "Search public posts and comments on bugbounty.forum.",
      "Read bounded reply trees and exact contributions.",
      "Follow author context, references, and original publication dates.",
    ],
  },
  underc0de: {
    heading: "More sources. More perspective.",
    items: [
      "Read the public forum through its API or native HTML transport.",
      "Explore topics and bounded title searches with citations.",
      "Keep evidence, omissions, and transport provenance together.",
    ],
  },
  elhacker: {
    heading: "Find the message that matters.",
    items: [
      "Use native forum search and browse public boards.",
      "Read exact messages with their original dates and context.",
      "Extract inert links and code references for further research.",
    ],
  },
  "roblox-studio": {
    heading: "Your AI, inside Roblox Studio.",
    items: [
      "Inspect and edit the places open in Roblox Studio.",
      "Runs through Studio's own built-in launcher. Nothing is downloaded.",
      "Saving never publishes. Publishing stays in Studio.",
    ],
  },
  stackoverflow: {
    heading: "A working answer starts with a source.",
    items: [
      "Search public Stack Overflow questions and original answers.",
      "Read accepted answers, comments, tags, and linked context.",
      "In development. Some tools or access methods may not work as expected.",
    ],
  },
};

function IconButton({
  icon: Icon,
  label,
  onClick,
  disabled = false,
  className = "",
}: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      className={`icon-btn ${className}`}
      title={label}
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
    >
      <Icon size={17} />
    </button>
  );
}
// Native dialogs make the rest of the document inert, regardless of z-index.
function NotificationLayer({ children }: { children: ReactNode }) {
  const [host] = useState(() => document.createElement("div"));
  useLayoutEffect(() => {
    const place = () => {
      const target = Array.from(document.querySelectorAll("dialog:modal")).at(-1) ?? document.body;
      if (host.parentNode !== target) target.append(host);
    };
    place();
    const observer = new MutationObserver(place);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });
    return () => { observer.disconnect(); host.remove(); };
  }, [host]);
  return createPortal(children, host);
}

function Modal({
  children,
  title,
  onClose,
  wide = false,
}: {
  children: ReactNode;
  title: string;
  onClose: () => void;
  wide?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  return (
    <dialog
      className={`modal ${wide ? "wide" : ""}`}
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-content">
        <div className="modal-heading">
          <h2>{title}</h2>
          <IconButton icon={X} label="Close dialog" onClick={onClose} />
        </div>
        {children}
      </div>
    </dialog>
  );
}

export default function App() {
  const { appearance, setAppearance } = useAppearance();
  const appUpdates = useAppUpdates();
  const sidebar = useSidebarController("xim3k-hub:sidebar-expanded:v1");
  const [newChatSignal, setNewChatSignal] = useState(0);
  const [dashboard, setDashboard] = useState<Dashboard>(PREVIEW);
  const [page, setPage] = useState<Page>("catalog");
  useLayoutEffect(() => {
    if (page !== "agent") return;
    document.documentElement.dataset.gui = "librechat";
    return () => { delete document.documentElement.dataset.gui; };
  }, [page]);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(native);
  const [startupError, setStartupError] = useState("");
  const workspaceReady = useRef(!native);
  const [refreshing, setRefreshing] = useState(false);
  const [operations, setOperations] = useState<Record<string, McpAction>>({});
  const activeOperations = useRef(new Set<string>());
  const connectionWarnings = useRef(new Set<string>());
  const dashboardRequest = useRef(0);
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  const [cancelling, setCancelling] = useState<Record<string, string>>({});
  const cancelRequests = useRef(new Set<string>());
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(
    null,
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [setupQueue, setSetupQueue] = useState<string[]>([]);
  const [detailsTab, setDetailsTab] = useState<"overview" | "configure">("overview");
  const [modal, setModal] = useState<"connect" | "guide" | null>(null);
  const [connectId, setConnectId] = useState<string | undefined>();
  const [confirm, setConfirm] = useState<{
    id: string;
    action: "uninstall_mcp" | "rollback_mcp";
  } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const hubPage = useRef<Page>("catalog");
  const installed = dashboard.catalog.filter((m) => m.installed);
  const updates = installed.filter((m) => m.updateAvailable);
  const ordered = useMemo(
    () =>
      [...dashboard.catalog].sort(
        (a, b) =>
          CATALOG.findIndex((c) => c.id === a.id) -
          CATALOG.findIndex((c) => c.id === b.id),
      ),
    [dashboard.catalog],
  );
  const filtered = selectCatalog(ordered, page, filter, query);
  const hackingCount = categoryCatalog(dashboard.catalog, "catalog").length;
  const robloxCount = categoryCatalog(dashboard.catalog, "roblox").length;
  const selected = dashboard.catalog.find((m) => m.id === selectedId);
  const showsCatalog = ["catalog", "roblox", "installed", "updates"].includes(page);
  const showsUsage = page !== "agent" && (
    (showsCatalog && !loading && filtered.some((mcp) => mcp.installed)) ||
    (page === "workspace" && installed.length > 0) ||
    Boolean(selected?.installed)
  );
  const mcpUsage = useMcpUsage(showsUsage);
  const notify = (text: string, error = false) =>
    setToast({ text: displayLocalPath(text), error });
  const [workspace] = useState(() => new WorkspaceStore({
    read: () => invoke<WorkspaceGraphData>("get_workspace_graph"),
    write: (intent) => invoke<WorkspaceChange>("set_workspace_connection", intent),
    reportError: (message) => setToast({ text: displayLocalPath(message), error: true }),
  }, native));
  // App-owned like the workspace store, so session status dots keep updating on other pages.
  const [agent] = useState(() => new AgentStore({
    call: <T,>(command: string, args?: Record<string, unknown>) => invoke<T>(command, args),
    listen: (handler) => listen<AgentEnvelope>("agent-event", (e) => handler(e.payload)),
    usage: (providerId, force) => invoke<ProviderUsage[]>("agent_usage", { providerId, force }),
    listenUsage: (handler) => listen<ProviderUsage>("agent-usage", (e) => handler(e.payload)),
  }));
  useEffect(() => (native ? agent.start() : undefined), [agent]);
  const [libreChatBridge, setLibreChatBridge] = useState<LibreChatBridge | null>(null);
  useEffect(() => {
    if (!native) return;
    const bridge = createLibreChatBridge(agent);
    setLibreChatBridge(bridge);
    return () => bridge.dispose();
  }, [agent]);
  useEffect(() => {
    if (!native) return;
    let disposed = false;
    const subscription = getCurrentWindow().onCloseRequested((event) => {
      if (!Object.keys(workspace.getSnapshot().pending).length) return;
      event.preventDefault();
      setToast({ text: "Finishing connection saves before closing…" });
      void workspace.whenIdle().then(() => { if (!disposed) return getCurrentWindow().close(); }).catch(() => {
        setToast({ text: "The window could not close. Please try again.", error: true });
      });
    });
    return () => { disposed = true; void subscription.then((unlisten) => unlisten()); };
  }, [workspace]);
  const getDashboard = async () => {
    if (!native) return;
    const request = ++dashboardRequest.current;
    try {
      const latest = await invoke<Dashboard>("get_dashboard");
      if (request === dashboardRequest.current) {
        setDashboard(latest);
        workspaceReady.current = true;
        setStartupError("");
        setLoading(false);
      }
    } catch (e) {
      if (request !== dashboardRequest.current) return;
      if (workspaceReady.current) notify(errorText(e), true);
      else setStartupError(errorText(e));
    }
  };
  useEffect(() => {
    void getDashboard();
    if (!native) return;
    const subscription = listen<Progress>("hub:progress", (e) => {
      if (e.payload.stage === "client-sync-warning") connectionWarnings.current.add(e.payload.id);
      setProgress((p) => ({ ...p, [e.payload.id]: e.payload }));
      if (["complete", "done", "error", "failed", "cancelled"].includes(e.payload.stage)) {
        setCancelling((current) => {
          if (current[e.payload.id] !== e.payload.operationId) return current;
          const next = { ...current }; delete next[e.payload.id]; return next;
        });
        // Terminal events precede the native job guard dropping. Re-read after
        // that turn as well, so automatic jobs do not linger until the next poll.
        void getDashboard();
        window.setTimeout(() => void getDashboard(), 350);
      }
    });
    const interval = window.setInterval(() => void getDashboard(), 15000);
    return () => {
      clearInterval(interval);
      void subscription.then((unlisten) => unlisten());
    };
  }, []);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 6500);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "k") {
        e.preventDefault();
        setPage((current) => (current === "roblox" || current === "agent" ? current : "catalog"));
        setTimeout(() => searchRef.current?.focus(), 0);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const busy = (id: string) => Boolean(operations[id]) || isBusy(dashboard, id);
  const toolProgress = (id: string): Progress | undefined => {
    const current = installProgress(id, progress[id], dashboard);
    return current && cancelling[id] === current.operationId &&
      !["confirmed", "complete", "done", "error", "failed", "cancelled"].includes(current.stage)
      ? { ...current, stage: "cancelling", cancellable: false, cancelRequested: true } : current;
  };
  const cancelInstall = async (id: string) => {
    const token = cancellationToken(toolProgress(id));
    if (!native || !token) return;
    const key = `${id}:${token}`;
    if (cancelRequests.current.has(key)) return;
    cancelRequests.current.add(key);
    setCancelling((current) => ({ ...current, [id]: token }));
    let accepted = false;
    try {
      const result = await invoke<{ accepted: boolean; message: string }>("cancel_mcp_install", { id, operationId: token });
      accepted = result.accepted;
      notify(result.message);
      if (!accepted) await getDashboard();
    } catch (error) { notify(errorText(error), true); }
    finally {
      cancelRequests.current.delete(key);
      if (!accepted) setCancelling((current) => {
        if (current[id] !== token) return current;
        const next = { ...current }; delete next[id]; return next;
      });
    }
  };
  const activeTools = ordered.filter((m) => busy(m.id));
  const installable = filtered.filter((m) => !m.installed && !busy(m.id) && !isSystemSource(m));
  const navigate = (next: Page) => {
    if (next === "workspace") dismissWorkspaceIntroduction();
    if (next === "agent" && page !== "agent") hubPage.current = page;
    if (next !== "agent") setNewChatSignal(0);
    setPage(next);
    setFilter("all");
    setQuery("");
    sidebar.closeOnMobile();
  };
  const openAgent = () => navigate("agent");
  const openNewChat = () => {
    setNewChatSignal((n) => n + 1);
    openAgent();
  };
  const operate = async (action: McpAction, id: string) => {
    if (!native) {
      notify(
        "Install and manage MCPs in the xim3k hub desktop app. This browser view is a preview.",
      );
      return;
    }
    if (isBusy(dashboard, id) || !beginOperation(activeOperations.current, id))
      return;
    connectionWarnings.current.delete(id);
    const wasInstalled = dashboard.catalog.find((item) => item.id === id)?.installed ?? false;
    setOperations((p) => ({ ...p, [id]: action }));
    setProgress((p) => ({
      ...p,
      [id]: { id, stage: "starting", message: "Preparing your MCP…" },
    }));
    try {
      const result = await invoke<Dashboard>(action, { id });
      const previousEvents = new Set(dashboard.activity.map((event) => event.id));
      const syncEvents = result.activity.filter((event) =>
        event.mcpId === id && !previousEvents.has(event.id) &&
        ["client-sync", "client-sync-error"].includes(event.kind || ""));
      const syncProblem = connectionWarnings.current.has(id) ||
        syncEvents.some((event) => event.kind === "client-sync-error");
      setProgress((current) => ({
        ...current,
        [id]: { id, stage: "confirmed", message: "Operation completed", percent: 100 },
      }));
      await getDashboard();
      if (action === "install_mcp" && !wasInstalled) {
        const installedMcp = result.catalog.find((item) => item.id === id);
        if (installedMcp?.setup) {
          if (selectedId === id) setDetailsTab("configure");
          else setSetupQueue((queue) => queue.includes(id) ? queue : [...queue, id]);
        }
      }
      notify(
        action === "install_mcp"
          ? syncProblem
            ? "MCP installed. An AI connection needs attention; open AI clients or Activity."
            : syncEvents.length
              ? "MCP installed and added to your connected AI clients. Restart your AI client if needed."
              : "MCP installed. Future installs join clients you connect through AI clients automatically."
          : action === "update_mcp"
            ? "Update verified and activated."
            : action === "rollback_mcp"
              ? "Previous version restored."
              : "MCP uninstalled. Your settings and research data are kept.",
        syncProblem,
      );
      // Let the genuine completion reach the end before replacing its controls.
      await new Promise((resolve) => window.setTimeout(resolve, 350));
    } catch (e) {
      const message = errorText(e);
      notify(message, !message.startsWith("Installation cancelled."));
      await getDashboard();
    } finally {
      activeOperations.current.delete(id);
      connectionWarnings.current.delete(id);
      setOperations((p) => {
        const next = { ...p };
        delete next[id];
        return next;
      });
      setCancelling((current) => {
        const next = { ...current }; delete next[id]; return next;
      });
      setProgress((p) => {
        const next = { ...p };
        delete next[id];
        return next;
      });
    }
  };
  const refresh = async () => {
    if (!native) {
      notify("Update checks are available in the desktop app.");
      return;
    }
    setRefreshing(true);
    try {
      await invoke<Dashboard>("refresh_catalog");
      notify("Checked all sources in the collection for updates.");
    } catch (e) {
      notify(errorText(e), true);
    } finally {
      await getDashboard();
      setRefreshing(false);
    }
  };
  const external = async (url: string) => {
    if (native) {
      try {
        await invoke("open_external", { url });
      } catch (e) {
        notify(errorText(e), true);
      }
    } else window.open(url, "_blank", "noopener,noreferrer");
  };
  const connect = (id?: string) => {
    setConnectId(id);
    setModal("connect");
  };
  useEffect(() => {
    if (selectedId || modal || !setupQueue.length) return;
    setDetailsTab("configure");
    setSelectedId(setupQueue[0]);
    setSetupQueue((queue) => queue.slice(1));
  }, [selectedId, modal, setupQueue]);
  const primaryAction = (m: McpView) =>
    void operate(m.installed ? "update_mcp" : "install_mcp", m.id);

  const updateChrome = <>
    <AppUpdateScheduler />
    <Titlebar />
    <AppUpdateBanner updates={appUpdates} busy={Object.keys(operations).length > 0} />
  </>;
  // The agent is a full-window app: no hub sidebar or page chrome, only the window titlebar.
  if (page === "agent") {
    return (
      <div className="app-shell">
        {updateChrome}
        {native ? (
          <LibreChatFrame store={agent} bridge={libreChatBridge} onBack={() => navigate(hubPage.current)} />
        ) : <Agent
          store={agent}
          native={native}
          appearance={appearance}
          onAppearance={setAppearance}
          newChatSignal={newChatSignal}
          onBack={() => navigate(hubPage.current)}
        />}
      </div>
    );
  }

  const sidebarWidth = sidebar.isSmallScreen ? HUB_SIDEBAR_WIDTH : sidebar.expanded ? HUB_SIDEBAR_WIDTH : COLLAPSED_WIDTH;
  const sidebarControlsId = sidebar.isSmallScreen ? MOBILE_DRAWER_ID : "hub-sidebar";

  return (
    <div className="app-shell">
      {updateChrome}
      {loading && <StartupScreen error={startupError} onRetry={() => {
        setStartupError("");
        void getDashboard();
      }} />}
      {/* Shell frame, collapsible rail, mobile drawer, and compact header adapted from LibreChat client/src:
          routes/Root.tsx, components/UnifiedSidebar/{UnifiedSidebar,ExpandedPanel}.tsx,
          components/Chat/{Header.tsx,Menus/OpenSidebar.tsx} */}
      <div className="lc-shell-frame">
        <aside
          ref={sidebar.asideRef}
          id={sidebarControlsId}
          className="sidebar"
          aria-label="Primary navigation"
          data-sidebar-shell=""
          data-sidebar-labels={sidebar.showLabels}
          data-drawer-state={sidebar.isSmallScreen ? (sidebar.expanded ? "open" : "closed") : undefined}
          data-sidebar-transition={sidebar.isSmallScreen || sidebar.prefersReducedMotion ? "none" : undefined}
          style={{
            "--lc-sidebar-width": `${sidebarWidth}px`,
            ...(sidebar.isSmallScreen && !sidebar.prefersReducedMotion
              ? { transition: `transform ${TRANSITION_MS}ms ${EASING}` }
              : {}),
          } as CSSProperties}
          inert={loading || (sidebar.isSmallScreen && !sidebar.expanded)}
        >
          <div className="lc-sidebar-header">
            <div data-sidebar-brand="" aria-hidden={!sidebar.showLabels}>
              <button
                type="button"
                className="brand"
                onClick={() => navigate("catalog")}
                aria-label="xim3k hub home"
                tabIndex={sidebar.showLabels ? undefined : -1}
              >
                <BrandMark />
                <span>
                  xim3k<span className="brand-light"> hub</span>
                  <span className="beta">BETA</span>
                </span>
              </button>
            </div>
            <SidebarToggleButton
              expanded={sidebar.expanded}
              controlsId={sidebarControlsId}
              onClick={sidebar.toggleSidebar}
            />
          </div>
          <button
            type="button"
            className="nav-item lc-new-chat-btn"
            data-testid="new-chat-button"
            aria-label={!sidebar.showLabels ? "New chat" : undefined}
            title={!sidebar.showLabels ? "New chat" : undefined}
            onClick={openNewChat}
          >
            <SquarePen size={17} aria-hidden="true" />
            <span data-sidebar-navigation-label="">New chat</span>
          </button>
          <button
            type="button"
            className={`workspace-switch workspace-launch ${page === "workspace" ? "is-active" : ""}`}
            onClick={() => navigate("workspace")}
            aria-label="Open personal workspace"
            title={!sidebar.showLabels ? "Personal workspace" : undefined}
            aria-current={page === "workspace" ? "page" : undefined}
          >
            <span className="workspace-avatar">
              <GitBranch size={16} aria-hidden="true" />
            </span>
            <span data-sidebar-navigation-label="">
              Personal workspace<small>Local to this computer</small>
            </span>
            <span className="lc-nav-trailing" aria-hidden="true">
              <ArrowUpRight size={14} />
            </span>
          </button>
          <div className="lc-sidebar-scroll">
            <div className="nav-section-label">WORKSPACE</div>
            <nav aria-label="Main navigation">
              <Nav
                icon={Grid2X2}
                label="Discover"
                active={page === "catalog"}
                showLabels={sidebar.showLabels}
                onClick={() => navigate("catalog")}
              />
              <Nav
                icon={FolderCheck}
                label="Installed"
                active={page === "installed"}
                count={installed.length || undefined}
                showLabels={sidebar.showLabels}
                onClick={() => navigate("installed")}
              />
              <Nav
                icon={RefreshCw}
                label="Updates"
                active={page === "updates"}
                count={(updates.length + (appUpdates.state.version && ["downloading", "verifying", "ready", "preparing", "installing"].includes(appUpdates.state.phase) ? 1 : 0)) || undefined}
                accent
                showLabels={sidebar.showLabels}
                onClick={() => navigate("updates")}
              />
              <Nav
                icon={Plug}
                label="AI clients"
                active={page === "clients"}
                showLabels={sidebar.showLabels}
                onClick={() => navigate("clients")}
              />
              <Nav
                icon={History}
                label="Activity"
                active={page === "activity"}
                showLabels={sidebar.showLabels}
                onClick={() => navigate("activity")}
              />
              <Nav
                icon={Bot}
                label="Agent"
                active={false}
                showLabels={sidebar.showLabels}
                onClick={openAgent}
              />
            </nav>
            <div className="lc-library-section">
              <div className="nav-section-label library-label">LIBRARY</div>
              <button
                className={`library-item ${page === "catalog" ? "selected" : ""}`}
                aria-current={page === "catalog" ? "page" : undefined}
                onClick={() => navigate("catalog")}
              >
                <span className="tiny-orange-dot" />
                Hacking MCPs<span>{String(hackingCount).padStart(2, "0")}</span>
              </button>
              <button
                className={`library-item ${page === "roblox" ? "selected" : ""}`}
                aria-current={page === "roblox" ? "page" : undefined}
                onClick={() => navigate("roblox")}
              >
                <span className="tiny-orange-dot" />
                Roblox MCPs<span>{String(robloxCount).padStart(2, "0")}</span>
              </button>
              <div className="library-item coming">
                <Sparkles size={14} />
                Skills<span>SOON</span>
              </div>
            </div>
          </div>
          <div className="sidebar-bottom">
            <div className="sidebar-note">
              <div className="note-glyph">
                <Layers3 size={22} />
              </div>
              <strong>Good tools. Zero friction.</strong>
              <p>
                Install once. Stay up to date.
                <br />
                Keep your focus on the research.
              </p>
              <button onClick={() => setModal("guide")}>
                How the hub works
                <ArrowUpRight size={13} />
              </button>
            </div>
            <Nav
              icon={Settings2}
              label="Settings"
              active={page === "settings"}
              showLabels={sidebar.showLabels}
              onClick={() => navigate("settings")}
            />
            <button
              type="button"
              className="author"
              aria-label={!sidebar.showLabels ? "Made by Ximeeek" : undefined}
              title={!sidebar.showLabels ? "Made by Ximeeek" : undefined}
              onClick={() => void external("https://github.com/Ximeeek")}
            >
              <span className="author-avatar">x</span>
              <span data-sidebar-navigation-label="">
                Made by Ximeeek<small>Independent tools, connected.</small>
              </span>
              <ArrowUpRight size={14} aria-hidden="true" />
            </button>
          </div>
        </aside>
        <div
          ref={sidebar.paneRef}
          className="main-shell"
          data-testid="app-pane"
          tabIndex={-1}
          inert={loading || (sidebar.isSmallScreen && (sidebar.expanded || sidebar.isSliding))}
        >
          <header className="topbar">
            <div className="lc-topbar-left">
              {sidebar.isSmallScreen && (
                <OpenSidebarButton
                  buttonRef={sidebar.openerRef}
                  expanded={sidebar.expanded}
                  onClick={sidebar.openSidebar}
                />
              )}
              <div className="breadcrumb">
                Workspace
                <ChevronRight size={12} />
                <span>{pageTitles[page]}</span>
              </div>
            </div>
            <div className="top-actions">
              <button type="button" className="theme-toggle"
                aria-label={appearance.theme === "dark" ? "Switch to light theme" : "Switch to black theme"}
                title={appearance.theme === "dark" ? "Light theme" : "Black theme"}
                onClick={() => setAppearance({ theme: appearance.theme === "dark" ? "light" : "dark" })}>
                {appearance.theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
              </button>
              <AppUpdateNotice updates={appUpdates} onOpen={() => navigate("updates")} />
              <span className="top-divider" />
              <button
                className="github-link"
                onClick={() => void external("https://github.com/Ximeeek/xim3k-hub")}
              >
                <Github size={15} />
                <span>GitHub</span>
                <ArrowUpRight size={12} />
              </button>
            </div>
          </header>
        <main key={page} className={`main-content page-${page}`} tabIndex={0} aria-label={pageTitles[page]}>
          {page === "catalog" && (
            <>
              <section className="hero" aria-label="Your research toolkit">
                <div className="hero-copy">
                  <div className="eyebrow">
                    <span />
                    THE RIGHT TOOLS. WITHIN REACH.
                  </div>
                  <h1>
                    Less setup.
                    <br />
                    More <span>discovery.</span>
                  </h1>
                  <p>
                    Your security research toolkit, connected.
                    <br />
                    Your MCPs. One place to make them yours.
                  </p>
                  <button
                    className="button dark hero-button"
                    onClick={() => connect()}
                  >
                    <Plug size={15} />
                    Connect to your AI
                    <ArrowUpRight size={14} />
                  </button>
                  <div className="hero-footnote">
                    <ShieldCheck size={12} />
                    Your tools run on your computer.
                  </div>
                </div>
                <div className="hero-art" aria-hidden="true">
                  <div className="art-dot-grid" />
                  <span className="art-index">
                    THE RESEARCH COLLECTION / 001
                  </span>
                  <div className="art-orbit orbit-one" />
                  <div className="art-orbit orbit-two" />
                  <div className="big-x">
                    <i />
                    <i />
                  </div>
                  <div className="orbit-label">
                    <span />{hackingCount} SOURCES. ONE HUB.
                  </div>
                  <div className="floating-tile tile-terminal">
                    <Terminal size={22} />
                    <span>mcp</span>
                  </div>
                  <div className="floating-tile tile-plug">
                    <Plug size={23} />
                    <span>connected.</span>
                  </div>
                  <div className="art-corner">
                    <ArrowDown size={20} />
                  </div>
                  <span className="art-caption">Expand your context.</span>
                </div>
              </section>
            </>
          )}
          {page !== "catalog" && page !== "workspace" && (
            <div className="page-heading">
              <div className="eyebrow">YOUR WORKSPACE</div>
              <h1>
                {page === "roblox"
                  ? "Roblox, connected."
                  : page === "installed"
                  ? "Your toolkit."
                  : page === "updates"
                    ? "Updates, in one place."
                    : page === "activity"
                      ? "Every change, in view."
                      : page === "clients"
                        ? "Your AI. Connected."
                        : "Make it yours."}
              </h1>
              <p>
                {page === "roblox"
                  ? "Give your AI a way into Roblox Studio on this computer."
                  : page === "installed"
                  ? "Installed locally. Ready for your next research session."
                  : page === "updates"
                    ? "Keep your hub and MCP packages up to date."
                    : page === "activity"
                      ? "Installations, updates, and the moments in between."
                      : page === "clients"
                        ? "A few good tools, connected to the clients you already use."
                        : "A little configuration. A lot less friction."}
              </p>
            </div>
          )}
          {page === "updates" && <AppUpdateSettings updates={appUpdates}
            busy={Boolean(Object.keys(operations).length || dashboard.busy.length)} overview />}
          {showsCatalog && (
            <>
              <section className="catalog-section" aria-label="MCP catalog">
                <div className="section-top">
                  <div className="section-title">
                    <h2>
                      {page === "catalog"
                        ? "The collection"
                        : page === "roblox"
                          ? "Roblox MCPs"
                        : page === "installed"
                          ? "Installed MCPs"
                          : "MCP updates"}
                    </h2>
                    <span className="count-badge">
                      {page === "catalog"
                        ? hackingCount
                        : page === "roblox"
                          ? robloxCount
                        : page === "installed"
                          ? installed.length
                          : updates.length}
                    </span>
                    {page === "catalog" && (
                      <span className="section-subtitle">
                        Built for hacking research.
                      </span>
                    )}
                    {page === "roblox" && (
                      <span className="section-subtitle">
                        Built for Roblox development.
                      </span>
                    )}
                  </div>
                  <div className="collection-actions">
                    {page === "catalog" && installable.length > 1 && (
                      <button
                        className="batch-install-button"
                        onClick={() =>
                          void Promise.allSettled(
                            installable.map((m) =>
                              operate("install_mcp", m.id),
                            ),
                          )
                        }
                      >
                        <Download size={13} />
                        Install all <span>{installable.length}</span>
                      </button>
                    )}
                    <button
                      className="text-button"
                      onClick={() => void refresh()}
                      disabled={refreshing}
                      aria-busy={refreshing}
                      aria-label={refreshing ? "Checking for MCP updates" : "Check MCP updates"}
                    >
                      <RefreshCw
                        size={13}
                        className={refreshing ? "spin" : ""}
                      />
                      <span>Check MCP updates</span>
                    </button>
                  </div>
                </div>
                <div className="catalog-toolbar">
                  {page !== "roblox" && <div className="filter-tabs" aria-label="Filter collection">
                    {(
                      [
                        ["all", "All MCPs"],
                        ["bounty", "Bug bounty"],
                        ["hacking", "Hacking"],
                      ] as [Filter, string][]
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        className={filter === value ? "active" : ""}
                        aria-pressed={filter === value}
                        onClick={() => setFilter(value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>}
                  <div className="search">
                    <Search size={15} />
                    <input
                      ref={searchRef}
                      aria-label="Search MCPs"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Find your next tool…"
                    />
                    {query ? (
                      <button
                        aria-label="Clear search"
                        onClick={() => setQuery("")}
                      >
                        <X size={13} />
                      </button>
                    ) : (
                      <button type="button" className="search-shortcut"
                        title={`Focus search (${shortcutLabel})`}
                        aria-label={`Focus search (${shortcutLabel})`}
                        onClick={() => searchRef.current?.focus()}>
                        <kbd>{shortcutLabel}</kbd>
                      </button>
                    )}
                  </div>
                </div>
                {activeTools.length > 0 && (
                  <section
                    className="transfer-panel"
                    aria-label="Tool operations"
                  >
                    <div className="transfer-heading">
                      <span className="busy-glyph" aria-hidden="true">
                        <LoaderCircle size={15} />
                      </span>
                      <strong>
                        {activeTools.length}{" "}
                        {activeTools.length === 1 ? "tool" : "tools"} in
                        progress
                      </strong>
                      <span>
                        Downloads run in parallel. Cancel an installation before activation if you need to.
                      </span>
                    </div>
                    <div className="transfer-list">
                      {activeTools.map((m) => (
                        <div className="transfer-item" key={m.id}>
                          <span>{m.name}</span>
                          <span
                            role="status"
                            aria-live="polite"
                            title={displayLocalPath(
                              toolProgress(m.id)?.message || "",
                            )}
                          >
                            {operationLabel(toolProgress(m.id), operations[m.id])}
                          </span>
                          {cancellationToken(toolProgress(m.id)) && (
                            <button type="button" className="transfer-cancel" onClick={() => void cancelInstall(m.id)}
                              aria-label={`Cancel ${m.name} installation`}><X size={12} />Cancel</button>
                          )}
                        </div>
                      ))}
                    </div>
                  </section>
                )}
                {loading ? (
                  <div className="loading-state">
                    <LoaderCircle size={22} className="spin" />
                    <span>Loading your workspace…</span>
                  </div>
                ) : filtered.length ? (
                  <div className="mcp-grid">
                    {filtered.map((m, i) => (
                      <McpCard
                        key={m.id}
                        mcp={m}
                        usage={mcpUsage}
                        index={
                          page === "roblox" ? i + 1 : CATALOG.findIndex((c) => c.id === m.id) + 1 || i + 1
                        }
                        busy={busy(m.id)}
                        progress={toolProgress(m.id)}
                        action={operations[m.id]}
                        onDetail={() => {
                          setDetailsTab("overview");
                          setSelectedId(m.id);
                        }}
                        onInstall={() => primaryAction(m)}
                        onConnect={() => connect(m.id)}
                        onUninstall={() =>
                          setConfirm({ id: m.id, action: "uninstall_mcp" })
                        }
                        onCancel={() => void cancelInstall(m.id)}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="empty-state">
                    <span className="empty-icon">
                      {query ? (
                        <Search />
                      ) : page === "updates" ? (
                        <CheckCheck />
                      ) : (
                        <Layers3 />
                      )}
                    </span>
                    <h3>
                      {query
                        ? "No matching tools."
                        : page === "updates"
                          ? "Your MCPs are up to date."
                          : "A blank canvas. For now."}
                    </h3>
                    <p>
                      {query
                        ? "Try another name or a broader search."
                        : page === "updates"
                          ? "Check for new MCP source commits whenever you like."
                          : page === "installed"
                            ? "Your next research tool is waiting in the collection."
                            : "No tools match this filter."}
                    </p>
                    <button
                      className="button light"
                      onClick={() => {
                        if (query) setQuery("");
                        else navigate("catalog");
                      }}
                    >
                      {query ? "Clear search" : "Explore the collection"}
                      <ArrowRight size={14} />
                    </button>
                  </div>
                )}
              </section>
              {page === "catalog" && (
                <div className="collection-footer">
                  <span>
                    <span className="footer-spark">✳</span>Curated by the maker.
                    Connected by the hub.
                  </span>
                  <span>
                    {hackingCount} MCPs <span className="footer-separator">/</span> Open
                    source <span className="footer-separator">/</span> Always
                    evolving
                  </span>
                </div>
              )}
            </>
          )}
          {page === "activity" && (
            <section className="activity-panel">
              <div className="section-top">
                <div className="section-title">
                  <h2>Workspace history</h2>
                  <span className="count-badge">
                    {dashboard.activity.length}
                  </span>
                </div>
                <button
                  className="text-button"
                  onClick={() => void getDashboard()}
                >
                  <RefreshCw size={13} />
                  Refresh
                </button>
              </div>
              {dashboard.activity.length ? (
                <div className="activity-list">
                  {[...dashboard.activity].reverse().map((a, i) => (
                    <div className="activity-item" key={a.id || i}>
                      <span
                        className={`activity-icon ${a.level === "error" || a.status === "error" ? "error" : ""}`}
                      >
                        {a.level === "error" || a.status === "error" ? (
                          <Info size={17} />
                        ) : (
                          <Check size={17} />
                        )}
                      </span>
                      <div>
                        <strong>
                          {a.message ||
                            a.title ||
                            a.action ||
                            a.kind ||
                            "Workspace event"}
                        </strong>
                        <span>
                          {dashboard.catalog.find((m) => m.id === a.mcpId)
                            ?.name || "xim3k hub"}
                        </span>
                      </div>
                      <time>{niceDate(a.timestamp ?? a.time ?? a.at)}</time>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="empty-state">
                  <span className="empty-icon">
                    <History />
                  </span>
                  <h3>A fresh start.</h3>
                  <p>Your installations and updates will appear here.</p>
                  <button
                    className="button light"
                    onClick={() => navigate("catalog")}
                  >
                    Discover MCPs
                    <ArrowRight size={14} />
                  </button>
                </div>
              )}
            </section>
          )}
          {page === "clients" && (
            <Connections
              installed={installed}
              notify={notify}
              onExplore={() => navigate("catalog")}
            />
          )}
          {page === "workspace" && <WorkspaceGraph installed={installed} usage={mcpUsage} store={workspace}
            onClients={() => navigate("clients")} onExplore={() => navigate("catalog")} />}
          {page === "settings" && (
            <Settings
              dashboard={dashboard}
              onChange={() => void getDashboard()}
              notify={notify}
              appearance={appearance}
              onAppearance={setAppearance}
              appUpdates={appUpdates}
              onExternal={external}
              busy={Boolean(Object.keys(operations).length || dashboard.busy.length)}
            />
          )}
          <footer className="statusbar">
            <span>
              <span className="tiny-dot" />
              {native
                ? "Everything stays on this device."
                : "Desktop features are available in the Tauri app."}
            </span>
            <span>
              xim3k hub <span className="status-version">v{APP_VERSION}</span>
            </span>
          </footer>
        </main>
        </div>
        {sidebar.isSmallScreen && (sidebar.expanded || sidebar.isSliding) && (
          <MobileDrawerScrim
            expanded={sidebar.expanded}
            isSliding={sidebar.isSliding}
            prefersReducedMotion={sidebar.prefersReducedMotion}
            onClick={sidebar.closeSidebar}
          />
        )}
      </div>
      <WorkspaceIntroduction enabled={!loading && installed.length > 0 && page !== "workspace" && !selectedId && !modal && !confirm}
        onOpen={() => navigate("workspace")} />
      {toast && (
        <NotificationLayer>
          <div
            className={`toast ${toast.error ? "toast-error" : ""}`}
            role={toast.error ? "alert" : "status"}
          >
            {toast.error ? <Info size={17} /> : <Check size={17} />}
            <span>{toast.text}</span>
            <button
              aria-label="Dismiss notification"
              onClick={() => setToast(null)}
            >
              <X size={14} />
            </button>
          </div>
        </NotificationLayer>
      )}
      {selected && (
        <Details
          key={selected.id}
          mcp={selected}
          usage={mcpUsage}
          busy={busy(selected.id)}
          onClose={() => setSelectedId(null)}
          initialTab={detailsTab}
          onAction={() => primaryAction(selected)}
          onConnect={() => connect(selected.id)}
          onExternal={external}
          onConfirm={(action) => setConfirm({ id: selected.id, action })}
          onSaved={() => void getDashboard()}
          notify={notify}
        />
      )}
      {modal === "connect" && (
        <ConnectModal
          installed={installed}
          id={connectId}
          onClose={() => setModal(null)}
          notify={notify}
          onExplore={() => {
            setModal(null);
            navigate("catalog");
          }}
        />
      )}
      {modal === "guide" && (
        <Modal
          title="A better home for your tools."
          onClose={() => setModal(null)}
        >
          <div className="guide-intro">
            <BrandMark />
            <p>
              Small tools. Bigger possibilities.
              <br />
              Your MCPs connect real research sources to your AI.
            </p>
          </div>
          <div className="guide-steps">
            <div>
              <span>01</span>
              <section>
                <h3>Pick your sources</h3>
                <p>
                  Install MCPs from the collection. The hub sets
                  up the runtime and checks the server before activating it.
                </p>
              </section>
            </div>
            <div>
              <span>02</span>
              <section>
                <h3>Connect your AI client</h3>
                <p>
                  Open AI clients to detect your installed apps and connect with
                  one click. Existing settings are kept, with a backup before
                  every change. Every tool gets a stable launch command.
                </p>
              </section>
            </div>
            <div>
              <span>03</span>
              <section>
                <h3>Keep moving</h3>
                <p>
                  While the hub is open, it checks for changes and can update
                  your installed tools automatically. A failed update keeps your
                  working version.
                </p>
              </section>
            </div>
          </div>
          <div className="info-box">
            <Info size={16} />
            <p>
              Forum access, browser sessions, and optional credentials still
              follow each MCP’s own requirements.
            </p>
          </div>
        </Modal>
      )}
      {confirm && (
        <Modal
          title={
            confirm.action === "uninstall_mcp"
              ? "Uninstall this MCP?"
              : "Restore the previous version?"
          }
          onClose={() => setConfirm(null)}
        >
          <p className="modal-description">
            {confirm.action === "uninstall_mcp"
              ? `Uninstall ${dashboard.catalog.find((m) => m.id === confirm.id)?.name || "this tool"} and remove its downloaded versions. Idle MCP connections will close automatically; unfinished calls block removal. Your saved settings, research data, and AI client entries are kept. Those entries work again after reinstalling.`
              : "The previous verified revision will become the version used for new MCP sessions."}
          </p>
          <div className="modal-actions">
            <button className="button light" onClick={() => setConfirm(null)}>
              Cancel
            </button>
            <button
              className={`button ${confirm.action === "uninstall_mcp" ? "danger" : "dark"}`}
              onClick={() => {
                const pending = confirm;
                setConfirm(null);
                void operate(pending.action, pending.id);
              }}
            >
              {confirm.action === "uninstall_mcp" ? (
                <Trash2 size={15} />
              ) : (
                <Undo2 size={15} />
              )}{" "}
              {confirm.action === "uninstall_mcp"
                ? "Uninstall MCP"
                : "Restore version"}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function Nav({
  icon: Icon,
  label,
  active,
  count,
  accent,
  showLabels = true,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  active: boolean;
  count?: number;
  accent?: boolean;
  showLabels?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`nav-item ${active ? "active" : ""}`}
      aria-current={active ? "page" : undefined}
      aria-label={!showLabels ? label : undefined}
      title={!showLabels ? label : undefined}
      onClick={onClick}
    >
      <Icon size={17} aria-hidden="true" />
      <span data-sidebar-navigation-label="">{label}</span>
      {count !== undefined && (
        <span className={`nav-count ${accent ? "orange" : ""}`}>{count}</span>
      )}
      {active && <span className="nav-active-dot" />}
    </button>
  );
}

function McpCard({
  mcp: m,
  usage,
  index,
  busy,
  progress,
  action,
  onDetail,
  onInstall,
  onConnect,
  onUninstall,
  onCancel,
}: {
  mcp: McpView;
  usage: McpUsageSnapshot;
  index: number;
  busy: boolean;
  progress?: Progress;
  action?: McpAction;
  onDetail: () => void;
  onInstall: () => void;
  onConnect: () => void;
  onUninstall: () => void;
  onCancel: () => void;
}) {
  const system = isSystemSource(m);
  return (
    <article
      className={`mcp-card ${busy ? "card-busy" : ""}`}
      data-mcp-id={m.id}
      aria-busy={busy}
    >
      <div className="card-top">
        <SourceLogo id={m.id} />
        <span className="card-source-index">
          {String(index).padStart(2, "0")} / MCP
        </span>
        <button
          className="card-detail-button"
          onClick={onDetail}
          aria-label={`View ${m.name} details`}
        >
          <ArrowUpRight size={17} />
        </button>
      </div>
      <button className="card-title" onClick={onDetail}>
        <h3>{m.name}</h3>
        {m.installed && (
          <span className="installed-indicator" title="Installed">
            <Check size={11} />
          </span>
        )}
      </button>
      <p className="card-description">{m.description}</p>
      <div className="card-tags">
        {m.maturity === "development" && <span className="development-badge">In development</span>}
        {system && <span>{systemStatusLabel(m)}</span>}
        {(m.tags?.length
          ? m.tags
          : CATALOG.find((x) => x.id === m.id)?.tags || []
        )
          .slice(0, 2)
          .map((tag) => (
            <span key={tag}>{tag}</span>
          ))}
      </div>
      {m.installed && <McpUsage id={m.id} snapshot={usage} />}
      <div className="card-bottom">
        <span className="card-byline">
          {system ? "Built into Studio" : <><span className="maker-mark">x</span>Ximeeek</>}
          {m.installedVersion && (
            <span className="card-version">v{m.installedVersion}</span>
          )}
        </span>
        <div className="card-actions">
          {busy && cancellationToken(progress) && (
            <button type="button" className="card-cancel" onClick={onCancel}
              aria-label={`Cancel ${m.name} installation`} title="Cancel installation. Your saved settings are kept.">
              <X size={14} />
            </button>
          )}
          {m.installed && !busy && !system && (
            <button
              className="card-uninstall"
              aria-label={`Uninstall ${m.name}`}
              title={`Uninstall ${m.name}`}
              disabled={busy}
              onClick={onUninstall}
            >
              <Trash2 size={14} />
            </button>
          )}
          {m.installed && m.updateAvailable && !busy && !system && <button className="card-uninstall"
            aria-label={`Update ${m.name}`} title={`Update ${m.name}`} onClick={onInstall}><RefreshCw size={14} /></button>}
          {busy ? (
            <button className="install-button busy" disabled>
              <span className="busy-glyph" aria-hidden="true">
                <LoaderCircle size={13} />
              </span>
              <span className="operation-label">
                {operationLabel(progress, action)}
              </span>
            </button>
          ) : m.installed || system ? (
            <button className="install-button connected" onClick={onConnect}
              disabled={!m.installed} title={m.installed ? undefined : systemStatusLabel(m)}>
              <Plug size={13} />
              Connect
            </button>
          ) : (
            <button
              className={`install-button ${m.updateAvailable ? "has-update" : ""}`}
              onClick={onInstall}
            >
              {m.updateAvailable ? <RefreshCw size={13} /> : <Plus size={14} />}{" "}
              {m.updateAvailable ? "Update" : "Install"}
            </button>
          )}
        </div>
      </div>
      {busy && <ProgressBar name={m.name} progress={progress} label={operationLabel(progress, action)} />}
      {m.error && (
        <button className="card-error" onClick={onDetail}>
          <Info size={12} />
          Attention needed
          <ChevronRight size={12} />
        </button>
      )}
    </article>
  );
}

function Details({
  mcp: m,
  usage,
  busy,
  onClose,
  onAction,
  onConnect,
  onExternal,
  onConfirm,
  onSaved,
  notify,
  initialTab = "overview",
}: {
  mcp: McpView;
  usage: McpUsageSnapshot;
  busy: boolean;
  onClose: () => void;
  onAction: () => void;
  onConnect: () => void;
  onExternal: (url: string) => Promise<void>;
  onConfirm: (action: "uninstall_mcp" | "rollback_mcp") => void;
  onSaved: (d: Dashboard) => void;
  notify: (text: string, error?: boolean) => void;
  initialTab?: "overview" | "configure";
}) {
  const [tab, setTab] = useState<"overview" | "configure">(initialTab);
  const [env, setEnv] = useState<Record<string, string>>({});
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [profileId, setProfileId] = useState("custom");
  const [configError, setConfigError] = useState("");
  const [customOpen, setCustomOpen] = useState(false);
  const [customKey, setCustomKey] = useState("");
  const [customValue, setCustomValue] = useState("");
  const extraKeys = Object.keys(env).filter(
    (key) => !m.configFields?.some((field) => field.key === key),
  );
  const addCustom = () => {
    const key = customKey.trim();
    if (!allowedEnvKey(m.id, key)) {
      notify(
        `Use an uppercase environment name beginning with ${envPrefix(m.id)} (up to 128 characters).`,
        true,
      );
      return;
    }
    if (Object.keys(env).length >= 100 && !Object.hasOwn(env, key)) {
      notify(
        "A server can have at most 100 custom environment variables.",
        true,
      );
      return;
    }
    setEnv((values) => ({ ...values, [key]: customValue }));
    setCustomKey("");
    setCustomValue("");
  };
  useEffect(() => {
    if (initialTab === "configure") setTab("configure");
  }, [initialTab]);
  useEffect(() => {
    if (tab !== "configure" || loaded) return;
    let active = true;
    const load = async () => {
      try {
        const saved = native ? await invoke<Record<string, string>>("get_mcp_config", { id: m.id }) : {};
        if (!active) return;
        const selected = m.setup ? selectedSetupProfile(m.setup, saved) : "custom";
        const profile = m.setup?.profiles.find((item) => item.id === selected);
        setEnv(!Object.keys(saved).length && profile ? applySetupProfile(saved, profile) : saved);
        setProfileId(selected);
        setLoaded(true);
      } catch (error) { if (active) setConfigError(errorText(error)); }
    };
    void load();
    return () => { active = false; };
  }, [tab, loaded, m.id, m.setup]);
  const readConfig = () => setTab("configure");
  const save = async () => {
    if (!native) {
      notify("Configuration is saved in the desktop app.");
      return;
    }
    const validation = m.setup ? setupError(m.setup, profileId, env) : "";
    if (validation) { setConfigError(validation); return; }
    setConfigError("");
    setSaving(true);
    try {
      onSaved(
        await invoke<Dashboard>(m.setup && profileId !== "custom" ? "save_mcp_setup" : "save_mcp_config", {
          profileId,
          id: m.id,
          env: Object.fromEntries(
            Object.entries(env).filter(([, value]) => value !== ""),
          ),
        }),
      );
      notify("Configuration saved for new MCP sessions.");
    } catch (e) {
      setConfigError(errorText(e));
    } finally {
      setSaving(false);
    }
  };
  const notes = sourceNotes[m.id];
  const system = isSystemSource(m);
  const profile = m.setup?.profiles.find((item) => item.id === profileId);
  const fields = profile ? m.configFields.filter((field) => profile.fields.includes(field.key)) : m.configFields;
  return (
    <Modal title="Inside the toolkit" onClose={onClose} wide>
      <div className="details-header">
        <SourceLogo id={m.id} size="large" />
        <div>
          <span className="eyebrow">{system ? "ROBLOX MCP / BUILT INTO STUDIO" : "HACKING MCP / BY XIMEEEK"}</span>
          <h2>{m.name}</h2>
          <span className="details-status">
            {system ? (
              <>
                {m.installed && <span className="tiny-dot green" />}
                {systemStatusLabel(m)}
              </>
            ) : m.installed ? (
              <>
                <span className="tiny-dot green" />
                Installed locally
              </>
            ) : (
              <>Available to install</>
            )}
            {m.toolCount != null && <span>· {m.toolCount} tools</span>}
          </span>
        </div>
      </div>
      {m.installed && <McpUsage id={m.id} snapshot={usage} expanded />}
      {m.maturity === "development" && <div className="development-note" role="note"><Info size={15} />
        <p><strong>In development.</strong> This MCP may not work as expected. Tools, access methods, and responses are still being refined.</p>
      </div>}
      {!system && <div className="detail-tabs">
        <button
          className={tab === "overview" ? "active" : ""}
          onClick={() => setTab("overview")}
        >
          Overview
        </button>
        <button
          className={tab === "configure" ? "active" : ""}
          onClick={() => void readConfig()}
        >
          Configuration
          <SlidersHorizontal size={13} />
        </button>
      </div>}
      {tab === "overview" || system ? (
        <div className="detail-overview">
          <h3>{notes?.heading || "A source worth exploring."}</h3>
          <p>{m.description}</p>
          <div className="feature-list">
            {notes?.items.map((item) => (
              <div key={item}>
                <Check size={14} />
                <span>{item}</span>
              </div>
            ))}
          </div>
          <div className="detail-meta">
            <div>
              <span>Transport</span>
              <strong>
                <Terminal size={13} />
                {m.transport || "stdio"}
              </strong>
            </div>
            <div>
              <span>Runtime</span>
              <strong>{system ? "Built into Roblox Studio" : "Node.js 22+"}</strong>
            </div>
            {!system && <div>
              <span>Version</span>
              <strong>
                {m.installedVersion
                  ? `v${m.installedVersion}`
                  : "Latest source"}
              </strong>
            </div>}
            {m.installedCommit && (
              <div>
                <span>Installed revision</span>
                <strong className="mono">
                  {shortCommit(m.installedCommit)}
                </strong>
              </div>
            )}
          </div>
          {m.error && (
            <div className="info-box error">
              <Info size={16} />
              <p>{m.error}</p>
            </div>
          )}
          {system && <div className="info-box" role="note">
            <Info size={16} />
            <p>
              Enable it in Studio: Assistant &gt; ... &gt; Manage MCP Servers &gt; "Enable Studio as MCP server".
              Studio must be running. Connected clients can read and modify your open places, so connect only trusted clients.
              <code> save_place</code> saves but never publishes.
            </p>
          </div>}
          <button
            className="repo-link"
            onClick={() => void onExternal(m.repository)}
          >
            {!system && <Github size={16} />}
            {m.repository.replace(/^https:\/\/(github\.com\/)?/, "")}
            <ExternalLink size={13} />
          </button>
        </div>
      ) : (
        <div className="config-fields">
          {m.setup && <div className="mcp-setup-intro">
            <h3>{m.setup.title}</h3>
            <p>{m.setup.description}</p>
            <Select label="Connection mode" value={profileId}
              options={[...m.setup.profiles.map((item) => ({ value: item.id, label: item.label })), { value: "custom", label: "Custom configuration" }]}
              onChange={(value) => {
                const next = m.setup?.profiles.find((item) => item.id === value);
                setProfileId(value); setConfigError("");
                if (next) setEnv((current) => applySetupProfile(current, next));
              }} />
            {profile && <p className="mcp-setup-mode" key={profileId}>{profile.description}</p>}
          </div>}
          <p className="form-description">Settings stay on this computer. Changes apply to new MCP sessions; restart your AI client when needed. Saved secrets are encrypted for your Windows account.</p>
          {configError && <div className="info-box error" role="alert"><Info size={16} /><p>{configError}</p></div>}
          {!loaded ? <div className="loading-state"><LoaderCircle size={20} className="spin" />Loading configuration...</div> :
          fields?.length ? (
            fields.map((field) => (
              <label className="form-field" key={field.key}>
                <span>
                  {field.label || field.key}
                  {field.secret && (
                    <span className="private-label">PRIVATE</span>
                  )}
                </span>
                {field.options?.length ? (
                  <Select
                    label={field.label || field.key}
                    value={env[field.key] ?? field.options[0].value}
                    options={field.options}
                    onChange={(value) => setEnv((v) => ({ ...v, [field.key]: value }))}
                  />
                ) : (
                  <input
                    aria-required={profile?.required?.includes(field.key) || undefined}
                    spellCheck={false}
                    type={field.secret ? "password" : "text"}
                    autoComplete="off"
                    value={env[field.key] ?? ""}
                    placeholder={field.placeholder || field.defaultValue || field.key}
                    onChange={(e) => setEnv((v) => ({ ...v, [field.key]: e.target.value }))}
                  />
                )}
                <small>{field.description}</small>
              </label>
            ))
          ) : (
            <div className="info-box">
              <Check size={16} />
              <p>
                {profile ? "No credentials are needed for this mode. Save to use it in new MCP sessions." : "No extra configuration is required to start this server. Some features may need a browser session or optional service settings."}
              </p>
            </div>
          )}
          {Boolean(m.configFields?.length || m.setup) && (
            <button
              className="button dark"
              disabled={saving || busy || (native && !loaded)}
              onClick={() => void save()}
            >
              {saving ? (
                <LoaderCircle size={14} className="spin" />
              ) : (
                <Check size={14} />
              )}
              Save configuration
            </button>
          )}
        </div>
      )}
      {tab === "configure" && (
        <div className="advanced-config">
          <button
            className="advanced-toggle"
            aria-expanded={customOpen}
            onClick={() => setCustomOpen((v) => !v)}
          >
            <SlidersHorizontal size={13} />
            Advanced environment
            <ChevronDown size={13} className={customOpen ? "expanded" : ""} />
          </button>
          {customOpen && (
            <div className="advanced-content">
              {profile && <button className="button light" onClick={() => setProfileId("custom")}>Edit custom configuration</button>}
              <p>
                For additional settings supported by this MCP, add a variable
                beginning with <code>{envPrefix(m.id)}</code>. Check the
                server’s documentation for valid values.
              </p>
              {extraKeys.map((key) => (
                <div className="custom-env-row" key={key}>
                  <label>
                    <span>{key}</span>
                    <input
                      type="password"
                      autoComplete="off"
                      aria-label={`Value for ${key}`}
                      value={env[key]}
                      onChange={(e) =>
                        setEnv((values) => ({
                          ...values,
                          [key]: e.target.value,
                        }))
                      }
                    />
                  </label>
                  <IconButton
                    icon={X}
                    label={`Remove ${key}`}
                    onClick={() =>
                      setEnv((values) => {
                        const next = { ...values };
                        delete next[key];
                        return next;
                      })
                    }
                  />
                </div>
              ))}
              <div className="custom-env-new">
                <input
                  aria-label="Environment variable name"
                  placeholder={`${envPrefix(m.id)}SETTING_NAME`}
                  maxLength={128}
                  value={customKey}
                  onChange={(e) => setCustomKey(e.target.value.toUpperCase())}
                />
                <input
                  aria-label="Environment variable value"
                  type="password"
                  autoComplete="off"
                  placeholder="Value"
                  value={customValue}
                  onChange={(e) => setCustomValue(e.target.value)}
                />
                <button
                  className="button light"
                  disabled={!customKey.trim()}
                  onClick={addCustom}
                >
                  <Plus size={13} />
                  Add
                </button>
              </div>
              <button
                className="button dark advanced-save"
                disabled={saving || busy || (native && !loaded)}
                onClick={() => void save()}
              >
                {saving ? (
                  <LoaderCircle size={14} className="spin" />
                ) : (
                  <Check size={14} />
                )}
                Save all configuration
              </button>
            </div>
          )}
        </div>
      )}
      <div className="details-footer">
        <div>
          {m.installed && !system && (
            <>
              {m.updateAvailable && <IconButton icon={RefreshCw} label={`Update ${m.name}`} disabled={busy} onClick={onAction} />}
              <IconButton
                icon={Trash2}
                label="Remove MCP"
                disabled={busy}
                onClick={() => onConfirm("uninstall_mcp")}
              />
              {(m.canRollback || m.previousCommit) && (
                <IconButton
                  icon={Undo2}
                  label="Restore previous version"
                  disabled={busy}
                  onClick={() => onConfirm("rollback_mcp")}
                />
              )}
            </>
          )}
        </div>
        {m.installed || system ? (
          <button className="button dark" onClick={onConnect} disabled={busy || !m.installed}
            title={m.installed ? undefined : systemStatusLabel(m)}>
            <Plug size={15} />
            Connect to your AI
            <ArrowUpRight size={14} />
          </button>
        ) : (
          <button className="button dark" onClick={onAction} disabled={busy}>
            {busy ? (
              <LoaderCircle size={15} className="spin" />
            ) : m.updateAvailable ? (
              <RefreshCw size={15} />
            ) : (
              <Download size={15} />
            )}{" "}
            {busy
              ? "Preparing…"
              : m.updateAvailable
                ? "Install update"
                : "Install MCP"}
            {!busy && <ArrowRight size={14} />}
          </button>
        )}
      </div>
    </Modal>
  );
}

function ConnectModal({
  installed,
  id,
  onClose,
  notify,
  onExplore,
}: {
  installed: McpView[];
  id?: string;
  onClose: () => void;
  notify: (text: string, error?: boolean) => void;
  onExplore: () => void;
}) {
  return (
    <Modal title="Your tools. Meet your AI." onClose={onClose} wide>
      <Connections
        installed={installed}
        id={id}
        notify={notify}
        onExplore={onExplore}
        compact
      />
    </Modal>
  );
}

function Settings({
  dashboard,
  onChange,
  notify,
  appearance,
  onAppearance,
  appUpdates,
  busy,
  onExternal,
}: {
  dashboard: Dashboard;
  onChange: (d: Dashboard) => void;
  notify: (text: string, error?: boolean) => void;
  appUpdates: AppUpdates;
  busy: boolean;
  onExternal: (url: string) => Promise<void>;
} & AppearanceProps) {
  const [saving, setSaving] = useState(false);
  const [diagnostics, setDiagnostics] = useState<string | null>(null);
  const toggle = async () => {
    if (!native) {
      notify("Preferences are available in the desktop app.");
      return;
    }
    setSaving(true);
    try {
      onChange(
        await invoke<Dashboard>("set_preferences", {
          autoUpdate: !dashboard.preferences.autoUpdate,
        }),
      );
    } catch (e) {
      notify(errorText(e), true);
    } finally {
      setSaving(false);
    }
  };
  const diagnose = async () => {
    if (!native) {
      notify("Runtime diagnostics are available in the desktop app.");
      return;
    }
    try {
      setDiagnostics(JSON.stringify(await invoke("get_diagnostics"), null, 2));
    } catch (e) {
      notify(errorText(e), true);
    }
  };
  return (
    <div className="settings-layout">
      <AppearanceSettings appearance={appearance} onAppearance={onAppearance} />
      <AppUpdateSettings updates={appUpdates} busy={busy} />
      <section className="settings-panel">
        <div className="settings-section-icon">
          <RefreshCw size={20} />
        </div>
        <h2>Updates, without the upkeep.</h2>
        <p>Let your toolkit evolve while you focus on the work.</p>
        <div className="setting-row">
          <div>
            <h3>Automatic MCP updates</h3>
            <p>
              Check on startup and periodically while the hub is open.
              <br />
              Activate a new revision only after its server check passes.
            </p>
          </div>
          <button
            className={`switch ${dashboard.preferences.autoUpdate ? "on" : ""}`}
            aria-label="Automatic MCP updates"
            role="switch"
            aria-checked={dashboard.preferences.autoUpdate}
            disabled={saving}
            onClick={() => void toggle()}
          >
            <span />
          </button>
        </div>
        <div className="setting-fact">
          <ShieldCheck size={16} />
          <p>
            A failed installation keeps the working version. Previous verified
            revisions remain available for rollback.
          </p>
        </div>
        <div className="setting-row compact">
          <span>Last update check</span>
          <strong>{niceDate(dashboard.lastChecked)}</strong>
        </div>
      </section>
      <section className="settings-panel">
        <div className="settings-section-icon">
          <Terminal size={20} />
        </div>
        <h2>Made for this computer.</h2>
        <p>Local machine details and the hub's on-device storage.</p>
        <div className="setting-row compact">
          <span>Node.js runtime</span>
          <strong>
            {dashboard.runtime.ready
              ? dashboard.runtime.nodeVersion || "Ready"
              : "Set up on first install"}
          </strong>
        </div>
        {dashboard.runtime.path && (
          <div className="runtime-path">
            {displayLocalPath(dashboard.runtime.path)}
          </div>
        )}
        <div className="setting-row compact">
          <span>Hub location</span>
          <strong className="setting-value-path">{dashboard.runtime.appLocation ? displayLocalPath(dashboard.runtime.appLocation) : "Unavailable"}</strong>
        </div>
        <div className="setting-row compact">
          <span>Hub data folder</span>
          <strong className="setting-value-path">{dashboard.runtime.dataDirectory ? displayLocalPath(dashboard.runtime.dataDirectory) : "Unavailable"}</strong>
        </div>
        <div className="setting-row compact">
          <span>System</span>
          <strong>{[dashboard.runtime.operatingSystem ? dashboard.runtime.operatingSystem[0].toUpperCase() + dashboard.runtime.operatingSystem.slice(1) : null, dashboard.runtime.architecture].filter(Boolean).join(" · ") || "Unavailable"}</strong>
        </div>
        <div className="setting-row compact">
          <span>CPU threads</span>
          <strong>{dashboard.runtime.cpuThreads ?? "Unavailable"}</strong>
        </div>
        <div className="setting-row compact">
          <span>Free on {dashboard.runtime.systemDrive || "system drive"}</span>
          <strong>{formatBytes(dashboard.runtime.systemDriveFreeBytes)}</strong>
        </div>
        <div className="setting-row compact">
          <span>Collection owner</span>
          <strong>Ximeeek</strong>
        </div>
        <div className="setting-row compact">
          <span>Hub version</span>
          <strong>{APP_VERSION}</strong>
        </div>
        <button
          className="button light diagnostics-button"
          onClick={() => void diagnose()}
        >
          <Code2 size={14} />
          View diagnostics
          <ArrowUpRight size={13} />
        </button>
      </section>
      <ReportBug catalog={dashboard.catalog} onOpen={onExternal} />
      {diagnostics && (
        <Modal
          title="Workspace diagnostics"
          wide
          onClose={() => setDiagnostics(null)}
        >
          <p className="modal-description">
            Runtime information with local paths and saved credentials excluded.
          </p>
          <pre className="config-code" tabIndex={0}>
            <code>{diagnostics}</code>
          </pre>
          <div className="modal-actions">
            <button
              className="button light"
              onClick={() => {
                void navigator.clipboard
                  .writeText(diagnostics)
                  .then(() => notify("Diagnostics copied."))
                  .catch(() =>
                    notify("Select and copy the text manually.", true),
                  );
              }}
            >
              <Copy size={14} />
              Copy diagnostics
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function formatBytes(value?: number | null) {
  if (value == null || !Number.isFinite(value)) return "Unavailable";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}
