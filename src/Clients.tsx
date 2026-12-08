import { useEffect, useId, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ClientMark } from "./ClientMark";
import { Tooltip } from "./Tooltip";
import { ClientRestartDialog } from "./ClientRestartDialog";
import type { RestartPrompt } from "./ClientRestartDialog";
import { displayLocalPath } from "./privacy";
import { clientRefreshInstruction, clientRefreshLabel, clientRefreshNeedsAction, clientRefreshPending } from "./clientRefresh";
import { connectionScopeKey, reconcileClientScan } from "./connectionView";
import "./client-connections.css";
import {
  AlertCircle,
  ArrowDownToLine,
  ArrowRight,
  Check,
  CheckCheck,
  ChevronDown,
  Code2,
  Copy,
  Eye,
  EyeOff,
  FileJson,
  FolderOpen,
  Info,
  LoaderCircle,
  Monitor,
  Plug,
  PlugZap,
  RefreshCw,
  ScanLine,
  ShieldCheck,
  Terminal,
  Undo2,
} from "lucide-react";
import {
  aiClientStatus,
  clientConfigToml,
  clientConfigVscode,
  errorText,
} from "./model";
import type {
  AiClient,
  ClientConnectionResult,
  ClientScan,
  ClientRuntime,
  McpView,
} from "./model";

const native = isTauri();
type Notify = (text: string, error?: boolean) => void;
type Props = {
  installed: McpView[];
  id?: string;
  notify: Notify;
  onExplore: () => void;
  compact?: boolean;
};

export function surfaceLabel(name: string): { label: string; description?: string } {
  return name === "IDE"
    ? { label: "ADP", description: "Agentic Development Platform integration" }
    : { label: name };
}

function Surface({ name }: { name: string }) {
  const { label, description } = surfaceLabel(name);
  const Icon = /CLI|terminal/i.test(name)
    ? Terminal
    : /IDE|code|editor/i.test(name)
      ? Code2
      : Monitor;
  const badge = (
    <span className="ai-surface" aria-label={description}>
      <Icon size={10} aria-hidden="true" />
      {label}
    </span>
  );
  return description ? <Tooltip title="Agentic Development Platform"
    content="An AI workspace with an editor and coding agents. This badge identifies the client's app integration; CLI and desktop connections are listed separately.">{badge}</Tooltip> : badge;
}

