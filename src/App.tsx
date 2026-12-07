import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Code2,
  Command,
  Copy,
  Download,
  ExternalLink,
  FileJson,
  FolderCheck,
  Github,
  Grid2X2,
  History,
  Info,
  Layers3,
  LoaderCircle,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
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
  clientConfigToml,
  envPrefix,
  errorText,
  isBusy,
  niceDate,
  selectCatalog,
  shortCommit,
} from "./model";
import type { Dashboard, Filter, McpView, Page, Progress } from "./model";

const native = isTauri();
const accents: Record<string, string> = {
  unknowncheats: "#c8d6c7",
  reddit: "#f5cdbb",
  "bugbounty-forum": "#d9d3eb",
  underc0de: "#d8dfae",
  elhacker: "#c6d9df",
};
const pageTitles: Record<Page, string> = {
  catalog: "Discover",
  installed: "Your library",
  updates: "Updates",
  activity: "Activity",
  settings: "Settings",
};
const sourceNotes: Record<string, { heading: string; items: string[] }> = {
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
      "Research curated security and reverse engineering communities.",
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
};

function Mark({ small = false }: { small?: boolean }) {
  return (
    <svg
      className={small ? "brand-mark small" : "brand-mark"}
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
    >
      <rect width="40" height="40" rx="12" fill="currentColor" />
      <path
        d="M9 10h8l3 7 3-7h8l-8 10 8 10h-8l-3-7-3 7H9l8-10z"
        fill="#1d1e1b"
      />
    </svg>
  );
}
function SourceLogo({
  id,
  size = "normal",
}: {
  id: string;
  size?: "normal" | "large";
}) {
  return (
    <span
      className={`source-logo ${size}`}
      style={{ background: accents[id] || "#ddd" }}
      aria-hidden="true"
    >
      {id === "unknowncheats" ? (
        <svg viewBox="0 0 40 40" fill="none">
          <path
            d="M8 10v13a6 6 0 0012 0V10M32 12a11 11 0 100 16"
            stroke="currentColor"
            strokeWidth="3.4"
          />
          <path d="M32 6v5h5" stroke="currentColor" strokeWidth="2" />
        </svg>
      ) : id === "reddit" ? (
        <svg viewBox="0 0 40 40" fill="none">
          <ellipse
            cx="20"
            cy="24"
            rx="13"
            ry="10"
            stroke="currentColor"
            strokeWidth="2.5"
          />
          <path
            d="M21 14l3-8 8 2M13 29q7 6 14 0"
            stroke="currentColor"
            strokeWidth="2.3"
            strokeLinecap="round"
          />
          <circle cx="33" cy="8" r="3" fill="currentColor" />
          <circle cx="15" cy="23" r="2" fill="currentColor" />
          <circle cx="25" cy="23" r="2" fill="currentColor" />
          <path
            d="M8 17a4 4 0 00-3 7M32 17a4 4 0 013 7"
            stroke="currentColor"
            strokeWidth="2.5"
          />
        </svg>
      ) : id === "bugbounty-forum" ? (
        <svg viewBox="0 0 40 40" fill="none">
          <path
            d="M20 5l13 6v10c0 8-13 14-13 14S7 29 7 21V11z"
            stroke="currentColor"
            strokeWidth="2.5"
          />
          <path
            d="M15 17h10v10H15zM17 13l3 4 3-4M11 20h4m10 0h4m-18 5h4m10 0h4m-9-8v10"
            stroke="currentColor"
            strokeWidth="2"
          />
        </svg>
      ) : id === "underc0de" ? (
        <span className="mono-logo">
          u<span>0</span>
        </span>
      ) : (
        <span className="code-logo">
          e<span>_</span>
        </span>
      )}
    </span>
  );
}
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
  const [dashboard, setDashboard] = useState<Dashboard>(PREVIEW);
  const [page, setPage] = useState<Page>("catalog");
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(native);
  const [refreshing, setRefreshing] = useState(false);
  const [localBusy, setLocalBusy] = useState<string[]>([]);
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(
    null,
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [modal, setModal] = useState<"connect" | "guide" | null>(null);
  const [connectId, setConnectId] = useState<string | undefined>();
  const [confirm, setConfirm] = useState<{
    id: string;
    action: "uninstall_mcp" | "rollback_mcp";
  } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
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
  const selected = dashboard.catalog.find((m) => m.id === selectedId);
  const notify = (text: string, error = false) => setToast({ text, error });
  const getDashboard = async () => {
    if (!native) return;
    try {
      setDashboard(await invoke<Dashboard>("get_dashboard"));
    } catch (e) {
      notify(errorText(e), true);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void getDashboard();
    if (!native) return;
    const subscription = listen<Progress>("hub:progress", (e) => {
      setProgress((p) => ({ ...p, [e.payload.id]: e.payload }));
      if (["complete", "done", "error", "failed"].includes(e.payload.stage))
        void getDashboard();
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
        setPage("catalog");
        setTimeout(() => searchRef.current?.focus(), 0);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const busy = (id: string) => localBusy.includes(id) || isBusy(dashboard, id);
  const navigate = (next: Page) => {
    setPage(next);
    setFilter("all");
    setQuery("");
  };
  const operate = async (action: string, id: string) => {
    if (!native) {
      notify(
        "Install and manage MCPs in the xim3k hub desktop app. This browser view is a preview.",
      );
      return;
    }
    setLocalBusy((p) => [...p, id]);
    setProgress((p) => ({
      ...p,
      [id]: { id, stage: "starting", message: "Preparing your MCP…" },
    }));
    try {
      setDashboard(await invoke<Dashboard>(action, { id }));
      notify(
        action === "install_mcp"
          ? "MCP installed. Connect it to your AI client."
          : action === "update_mcp"
            ? "Update verified and activated."
            : action === "rollback_mcp"
              ? "Previous version restored."
              : "MCP uninstalled.",
      );
    } catch (e) {
      notify(errorText(e), true);
      await getDashboard();
    } finally {
      setLocalBusy((p) => p.filter((x) => x !== id));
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
      setDashboard(await invoke<Dashboard>("refresh_catalog"));
      notify("Checked all five sources for updates.");
    } catch (e) {
      notify(errorText(e), true);
    } finally {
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
  const primaryAction = (m: McpView) =>
    void operate(m.installed ? "update_mcp" : "install_mcp", m.id);

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <button
          className="brand"
          onClick={() => navigate("catalog")}
          aria-label="xim3k hub home"
        >
          <Mark />
          <span>
            xim3k<span className="brand-light"> hub</span>
            <span className="beta">BETA</span>
          </span>
        </button>
        <div className="workspace-switch">
          <span className="workspace-avatar">
            <Terminal size={16} />
          </span>
          <span>
            Personal workspace<small>Local to this computer</small>
          </span>
          <ChevronDown size={13} />
        </div>
        <div className="nav-section-label">WORKSPACE</div>
        <nav aria-label="Main navigation">
          <Nav
            icon={Grid2X2}
            label="Discover"
            active={page === "catalog"}
            onClick={() => navigate("catalog")}
          />
          <Nav
            icon={FolderCheck}
            label="Installed"
            active={page === "installed"}
            count={installed.length || undefined}
            onClick={() => navigate("installed")}
          />
          <Nav
            icon={RefreshCw}
            label="Updates"
            active={page === "updates"}
            count={updates.length || undefined}
            accent
            onClick={() => navigate("updates")}
          />
          <Nav
            icon={History}
            label="Activity"
            active={page === "activity"}
            onClick={() => navigate("activity")}
          />
        </nav>
        <div className="nav-section-label library-label">LIBRARY</div>
        <button
          className="library-item selected"
          onClick={() => {
            navigate("catalog");
            setFilter("all");
          }}
        >
          <span className="tiny-orange-dot" />
          Hacking MCPs<span>05</span>
        </button>
        <div className="library-item coming">
          <Sparkles size={14} />
          Skills<span>SOON</span>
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
            onClick={() => navigate("settings")}
          />
          <button
            className="author"
            onClick={() => void external("https://github.com/Ximeeek")}
          >
            <span className="author-avatar">x</span>
            <span>
              Made by Ximeeek<small>Independent tools, connected.</small>
            </span>
            <ArrowUpRight size={14} />
          </button>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            Workspace
            <ChevronRight size={12} />
            <span>{pageTitles[page]}</span>
          </div>
          <div className="top-actions">
            <span className={`local-status ${native ? "" : "preview-status"}`}>
              <span />
              {native ? "Local workspace" : "Browser preview"}
            </span>
            <span className="top-divider" />
            <button
              className="github-link"
              onClick={() => void external("https://github.com/Ximeeek")}
            >
              <Github size={15} />
              <span>GitHub</span>
              <ArrowUpRight size={12} />
            </button>
          </div>
        </header>
        <main className={`main-content page-${page}`}>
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
                    Five MCPs. One place to make them yours.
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
                    <span />5 SOURCES. ONE HUB.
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
          {page !== "catalog" && (
            <div className="page-heading">
              <div className="eyebrow">YOUR WORKSPACE</div>
              <h1>
                {page === "installed"
                  ? "Your toolkit."
                  : page === "updates"
                    ? "Always a step ahead."
                    : page === "activity"
                      ? "Every change, in view."
                      : "Make it yours."}
              </h1>
              <p>
                {page === "installed"
                  ? "Installed locally. Ready for your next research session."
                  : page === "updates"
                    ? "New source commits, verified before they go live."
                    : page === "activity"
                      ? "Installations, updates, and the moments in between."
                      : "A little configuration. A lot less friction."}
              </p>
            </div>
          )}
          {["catalog", "installed", "updates"].includes(page) && (
            <>
              <section className="catalog-section" aria-label="MCP catalog">
                <div className="section-top">
                  <div className="section-title">
                    <h2>
                      {page === "catalog"
                        ? "The collection"
                        : page === "installed"
                          ? "Installed MCPs"
                          : "Available updates"}
                    </h2>
                    <span className="count-badge">
                      {page === "catalog"
                        ? dashboard.catalog.length
                        : page === "installed"
                          ? installed.length
                          : updates.length}
                    </span>
                    {page === "catalog" && (
                      <span className="section-subtitle">
                        Built for hacking research.
                      </span>
                    )}
                  </div>
                  <button
                    className="text-button"
                    onClick={() => void refresh()}
                    disabled={refreshing}
                  >
                    <RefreshCw size={13} className={refreshing ? "spin" : ""} />
                    {refreshing ? "Checking…" : "Check for updates"}
                  </button>
                </div>
                <div className="catalog-toolbar">
                  <div className="filter-tabs" aria-label="Filter collection">
                    {(
                      [
                        ["all", "All MCPs"],
                        ["bounty", "Bug bounty"],
                        ["reversing", "Reversing"],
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
                  </div>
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
                      <kbd>
                        <Command size={10} />K
                      </kbd>
                    )}
                  </div>
                </div>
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
                        index={
                          CATALOG.findIndex((c) => c.id === m.id) + 1 || i + 1
                        }
                        busy={busy(m.id)}
                        progress={progress[m.id]}
                        onDetail={() => setSelectedId(m.id)}
                        onInstall={() => primaryAction(m)}
                        onConnect={() => connect(m.id)}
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
                          ? "You’re all caught up."
                          : "A blank canvas. For now."}
                    </h3>
                    <p>
                      {query
                        ? "Try another name or a broader search."
                        : page === "updates"
                          ? "Check for new commits whenever you like."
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
                    <span className="footer-spark">✳</span>Curated by the
                    maker. Connected by the hub.
                  </span>
                  <span>
                    5 MCPs <span className="footer-separator">/</span> Open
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
          {page === "settings" && (
            <Settings
              dashboard={dashboard}
              onChange={setDashboard}
              notify={notify}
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
              xim3k hub <span className="status-version">v0.1.0</span>
            </span>
          </footer>
        </main>
      </div>
      {toast && (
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
      )}
      {selected && (
        <Details
          mcp={selected}
          busy={busy(selected.id)}
          onClose={() => setSelectedId(null)}
          onAction={() => primaryAction(selected)}
          onConnect={() => connect(selected.id)}
          onExternal={external}
          onConfirm={(action) => setConfirm({ id: selected.id, action })}
          onSaved={setDashboard}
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
            <Mark />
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
                  Install any of the five MCPs in the collection. The hub sets
                  up the runtime and checks the server before activating it.
                </p>
              </section>
            </div>
            <div>
              <span>02</span>
              <section>
                <h3>Connect your AI client</h3>
                <p>
                  Copy the generated MCP configuration into your client. The hub
                  gives every tool a stable launch command.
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
              ? "Remove this MCP?"
              : "Restore the previous version?"
          }
          onClose={() => setConfirm(null)}
        >
          <p className="modal-description">
            {confirm.action === "uninstall_mcp"
              ? `Remove ${dashboard.catalog.find((m) => m.id === confirm.id)?.name || "this tool"} from your installed toolkit. You can install it again from the collection.`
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
                ? "Remove MCP"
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
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  active: boolean;
  count?: number;
  accent?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      className={`nav-item ${active ? "active" : ""}`}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
    >
      <Icon size={17} />
      <span>{label}</span>
      {count !== undefined && (
        <span className={`nav-count ${accent ? "orange" : ""}`}>{count}</span>
      )}
      {active && <span className="nav-active-dot" />}
    </button>
  );
}

function McpCard({
  mcp: m,
  index,
  busy,
  progress,
  onDetail,
  onInstall,
  onConnect,
}: {
  mcp: McpView;
  index: number;
  busy: boolean;
  progress?: Progress;
  onDetail: () => void;
  onInstall: () => void;
  onConnect: () => void;
}) {
  return (
    <article className={`mcp-card ${busy ? "card-busy" : ""}`}>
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
        {(m.tags?.length
          ? m.tags
          : CATALOG.find((x) => x.id === m.id)?.tags || []
        )
          .slice(0, 2)
          .map((tag) => (
            <span key={tag}>{tag}</span>
          ))}
      </div>
      <div className="card-bottom">
        <span className="card-byline">
          <span className="maker-mark">x</span>Ximeeek
          {m.installedVersion && (
            <span className="card-version">v{m.installedVersion}</span>
          )}
        </span>
        {busy ? (
          <button className="install-button busy" disabled>
            <LoaderCircle size={13} className="spin" />
            {progress?.stage === "building" ? "Building…" : "Working…"}
          </button>
        ) : m.installed && !m.updateAvailable ? (
          <button className="install-button connected" onClick={onConnect}>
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
      {busy && (
        <div
          className="card-progress"
          title={progress?.message || "Preparing installation"}
        >
          <div
            className={progress?.percent === undefined ? "indeterminate" : ""}
            style={{
              width:
                progress?.percent !== undefined
                  ? `${Math.max(3, Math.min(100, progress.percent))}%`
                  : "40%",
            }}
          />
        </div>
      )}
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
  busy,
  onClose,
  onAction,
  onConnect,
  onExternal,
  onConfirm,
  onSaved,
  notify,
}: {
  mcp: McpView;
  busy: boolean;
  onClose: () => void;
  onAction: () => void;
  onConnect: () => void;
  onExternal: (url: string) => Promise<void>;
  onConfirm: (action: "uninstall_mcp" | "rollback_mcp") => void;
  onSaved: (d: Dashboard) => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [tab, setTab] = useState<"overview" | "configure">("overview");
  const [env, setEnv] = useState<Record<string, string>>({});
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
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
  const readConfig = async () => {
    setTab("configure");
    if (loaded || !native) return;
    try {
      setEnv(
        await invoke<Record<string, string>>("get_mcp_config", { id: m.id }),
      );
      setLoaded(true);
    } catch (e) {
      notify(errorText(e), true);
    }
  };
  const save = async () => {
    if (!native) {
      notify("Configuration is saved in the desktop app.");
      return;
    }
    setSaving(true);
    try {
      onSaved(
        await invoke<Dashboard>("save_mcp_config", {
          id: m.id,
          env: Object.fromEntries(
            Object.entries(env).filter(([, value]) => value !== ""),
          ),
        }),
      );
      notify("Configuration saved for new MCP sessions.");
    } catch (e) {
      notify(errorText(e), true);
    } finally {
      setSaving(false);
    }
  };
  const notes = sourceNotes[m.id];
  return (
    <Modal title="Inside the toolkit" onClose={onClose} wide>
      <div className="details-header">
        <SourceLogo id={m.id} size="large" />
        <div>
          <span className="eyebrow">HACKING MCP / BY XIMEEEK</span>
          <h2>{m.name}</h2>
          <span className="details-status">
            {m.installed ? (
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
      <div className="detail-tabs">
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
      </div>
      {tab === "overview" ? (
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
              <strong>Node.js 22+</strong>
            </div>
            <div>
              <span>Version</span>
              <strong>
                {m.installedVersion
                  ? `v${m.installedVersion}`
                  : "Latest source"}
              </strong>
            </div>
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
          <button
            className="repo-link"
            onClick={() => void onExternal(m.repository)}
          >
            <Github size={16} />
            {m.repository.replace("https://github.com/", "")}
            <ExternalLink size={13} />
          </button>
        </div>
      ) : (
        <div className="config-fields">
          <p className="form-description">
            Optional settings for this MCP. Changes apply to new sessions. Leave
            a field empty to use the server’s default.
          </p>
          {m.configFields?.length ? (
            m.configFields.map((field) => (
              <label className="form-field" key={field.key}>
                <span>
                  {field.label || field.key}
                  {field.secret && (
                    <span className="private-label">PRIVATE</span>
                  )}
                </span>
                <input
                  type={field.secret ? "password" : "text"}
                  autoComplete="off"
                  value={env[field.key] ?? ""}
                  placeholder={
                    field.placeholder || field.defaultValue || field.key
                  }
                  onChange={(e) =>
                    setEnv((v) => ({ ...v, [field.key]: e.target.value }))
                  }
                />
                <small>{field.description}</small>
              </label>
            ))
          ) : (
            <div className="info-box">
              <Check size={16} />
              <p>
                No extra configuration is required to start this server. Some
                research features may need a browser session or optional service
                settings.
              </p>
            </div>
          )}
          {Boolean(m.configFields?.length) && (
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
          {m.installed && (
            <>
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
        {m.installed && !m.updateAvailable ? (
          <button className="button dark" onClick={onConnect} disabled={busy}>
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
  const [value, setValue] = useState("");
  const [loading, setLoading] = useState(Boolean(installed.length));
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [format, setFormat] = useState<"json" | "toml">("json");
  useEffect(() => {
    if (!native || !installed.length) return;
    invoke<string>("get_client_config", { id })
      .then(setValue)
      .catch((e) => setError(errorText(e)))
      .finally(() => setLoading(false));
  }, [id]);
  let displayValue = value;
  try {
    if (value && format === "toml") displayValue = clientConfigToml(value);
  } catch (e) {
    displayValue = errorText(e);
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(displayValue);
      setCopied(true);
      setTimeout(() => setCopied(false), 2200);
    } catch {
      notify(
        "Clipboard access is unavailable. Select the configuration and copy it manually.",
        true,
      );
    }
  };
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([displayValue], {
        type: format === "json" ? "application/json" : "application/toml",
      }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = `xim3k-mcp-config.${format === "json" ? "json" : "toml"}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify("Configuration exported.");
  };
  return (
    <Modal title="Your tools. Meet your AI." onClose={onClose} wide>
      {!installed.length ? (
        <div className="connect-empty">
          <span className="empty-icon">
            <Plug />
          </span>
          <h3>A connection starts with a tool.</h3>
          <p>
            Install an MCP from the collection, then copy its configuration into
            Claude Desktop, Cursor, or another MCP-compatible client.
          </p>
          <button className="button dark" onClick={onExplore}>
            Find your first MCP
            <ArrowRight size={14} />
          </button>
        </div>
      ) : (
        <>
          <p className="modal-description">
            Add this configuration to your client’s MCP settings. Each tool uses
            a stable launcher, so future updates keep the same connection.
          </p>
          <div className="export-formats" aria-label="Configuration format">
            <button
              className={format === "json" ? "active" : ""}
              aria-pressed={format === "json"}
              onClick={() => setFormat("json")}
            >
              Claude / Cursor<span>JSON</span>
            </button>
            <button
              className={format === "toml" ? "active" : ""}
              aria-pressed={format === "toml"}
              onClick={() => setFormat("toml")}
            >
              Codex<span>TOML</span>
            </button>
          </div>
          <div className="config-code-header">
            <span>
              <FileJson size={14} />
              {format === "json" ? "MCP configuration" : "Codex config.toml"}
            </span>
            <span>{id ? "1 server" : `${installed.length} servers`}</span>
          </div>
          {loading ? (
            <div className="loading-state">
              <LoaderCircle className="spin" size={20} />
              Preparing configuration…
            </div>
          ) : error ? (
            <div className="info-box error">
              <Info size={16} />
              <p>{error}</p>
            </div>
          ) : (
            <pre className="config-code" tabIndex={0}>
              <code>{displayValue}</code>
            </pre>
          )}
          <div className="config-tip">
            <Info size={14} />
            <span>
              {format === "toml"
                ? "Merge these server tables into your Codex config.toml."
                : "Merge these servers into your client’s MCP settings."}{" "}
              Restart your AI client after changing its configuration.
            </span>
          </div>
          <div className="modal-actions">
            <button
              className="button light"
              onClick={download}
              disabled={!value}
            >
              <ArrowDownToLine size={14} />
              Export {format === "json" ? "JSON" : "TOML"}
            </button>
            <button
              className="button dark"
              onClick={() => void copy()}
              disabled={!value}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}{" "}
              {copied ? "Copied" : "Copy configuration"}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

function Settings({
  dashboard,
  onChange,
  notify,
}: {
  dashboard: Dashboard;
  onChange: (d: Dashboard) => void;
  notify: (text: string, error?: boolean) => void;
}) {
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
        <p>Local tools, isolated versions, and a stable connection.</p>
        <div className="setting-row compact">
          <span>Node.js runtime</span>
          <strong>
            {dashboard.runtime.ready
              ? dashboard.runtime.nodeVersion || "Ready"
              : "Set up on first install"}
          </strong>
        </div>
        {dashboard.runtime.path && (
          <div className="runtime-path">{dashboard.runtime.path}</div>
        )}
        <div className="setting-row compact">
          <span>Collection owner</span>
          <strong>Ximeeek</strong>
        </div>
        <div className="setting-row compact">
          <span>Hub version</span>
          <strong>0.1.0</strong>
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
      {diagnostics && (
        <Modal
          title="Workspace diagnostics"
          wide
          onClose={() => setDiagnostics(null)}
        >
          <p className="modal-description">
            Runtime and storage information for this installation.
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
