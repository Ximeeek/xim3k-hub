/** The native updater verifies the package signature before download() resolves. */
export interface AppUpdatePackage {
  version: string;
  cached?: boolean;
  download(onEvent: (event: UpdateDownloadEvent) => void, options: { timeout: number }): Promise<void>;
  install(options: { restartAfterInstall: boolean }): Promise<void>;
  close(): Promise<void>;
}
export type UpdateDownloadEvent =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };
export type AppUpdatePhase = "idle" | "checking" | "current" | "downloading" | "verifying" | "ready" | "preparing" | "installing" | "error";
export interface AppUpdateState {
  phase: AppUpdatePhase;
  automatic: boolean;
  version: string | null;
  progress: number | null;
  checkedAt: number | null;
  error: string | null;
}
export interface UpdateAdapter {
  restore(): Promise<AppUpdatePackage | null>;
  check(): Promise<AppUpdatePackage | null>;
  prepare(): Promise<void>;
  cancel(): Promise<void>;
  restart(): Promise<void>;
  saveAutomatic(value: boolean): void;
  now(): number;
}

/** One shared controller prevents duplicate checks/downloads across React remounts. */
export class AppUpdateController {
  private state: AppUpdateState;
  private listeners = new Set<() => void>();
  private candidate: AppUpdatePackage | null = null;
  private inFlight = false;
  private restoration: Promise<void> | null = null;

  constructor(private adapter: UpdateAdapter, automatic = true) {
    this.state = { phase: "idle", automatic, version: null, progress: null, checkedAt: null, error: null };
  }
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(patch: Partial<AppUpdateState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
  setAutomatic = (automatic: boolean) => {
    this.adapter.saveAutomatic(automatic);
    this.publish({ automatic });
  };
  /** Local restore runs even with automatic network checks disabled. */
  restore = () => this.restoration ??= this.restoreCached();
  private async restoreCached() {
    try {
      const cached = await this.adapter.restore();
      if (cached) {
        this.candidate = cached;
        this.publish({ phase: "ready", version: cached.version, progress: 100, error: null });
      }
    } catch {
      // Missing/corrupt caches are discarded natively. A storage error must not
      // prevent a fresh explicit check, or disclose local filesystem details.
    }
  }
  check = async (manual = false) => {
    await this.restore();
    if (this.inFlight || this.candidate || (!manual && !this.state.automatic)) return;
    this.inFlight = true;
    this.publish({ phase: "checking", progress: null, error: null, version: null });
    let candidate: AppUpdatePackage | null = null;
    try {
      candidate = await this.adapter.check();
      if (!manual && !this.state.automatic) {
        await candidate?.close();
        candidate = null;
        this.publish({ phase: "idle" });
        return;
      }
      if (!candidate) {
        this.publish({ phase: "current", checkedAt: this.adapter.now() });
        return;
      }
      if (candidate.cached) {
        this.candidate = candidate;
        candidate = null;
        this.publish({ phase: "ready", version: this.candidate.version, progress: 100, checkedAt: this.adapter.now() });
        return;
      }
      let received = 0;
      let total: number | undefined;
      this.publish({ phase: "downloading", version: candidate.version, progress: null });
      await candidate.download((event) => {
        if (event.event === "Started") {
          received = 0;
          total = event.data.contentLength;
        } else if (event.event === "Progress") {
          received += Math.max(0, event.data.chunkLength);
          this.publish({ progress: total && total > 0 ? Math.min(99, received / total * 100) : null });
        } else {
          // A Finished event precedes signature verification in the native plugin.
          this.publish({ phase: "verifying", progress: null });
        }
      }, { timeout: 120_000 });
      this.candidate = candidate;
      candidate = null;
      this.publish({ phase: "ready", progress: 100, checkedAt: this.adapter.now() });
    } catch {
      try { await candidate?.close(); } catch { /* No unsigned candidate is retained. */ }
      this.publish({ phase: "error", progress: null,
        error: "The update could not be checked, downloaded, or verified. Your current version is unchanged. Try again when you are online." });
    } finally {
      this.inFlight = false;
    }
  };
  install = async (busy: boolean) => {
    if (this.inFlight || !this.candidate || this.state.phase !== "ready") return;
    if (busy) {
      this.publish({ error: "Finish the current hub operation before restarting to update." });
      return;
    }
    this.inFlight = true;
    this.publish({ phase: "preparing", error: null });
    let prepared = false;
    try {
      await this.adapter.prepare();
      prepared = true;
      this.publish({ phase: "installing" });
      await this.candidate.install({ restartAfterInstall: true });
      // Windows exits in install(); this is the native fallback on other platforms.
      await this.adapter.restart();
    } catch (error) {
      if (prepared && (error === "APP_UPDATE_CACHE_INVALID" || (error instanceof Error && error.message === "APP_UPDATE_CACHE_INVALID"))) {
        const invalid = this.candidate;
        this.candidate = null;
        try { await invalid?.close(); } catch { /* A stale resource is safe to discard. */ }
        this.publish({ phase: "error", version: null, progress: null,
          error: "The saved update is missing or no longer passes verification. Check app updates to download a verified copy again." });
      } else {
        this.publish({ phase: "ready", error: prepared
          ? "The installer could not start. The verified update is still ready; try again."
          : "Update paused. Finish pending MCP calls or hub operations. If an older connection cannot be monitored, restart its AI client, then retry. Your tools were not stopped." });
      }
    } finally {
      if (prepared) {
        try { await this.adapter.cancel(); } catch {
          this.publish({ error: "Restart the hub before trying another update. Its update lock could not be released." });
        }
      }
      this.inFlight = false;
    }
  };
}