function ClientCard({
  client,
  installedCount,
  busy,
  operation,
  refreshing,
  expanded,
  onToggle,
  onConnect,
  onUndo,
  onDisconnect,
  onFolder,
  onReviewRestart,
}: {
  client: AiClient;
  installedCount: number;
  busy: string | null;
  operation: "connect" | "undo" | "disconnect";
  refreshing: boolean;
  expanded: boolean;
  onToggle: () => void;
  onConnect: () => void;
  onUndo: () => void;
  onDisconnect: () => void;
  onFolder: () => void;
  onReviewRestart: () => void;
}) {
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const disconnectButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const detailsButton = useRef<HTMLButtonElement>(null);
  const cardId = useId().replace(/:/g, "");
  useEffect(() => {
    if (confirmingDisconnect) confirmButton.current?.focus();
  }, [confirmingDisconnect]);
  useEffect(() => {
    if (!client.disconnectAvailable) setConfirmingDisconnect(false);
  }, [client.disconnectAvailable]);
  const status = aiClientStatus(client, installedCount);
  const writing = busy === client.id;
  const ready = client.canConnect;
  const configured =
    (client.connected.length > 0 || Boolean(client.autoSyncEnabled)) &&
    client.added.length === 0 &&
    !client.conflicts.length && !client.problem;
  const enrolledWithoutServers = configured && installedCount === 0;
  const refreshPending = configured && client.runtime?.running === true && clientRefreshPending(client.runtime);
  const refreshActionNeeded = configured && client.runtime?.running === true && clientRefreshPending(client.runtime) && clientRefreshNeedsAction(client.runtime);
  const detailsId = `${cardId}-details`;
  const disconnectId = `${cardId}-disconnect`;
  return (
    <div
      className={`ai-client-card ${expanded ? "is-expanded" : ""} ${client.detected ? "is-detected" : ""}`}
      aria-busy={writing}
      data-client-id={client.id}
    >
      <div className="ai-client-main">
        <ClientMark id={client.id} running={client.runtime?.running} name={client.name} />
        <div className="ai-client-copy">
          <div className="ai-client-name">
            <h3>{client.name}</h3>
            <span className={`ai-status ${status.tone}`}>
              <i />
              {status.label}
            </span>
          </div>
          <p>{client.description}</p>
          <div className="ai-surfaces">
            {client.surfaces.map((surface) => (
              <Surface key={surface} name={surface} />
            ))}
          </div>
        </div>
        <div className="ai-client-actions">
          <button
            className={`button ${refreshActionNeeded ? "ai-restart-button" : configured ? "ai-configured-button" : "dark"}`}
            disabled={!ready && !configured && !writing}
            aria-disabled={Boolean(busy) || refreshing || (!ready && !refreshActionNeeded)}
            onClick={() => {
              if (busy || refreshing) return;
              if (refreshActionNeeded) onReviewRestart();
              else if (ready) onConnect();
            }}
            aria-label={
              writing
                ? `${operation === "undo" ? "Restoring" : operation === "disconnect" ? "Disconnecting" : "Connecting"} ${client.name}`
                : refreshActionNeeded
                  ? `${client.name} ${clientRefreshLabel(client.runtime).toLowerCase()}`
                : configured
                  ? `${client.name} ${enrolledWithoutServers ? "connected" : "configured"}`
                  : `Connect to ${client.name}`
            }
          >
            {writing ? (
              <LoaderCircle className="spin" size={14} />
            ) : refreshActionNeeded ? (
              <RefreshCw size={14} />
            ) : configured ? (
              <CheckCheck size={14} />
            ) : (
              <Plug size={14} />
            )}
            {writing
              ? operation === "undo"
                ? "Restoring…"
                : operation === "disconnect" ? "Disconnecting…" : "Saving…"
              : refreshActionNeeded
                ? clientRefreshLabel(client.runtime)
              : client.runtime?.refresh?.mode === "automatic" && refreshPending
                ? "Auto refresh"
              : configured
                ? enrolledWithoutServers ? "Connected" : "Configured"
                : "Connect"}
            {!writing && !configured && <ArrowRight size={13} />}
          </button>
          <div className="ai-secondary-actions">
            <button
              ref={detailsButton}
              className="ai-details-toggle"
              aria-expanded={expanded}
              aria-controls={detailsId}
              onClick={onToggle}
            >
              Details
              <ChevronDown size={12} />
            </button>
            {client.disconnectAvailable && (
              <button
                ref={disconnectButton}
                className="ai-disconnect-button"
                onClick={() => setConfirmingDisconnect(true)}
                disabled={Boolean(busy) || refreshing}
                aria-label={`Disconnect hub MCPs from ${client.name}`}
                aria-expanded={confirmingDisconnect}
                aria-controls={disconnectId}
              >
                Disconnect
              </button>
            )}
          </div>
        </div>
      </div>
      {confirmingDisconnect && (
        <div className="ai-disconnect-confirm" id={disconnectId} role="group" aria-label={`Confirm disconnection from ${client.name}`}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            setConfirmingDisconnect(false);
            disconnectButton.current?.focus();
          }}>
          <div>
            <strong>Disconnect the hub from {client.name}?</strong>
            <p>Only unchanged entries added by this hub are removed. Entries you edited and other settings stay in place. Automatic additions stop for this client.</p>
          </div>
          <div className="ai-disconnect-confirm-actions">
            <button className="button light" onClick={() => {
              setConfirmingDisconnect(false);
              disconnectButton.current?.focus();
            }} disabled={Boolean(busy)}>Cancel</button>
            <button ref={confirmButton} className="button danger" onClick={() => {
              detailsButton.current?.focus();
              setConfirmingDisconnect(false);
              onDisconnect();
            }} disabled={Boolean(busy) || refreshing}>
              <PlugZap size={13} aria-hidden="true" />
              Disconnect hub MCPs
            </button>
          </div>
        </div>
      )}
      {expanded && (
        <div className="ai-client-details" id={detailsId}>
          <div className="ai-config-location">
            <span>{client.format} · User configuration</span>
            <code>{displayLocalPath(client.configPath)}</code>
          </div>
          {client.problem && (
            <div className="ai-inline-problem" role="alert">
              <AlertCircle size={14} />
              <p>{client.problem}</p>
            </div>
          )}
          {client.undoProblem && (
            <div className="ai-inline-problem">
              <Undo2 size={14} />
              <p>{client.undoProblem}</p>
            </div>
          )}
          {client.disconnectProblem && (
            <div className="ai-inline-problem">
              <ShieldCheck size={14} />
              <p>{client.disconnectProblem}</p>
            </div>
          )}
          {client.conflicts.length > 0 && (
            <div className="ai-inline-problem">
              <ShieldCheck size={14} />
              <p>
                Existing entries are kept:{" "}
                <strong>{client.conflicts.join(", ")}</strong>. Resolve these
                names in your client before reconnecting.
              </p>
            </div>
          )}
          {(client.connected.length > 0 || client.added.length > 0) && (
            <div className="ai-change-counts">
              {client.added.length > 0 && (
                <span>
                  <span className="ai-count plus">+{client.added.length}</span>
                  missing {client.added.length === 1 ? "server" : "servers"} to
                  add
                </span>
              )}
              {client.connected.length > 0 && (
                <span>
                  <Check size={12} />
                  {client.connected.length} already configured
                </span>
              )}
            </div>
          )}
          {client.autoSyncEnabled && (
            <p className="ai-enrollment-hint">
              <Check size={13} aria-hidden="true" />
              New MCP installations are added automatically. Refresh behavior depends on this client's MCP controls.
            </p>
          )}
          <p className="ai-restart-hint">
            <Info size={13} />
            {client.runtime?.refresh ? clientRefreshInstruction(client.runtime) : client.restartHint}
          </p>
          {!configured && clientRefreshPending(client.runtime) && clientRefreshNeedsAction(client.runtime) && (
            <button className="ai-text-button" onClick={onReviewRestart} disabled={Boolean(busy) || refreshing}>
              <RefreshCw size={13} /> Review refresh
            </button>
          )}
          {client.evidence.length > 0 && (
            <p className="ai-detection-evidence">
              Detected from {displayLocalPath(client.evidence.join(" · "))}
            </p>
          )}
          <div className="ai-detail-actions">
            <button
              className="ai-text-button"
              onClick={onFolder}
              disabled={Boolean(busy)}
            >
              <FolderOpen size={13} />
              Open config folder
            </button>
            {client.undoAvailable && (
              <button
                className="ai-text-button undo"
                onClick={onUndo}
                disabled={Boolean(busy)}
              >
                <Undo2 size={13} />
                Undo last connection
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function Connections({
  installed,
  id,
  notify,
  onExplore,
  compact = false,
}: Props) {
  const connectionId = useId().replace(/:/g, "");
  const [tab, setTab] = useState<"automatic" | "manual">("automatic");
  const [manualVisited, setManualVisited] = useState(false);
  const tabsRef = useRef<HTMLDivElement>(null);
  const panelsRef = useRef<HTMLDivElement>(null);
  const [scan, setScan] = useState<ClientScan | null>(null);
  const [loading, setLoading] = useState(native);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [operation, setOperation] = useState<"connect" | "undo" | "disconnect">("connect");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showOther, setShowOther] = useState(false);
  const [result, setResult] = useState<ClientConnectionResult | null>(null);
  const [notice, setNotice] = useState("");
  const [noticeWarning, setNoticeWarning] = useState(false);
  const [restartPrompt, setRestartPrompt] = useState<RestartPrompt | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState("");
  const sequence = useRef(0);
  const activeScans = useRef(0);
  const writing = useRef(false);
  const listedClients = useRef(new Set<string>());
  const scopeKey = connectionScopeKey(installed.map((server) => server.id));
  const scope = id ? installed.filter((server) => server.id === id) : installed;
  const scopeName = id
    ? scope[0]?.name || "Selected MCP"
    : installed.length ? "All installed MCPs" : "Future MCP installations";
  const selectTab = (next: "automatic" | "manual") => {
    // Move focus before the old panel becomes inert, including its inline links.
    if (panelsRef.current?.contains(document.activeElement)) {
      tabsRef.current?.querySelector<HTMLButtonElement>(`[data-setup-tab="${next}"]`)?.focus();
    }
    if (next === "manual") setManualVisited(true);
    setTab(next);
  };
  const refresh = async (background = false) => {
    if (!native || (background && (activeScans.current > 0 || writing.current))) return;
    ++activeScans.current;
    const request = ++sequence.current;
    if (!background) {
      setLoading(true);
      setError("");
    }
    try {
      const found = await invoke<ClientScan>("detect_ai_clients", { id });
      if (request === sequence.current) {
        for (const client of found.clients) {
          if (client.detected) listedClients.current.add(client.id);
        }
        setScan((current) => reconcileClientScan(current, found));
      }
    } catch (e) {
      if (request === sequence.current && !background) setError(errorText(e));
    } finally {
      --activeScans.current;
      if (request === sequence.current) setLoading(false);
    }
  };
  const refreshLatest = useRef(refresh);
  refreshLatest.current = refresh;
  useEffect(() => {
    const check = () => {
      if (!writing.current && !document.hidden) void refreshLatest.current(true);
    };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    const timer = window.setInterval(check, 5000);
    return () => {
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
      window.clearInterval(timer);
    };
  }, []);
  const reviewRestart = (client: AiClient) => {
    const runtime = client.runtime;
    if (!runtime || !clientRefreshPending(runtime) || !clientRefreshNeedsAction(runtime)) return;
    setRestartError("");
    setRestartPrompt({ id: client.id, name: client.name, runtime });
  };
  useEffect(() => {
    setResult(null);
    setNotice("");
    void refresh();
    return () => {
      ++sequence.current;
    };
  }, [id, scopeKey]);
  const connect = async (client: AiClient) => {
    if (!native || writing.current || loading) return;
    writing.current = true;
    ++sequence.current;
    setOperation("connect");
    setBusy(client.id);
    setError("");
    setResult(null);
    setNotice("");
    setNoticeWarning(false);
    try {
      const connected = await invoke<ClientConnectionResult>(
        "connect_ai_client",
        { clientId: client.id, id },
      );
      setResult(connected);
      notify(connected.message, connected.conflicts.length > 0);
      await refresh();
      if (connected.runtime?.refreshRequired && connected.runtime.running && clientRefreshNeedsAction(connected.runtime)) {
        setRestartError("");
        setRestartPrompt({ id: client.id, name: client.name, runtime: connected.runtime });
      }
    } catch (e) {
      const message = errorText(e);
      setError(message);
      notify(message, true);
      await refresh();
      // Keep a failed write visible after a successful rescan.
      setError(message);
    } finally {
      writing.current = false;
      setBusy(null);
    }
  };
  const restartClient = async () => {
    if (!restartPrompt || restarting || writing.current) return;
    writing.current = true;
    ++sequence.current;
    setRestarting(true);
    setRestartError("");
    try {
      const restarted = await invoke<{ message: string; runtime: ClientRuntime }>(
        "restart_ai_client", { clientId: restartPrompt.id },
      );
      await refresh();
      notify(restarted.message, restarted.runtime.refreshRequired);
      if (restarted.runtime.refreshRequired) {
        setRestartPrompt((current) => current && { ...current, runtime: restarted.runtime });
        setRestartError(restarted.message);
      } else setRestartPrompt(null);
    } catch (e) {
      setRestartError(errorText(e));
      await refresh();
    } finally {
      writing.current = false;
      setRestarting(false);
    }
  };
  const undo = async (client: AiClient) => {
    if (!native || writing.current || loading) return;
    writing.current = true;
    ++sequence.current;
    setOperation("undo");
    setBusy(client.id);
    setError("");
    setResult(null);
    setNotice("");
    setNoticeWarning(false);
    try {
      const undone = await invoke<{ clientId: string; message: string }>(
        "undo_ai_client",
        { clientId: client.id },
      );
      setNotice(undone.message);
      notify(undone.message);
      await refresh();
    } catch (e) {
      const message = errorText(e);
      await refresh();
      setError(message);
      notify(message, true);
    } finally {
      writing.current = false;
      setBusy(null);
    }
  };
  const disconnect = async (client: AiClient) => {
    if (!native || writing.current || loading) return;
    writing.current = true;
    ++sequence.current;
    setOperation("disconnect");
    setBusy(client.id);
    setError("");
    setResult(null);
    setNotice("");
    setNoticeWarning(false);
    try {
      const disconnected = await invoke<{
        clientId: string;
        removed: string[];
        retained: string[];
        message: string;
      }>("disconnect_ai_client", { clientId: client.id });
      setNotice(disconnected.message);
      setNoticeWarning(disconnected.retained.length > 0);
      notify(disconnected.message, disconnected.retained.length > 0);
      await refresh();
    } catch (e) {
      const message = errorText(e);
      await refresh();
      setError(message);
      notify(message, true);
    } finally {
      writing.current = false;
      setBusy(null);
    }
  };
  const folder = async (client: AiClient) => {
    try {
      await invoke("open_ai_client_config", { clientId: client.id });
    } catch (e) {
      notify(errorText(e), true);
    }
  };
  const clients = scan?.clients || [];
  const detected = clients.filter((client) =>
    listedClients.current.has(client.id),
  );
  const others = clients.filter(
    (client) => !listedClients.current.has(client.id),
  );
  const detectedCount = clients.filter((client) => client.detected).length;
  const count = scope.length;
  const renderClient = (client: AiClient) => (
    <ClientCard
      key={client.id}
      client={client}
      installedCount={count}
      busy={busy}
      operation={operation}
      refreshing={loading}
      expanded={expanded === client.id}
      onToggle={() =>
        setExpanded((current) => (current === client.id ? null : client.id))
      }
      onConnect={() => void connect(client)}
      onUndo={() => void undo(client)}
      onDisconnect={() => void disconnect(client)}
      onFolder={() => void folder(client)}
      onReviewRestart={() => reviewRestart(client)}
    />
  );
  return (
    <section
      className={`ai-connections ${compact ? "compact" : ""}`}
      aria-label="AI client connections"
    >
      {restartPrompt && (
        <ClientRestartDialog client={restartPrompt} busy={restarting} error={restartError}
          onLater={() => { if (!restarting) setRestartPrompt(null); }}
          onRestart={() => void restartClient()} />
      )}
      <div className="ai-connection-intro">
        <div className="ai-intro-symbol">
          <Plug size={compact ? 20 : 23} strokeWidth={1.6} />
        </div>
        <div>
          <h2>
            {compact
              ? "A familiar AI. A better toolkit."
              : "Your tools, wherever you work."}
          </h2>
          <p>Connect once. New MCP installs join your connected AI clients automatically.</p>
        </div>
        {!compact && (
          <span className="ai-local-label">
            <span />
            ON THIS COMPUTER
          </span>
        )}
      </div>
      <div
        ref={tabsRef}
        className="ai-connection-tabs"
        role="tablist"
        aria-label="Connection method"
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
            return;
          event.preventDefault();
          const next =
            event.key === "Home"
              ? "automatic"
              : event.key === "End"
                ? "manual"
                : tab === "automatic"
                  ? "manual"
                  : "automatic";
          selectTab(next);
          event.currentTarget
            .querySelector<HTMLButtonElement>(`[data-setup-tab="${next}"]`)
            ?.focus();
        }}
      >
        <button
          role="tab"
          tabIndex={tab === "automatic" ? 0 : -1}
          aria-selected={tab === "automatic"}
          aria-controls={`${connectionId}-automatic-client-panel`}
          id={`${connectionId}-automatic-client-tab`}
          data-setup-tab="automatic"
          onClick={() => selectTab("automatic")}
        >
          <ScanLine size={14} />
          Automatic setup{detectedCount > 0 && <span>{detectedCount}</span>}
        </button>
        <button
          role="tab"
          tabIndex={tab === "manual" ? 0 : -1}
          aria-selected={tab === "manual"}
          aria-controls={`${connectionId}-manual-client-panel`}
          id={`${connectionId}-manual-client-tab`}
          data-setup-tab="manual"
          onClick={() => selectTab("manual")}
        >
          <Code2 size={14} />
          Manual setup
        </button>
      </div>
      <div className="ai-setup-panels" ref={panelsRef}>
        <div
          role="tabpanel"
          id={`${connectionId}-automatic-client-panel`}
          aria-labelledby={`${connectionId}-automatic-client-tab`}
          data-active={tab === "automatic"}
          aria-hidden={tab !== "automatic"}
          inert={tab !== "automatic"}
          tabIndex={tab === "automatic" ? 0 : -1}
        >
          <div className="ai-connection-scope">
            <span>
              <span className="ai-scope-dot" />
              {scopeName}
              <span className="ai-scope-count">
                {scope.length} {scope.length === 1 ? "server" : "servers"}
              </span>
            </span>
            <span>{count ? "Only missing entries are added" : "Connect now, install MCPs later"}</span>
          </div>
          <div className="ai-safety-strip">
            <ShieldCheck size={17} />
            <p>
              <strong>Your settings stay yours.</strong> Existing entries are
              kept. A backup is saved before every change.
            </p>
          </div>
          {!native ? (
            <div className="ai-state-card">
              <Monitor size={28} strokeWidth={1.4} />
              <h3>Detection lives in the desktop app.</h3>
              <p>
                This browser preview cannot inspect your installed clients or
                change their settings. Open xim3k hub on your computer to
                connect.
              </p>
            </div>
          ) : (
            <>
              <div className="ai-list-heading">
                <div>
                  <h3>Your clients</h3>
                  <span aria-live="polite">
                    {loading
                      ? "Checking this computer…"
                      : `${detectedCount} ${detectedCount === 1 ? "configuration" : "configurations"} found`}
                  </span>
                </div>
                <button
                  className="ai-text-button"
                  onClick={() => void refresh()}
                  disabled={loading || Boolean(busy)}
                >
                  <RefreshCw size={13} className={loading ? "spin" : ""} />
                  {loading ? "Scanning" : "Scan again"}
                </button>
              </div>
              {loading && !scan ? (
                <div className="ai-scan-loading">
                  <LoaderCircle size={23} className="spin" />
                  <div>
                    <strong>Finding your AI clients</strong>
                    <span>
                      Checking known installation and configuration locations.
                    </span>
                  </div>
                </div>
              ) : detected.length ? (
                <div className="ai-client-list">
                  {detected.map(renderClient)}
                </div>
              ) : (
                !error && (
                  <div className="ai-state-card">
                    <ScanLine size={28} strokeWidth={1.4} />
                    <h3>No clients detected yet.</h3>
                    <p>
                      Install a supported AI client, then scan again. For a
                      custom location or remote environment, use manual setup.
                    </p>
                    <button
                      className="ai-text-button"
                      onClick={() => selectTab("manual")}
                    >
                      Open manual setup
                      <ArrowRight size={13} />
                    </button>
                  </div>
                )
              )}
              {!count && (
                <div className="ai-first-tool">
                  <span>Connect your AI now. MCPs you install later are added automatically.</span>
                  <button className="ai-text-button" onClick={onExplore}>
                    Discover MCPs
                    <ArrowRight size={13} />
                  </button>
                </div>
              )}
              {others.length > 0 && (
                <div className="ai-other-clients">
                  <button
                    className="ai-other-toggle"
                    aria-expanded={showOther}
                    onClick={() => setShowOther(!showOther)}
                  >
                    <span>
                      Other supported clients<span>{others.length}</span>
                    </span>
                    <ChevronDown
                      size={14}
                      className={showOther ? "rotate" : ""}
                    />
                  </button>
                  {showOther && (
                    <div className="ai-client-list">
                      {others.map(renderClient)}
                    </div>
                  )}
                </div>
              )}
              <div
                className="ai-feedback-slot"
                aria-live="polite"
                aria-atomic="true"
              >
                {error ? (
                  <div className="ai-feedback error" role="alert">
                    <AlertCircle size={17} />
                    <div>
                      <strong>Connection needs attention</strong>
                      <p>{error}</p>
                    </div>
                  </div>
                ) : result ? (
                  <div
                    className={`ai-feedback ${result.conflicts.length ? "error" : "success"}`}
                    role="status"
                  >
                    {result.conflicts.length ? (
                      <AlertCircle size={18} />
                    ) : (
                      <CheckCheck size={18} />
                    )}
                    <div>
                      <strong>
                        {result.conflicts.length
                          ? "Some entries need attention."
                          : result.added.length
                            ? "Connection saved."
                            : !count ? "Automatic connection enabled." : "Configuration is up to date."}
                      </strong>
                      <p>{result.message}</p>
                      {result.backupPath && (
                        <small>
                          Backup saved · Open Details to undo this connection.
                        </small>
                      )}
                    </div>
                  </div>
                ) : notice ? (
                  <div className={`ai-feedback ${noticeWarning ? "error" : "success"}`} role="status">
                    {noticeWarning ? <ShieldCheck size={17} /> : <CheckCheck size={17} />}
                    <p>{notice}</p>
                  </div>
                ) : null}
              </div>
              <p className="ai-detection-footnote">
                <Info size={12} />
                Local user configurations only. Remote, WSL and custom profiles
                can use manual setup. Connecting enables automatic additions for future installs;
                Undo pauses them; Disconnect removes unchanged hub entries and pauses future additions.
                Restart your AI client to load configuration changes when required.
                Green dots indicate running clients, not MCP calls.
              </p>
            </>
          )}
        </div>
        <div
          role="tabpanel"
          id={`${connectionId}-manual-client-panel`}
          aria-labelledby={`${connectionId}-manual-client-tab`}
          data-active={tab === "manual"}
          aria-hidden={tab !== "manual"}
          inert={tab !== "manual"}
          tabIndex={tab === "manual" ? 0 : -1}
        >
          {manualVisited && <ManualSetup
            installed={scope}
            id={id}
            notify={notify}
            onExplore={onExplore}
          />}
        </div>
      </div>
    </section>
  );
}

function ManualSetup({
  installed,
  id,
  notify,
  onExplore,
}: Omit<Props, "compact">) {
  const [value, setValue] = useState("");
  const [loading, setLoading] = useState(Boolean(installed.length) && native);
  const [copied, setCopied] = useState(false);
  const [showLocalPaths, setShowLocalPaths] = useState(false);
  const [error, setError] = useState("");
  const [format, setFormat] = useState<"json" | "toml" | "vscode">("json");
  const scopeKey = connectionScopeKey(installed.map((server) => server.id));
  useEffect(() => {
    let active = true;
    if (!native || !installed.length) return;
    setLoading(true);
    setError("");
    invoke<string>("get_client_config", { id })
      .then((result) => {
        if (active) setValue(result);
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [id, scopeKey]);
  let displayValue = value;
  let displayError = "";
  try {
    if (value && format === "toml") displayValue = clientConfigToml(value);
    if (value && format === "vscode") displayValue = clientConfigVscode(value);
  } catch (e) {
    displayError = errorText(e);
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(displayValue);
      setCopied(true);
      setTimeout(() => setCopied(false), 2200);
    } catch {
      setShowLocalPaths(true);
      notify(
        "Full paths are now visible. Select the configuration and copy it manually.",
        true,
      );
    }
  };
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([displayValue], {
        type: format === "toml" ? "application/toml" : "application/json",
      }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `xim3k-mcp-config.${format === "toml" ? "toml" : "json"}`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify("Configuration exported.");
  };
  if (!installed.length)
    return (
      <div className="ai-state-card">
        <Plug size={28} strokeWidth={1.4} />
        <h3>A connection starts with a tool.</h3>
        <p>
          Install an MCP from the collection to generate its stable launch
          configuration.
        </p>
        <button className="button dark" onClick={onExplore}>
          Find your first MCP
          <ArrowRight size={14} />
        </button>
      </div>
    );
  return (
    <div className="ai-manual-setup">
      <p className="ai-manual-description">
        Use a custom location or another MCP client. Merge these entries into
        your existing configuration and keep its other settings. Account names
        are hidden in this preview. It refreshes when installed MCPs change.
        Exported configurations are snapshots; clients without hub integration
        need the updated entries copied or imported again.
      </p>
      <div className="export-formats" aria-label="Configuration format">
        <button
          className={format === "json" ? "active" : ""}
          aria-pressed={format === "json"}
          onClick={() => setFormat("json")}
        >
          Standard JSON<span>mcpServers</span>
        </button>
        <button
          className={format === "toml" ? "active" : ""}
          aria-pressed={format === "toml"}
          onClick={() => setFormat("toml")}
        >
          Codex<span>TOML</span>
        </button>
        <button
          className={format === "vscode" ? "active" : ""}
          aria-pressed={format === "vscode"}
          onClick={() => setFormat("vscode")}
        >
          VS Code editor JSON<span>servers</span>
        </button>
      </div>
      <div className="config-code-header">
        <span>
          <FileJson size={14} />
          {format === "toml"
            ? "Codex config.toml"
            : format === "vscode"
              ? "VS Code user mcp.json"
              : "MCP configuration"}
        </span>
        <span>
          {installed.length} {installed.length === 1 ? "server" : "servers"}
        </span>
        <button
          className="ai-text-button"
          aria-pressed={showLocalPaths}
          onClick={() => setShowLocalPaths((shown) => !shown)}
        >
          {showLocalPaths ? <EyeOff size={13} /> : <Eye size={13} />}
          {showLocalPaths ? "Hide local paths" : "Show local paths"}
        </button>
      </div>
      {loading ? (
        <div className="loading-state">
          <LoaderCircle className="spin" size={20} />
          Preparing configuration…
        </div>
      ) : error || displayError ? (
        <div className="info-box error" role="alert">
          <Info size={16} />
          <p>{error || displayError}</p>
        </div>
      ) : (
        <pre className="config-code" tabIndex={0}>
          <code>
            {(showLocalPaths ? displayValue : displayLocalPath(displayValue)) ||
              "Open the desktop app to export your installed MCPs."}
          </code>
        </pre>
      )}
      <div className="config-tip">
        <Info size={14} />
        <span>
          {format === "toml"
            ? "Merge these server tables into your Codex config.toml."
            : format === "vscode"
              ? "VS Code uses its editor-managed servers format. Other clients can use Standard JSON or Codex TOML."
              : "For clients that use the mcpServers JSON format, including Claude, Cursor and Antigravity."}{" "}
          Restart or reload the client after changing its configuration.
        </span>
      </div>
      <div className="modal-actions">
        <button
          className="button light"
          onClick={download}
          disabled={!value || Boolean(displayError)}
        >
          <ArrowDownToLine size={14} />
          Export {format === "toml" ? "TOML" : "JSON"}
        </button>
        <button
          className="button dark"
          onClick={() => void copy()}
          disabled={!value || Boolean(displayError)}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
          {copied ? "Copied" : "Copy configuration"}
        </button>
      </div>
    </div>
  );
}
