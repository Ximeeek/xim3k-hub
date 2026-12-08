import { useEffect, useSyncExternalStore } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { ArrowDownToLine, Check, LoaderCircle, RefreshCw, ShieldCheck } from "lucide-react";
import { AppUpdateController } from "./appUpdateController";
import { checkAppUpdate, restoreAppUpdate } from "./nativeAppUpdates";
import { APP_VERSION } from "./version";
import "./app-updates.css";

const native = isTauri();
const preferenceKey = "xim3k-hub:app-updates";
function automaticPreference() {
  try { return localStorage.getItem(preferenceKey) !== "off"; } catch { return true; }
}
const controller = new AppUpdateController({
  check: checkAppUpdate,
  restore: restoreAppUpdate,
  prepare: () => invoke("prepare_app_update"),
  cancel: () => invoke("cancel_app_update"),
  restart: relaunch,
  saveAutomatic: (value) => { try { localStorage.setItem(preferenceKey, value ? "on" : "off"); } catch { /* Session choice still applies. */ } },
  now: Date.now,
}, automaticPreference());

export function useAppUpdates() {
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot, controller.snapshot);
  return { state, check: controller.check, install: controller.install, setAutomatic: controller.setAutomatic };
}
export type AppUpdates = ReturnType<typeof useAppUpdates>;

/** Mounted once above navigation, so switching pages cannot reset a download. */
export function AppUpdateScheduler() {
  const { state } = useAppUpdates();
  useEffect(() => {
    if (native) void controller.restore();
  }, []);
  useEffect(() => {
    if (!native || !state.automatic) return;
    const timer = window.setTimeout(() => void controller.check(), 8000);
    const interval = window.setInterval(() => void controller.check(), 6 * 60 * 60 * 1000);
    return () => { clearTimeout(timer); clearInterval(interval); };
  }, [state.automatic]);
  return null;
}

export function AppUpdateNotice({ updates, onOpen }: { updates: AppUpdates; onOpen: () => void }) {
  const { state } = updates;
  const label = state.phase === "ready" ? `App v${state.version} ready`
    : state.phase === "downloading" ? "Downloading app update"
      : state.phase === "verifying" ? "Verifying app update"
        : state.phase === "preparing" ? "Preparing app update"
          : state.phase === "installing" ? "Installing app update"
            : state.phase === "error" ? "App update needs attention" : null;
  if (!label) return null;
  return <button className="app-update-notice" onClick={onOpen} aria-label="Review application update">
    {["downloading", "verifying", "preparing", "installing"].includes(state.phase)
      ? <LoaderCircle size={13} className="spin" /> : <ArrowDownToLine size={13} />}{label}
  </button>;
}

export function AppUpdateSettings({ updates, busy, overview = false }: { updates: AppUpdates; busy: boolean; overview?: boolean }) {
  const { state } = updates;
  const working = ["checking", "downloading", "verifying", "preparing", "installing"].includes(state.phase);
  const ready = ["ready", "preparing", "installing"].includes(state.phase);
  const downloading = state.phase === "downloading";
  const status = state.phase === "checking" ? "Checking GitHub releases…"
    : state.phase === "downloading" ? `Downloading v${state.version}${state.progress === null ? "…" : ` · ${Math.floor(state.progress)}%`}`
      : state.phase === "verifying" ? "Verifying the update signature…"
        : state.phase === "ready" ? `v${state.version} is verified and ready.`
          : state.phase === "preparing" ? "Checking unfinished MCP requests before restarting…"
            : state.phase === "installing" ? "Opening the installer. The hub will restart…"
              : state.phase === "current" ? "You have the latest published version."
                : state.phase === "error" ? "Update needs attention."
                  : "Updates come from the official GitHub release.";
  return <section className={`settings-panel app-update-panel${overview ? " app-update-overview" : ""}`} aria-label="Application updates">
    <div className="settings-section-icon"><ArrowDownToLine size={20} /></div>
    <h2>{overview ? "Application update" : "A hub that stays up to date."}</h2>
    <p>{overview ? "Update xim3k hub here. MCP package updates are listed below." : "Application updates are separate from your MCP updates."}</p>
    {!overview && <div className="setting-row">
      <div><h3>Automatic app updates</h3><p>Check on startup and every six hours. Download verified releases.<br />You choose when to restart and install.</p></div>
      <button className={`switch ${state.automatic ? "on" : ""}`} role="switch"
        aria-label="Automatic app updates" aria-checked={state.automatic} disabled={!native || state.phase === "preparing" || state.phase === "installing"}
        onClick={() => updates.setAutomatic(!state.automatic)}><span /></button>
    </div>}
    <div className="app-update-status" role="status" aria-live="polite" aria-busy={working}>
      {working ? <LoaderCircle size={16} className="spin" /> : state.phase === "ready" || state.phase === "current" ? <Check size={16} /> : <ShieldCheck size={16} />}
      <span>{native ? status : "App updates are available in the installed desktop app."}</span>
    </div>
    <div className="app-update-progress-slot">
      <div className={`app-update-track${downloading ? " is-active" : ""}`} role={downloading ? "progressbar" : undefined}
        aria-label={downloading ? "Application update download" : undefined} aria-hidden={!downloading}
        aria-valuemin={downloading ? 0 : undefined} aria-valuemax={downloading ? 100 : undefined}
        aria-valuenow={downloading && state.progress !== null ? Math.floor(state.progress) : undefined}>
        <span style={{ width: state.progress === null ? "100%" : `${state.progress}%` }} /><i className="progress-sheen" />
      </div>
    </div>
    <div className="app-update-feedback-slot">
      {state.error ? <p className="app-update-error" role="alert">{state.error}</p>
        : <p className="app-update-feedback">{ready
          ? "The verified download stays ready after you close the hub. Your MCP packages and client settings are kept."
          : "Your current version stays installed until you choose to restart and update."}</p>}
    </div>
    <div className="app-update-actions">
      <span>Installed v{APP_VERSION}</span>
      <button className={`button ${ready ? "dark" : "light"}`} disabled={!native || working || (ready && busy)}
        onClick={() => void (ready ? updates.install(busy) : updates.check(true))}>
        <RefreshCw size={13} className={working ? "spin" : ""} />{ready ? "Restart and update" : "Check app updates"}
      </button>
    </div>
    <p className="app-update-hint">Idle monitored MCP connections close for the update. Unfinished requests and unmonitored sessions must finish first.</p>
  </section>;
}
