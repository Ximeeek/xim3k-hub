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
export type AppUpdatePhase = "idle" | "checking" | "current" | "available" | "downloading" | "verifying" | "ready" | "preparing" | "installing" | "error";
export interface AppUpdateState {
  phase: AppUpdatePhase;
  automatic: boolean;
  version: string | null;
  progress: number | null;
  checkedAt: number | null;
  error: string | null;
  dismissed: boolean;
}
export interface UpdateAdapter {
  restore(): Promise<AppUpdatePackage | null>;
  check(): Promise<AppUpdatePackage | null>;
  prepare(): Promise<void>;
  cancel(): Promise<void>;
  restart(): Promise<void>;
  saveAutomatic(value: boolean): void;
  now(): number;
  saveDismissed?(versions: string[]): void;
}

/** One shared controller prevents duplicate checks/downloads across React remounts. */
export class AppUpdateController {
  private state: AppUpdateState;
  private listeners = new Set<() => void>();
  private candidate: AppUpdatePackage | null = null;
  private inFlight = false;
  private restoration: Promise<void> | null = null;
  private pendingCheck: Promise<void> | null = null;
  private lastCheck = -Infinity;
  private retryAt = 0;
  private failures = 0;
  private rateLimited = false;
  private dismissed = new Set<string>();

  automaticDelay = (interval: number) => Math.max(0,
    this.lastCheck + interval - this.adapter.now(), this.retryAt - this.adapter.now());
  isDismissed = (version: string) => this.dismissed.has(version);
  dismiss = (version: string) => {
    this.dismissed.add(version);
    this.adapter.saveDismissed?.([...this.dismissed]);
    this.publish({ dismissed: true });
  };

  constructor(private adapter: UpdateAdapter, automatic = true, dismissed: string[] = []) {
    this.dismissed = new Set(dismissed);
    this.state = { phase: "idle", automatic, version: null, progress: null, checkedAt: null, error: null, dismissed: false };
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
        this.publish({ phase: "ready", version: cached.version, progress: 100, error: null, dismissed: this.isDismissed(cached.version) });
      }
    } catch {
      // Missing/corrupt caches are discarded natively. A storage error must not
      // prevent a fresh explicit check, or disclose local filesystem details.
    }
  }
  check = (manual = false) => {
    if (this.pendingCheck) return Promise.resolve();
    const check = this.runCheck(manual);
    this.pendingCheck = check;
    void check.finally(() => { this.pendingCheck = null; });
    return check;
  };

  private async runCheck(manual: boolean) {
    await this.restore();
    if (this.inFlight || this.state.phase === "ready" ||
        (!manual && (!this.state.automatic || this.automaticDelay(45_000) > 0)) ||
        (manual && this.rateLimited && this.retryAt > this.adapter.now())) return;
    this.inFlight = true;
    this.lastCheck = this.adapter.now();
    const previous = this.candidate;
    if (!previous) this.publish({ phase: "checking", progress: null, error: null });
    try {
      const candidate = await this.adapter.check();
      if (!manual && !this.state.automatic) {
        await candidate?.close();
        if (!previous) this.publish({ phase: "idle" });
        return;
      }
      this.failures = 0;
      this.rateLimited = false;
      this.retryAt = 0;
      await previous?.close().catch(() => undefined);
      this.candidate = candidate;
      this.publish({
        phase: candidate ? candidate.cached ? "ready" : "available" : "current",
        version: candidate?.version ?? null, progress: candidate?.cached ? 100 : null,
        checkedAt: this.adapter.now(), error: null,
        dismissed: candidate ? this.isDismissed(candidate.version) : false,
      });
    } catch (failure) {
      const rateLimit = /^APP_UPDATE_RATE_LIMIT:(\d+)$/.exec(failure instanceof Error ? failure.message : String(failure));
      this.lastCheck = this.adapter.now();
      this.rateLimited = Boolean(rateLimit);
      this.failures = rateLimit ? 0 : this.failures + 1;
      const delay = rateLimit ? Math.max(60, Number(rateLimit[1])) * 1000
        : Math.min(15 * 60_000, 60_000 * 2 ** (this.failures - 1));
      this.retryAt = this.lastCheck + delay;
      this.publish({ phase: previous ? "available" : "error", error: rateLimit
        ? "GitHub is limiting update checks. The hub will try again when the limit expires."
        : "Could not check for updates. Check your connection and try again." });
    } finally {
      this.inFlight = false;
    }
  }

  download = async () => {
    await this.pendingCheck;
    if (this.inFlight || !this.candidate || this.state.phase !== "available") return;
    this.inFlight = true;
    let received = 0;
    let total: number | undefined;
    this.publish({ phase: "downloading", progress: null, error: null });
    try {
      await this.candidate.download((event) => {
        if (event.event === "Started") {
          received = 0;
          total = event.data.contentLength;
        } else if (event.event === "Progress") {
          received += Math.max(0, event.data.chunkLength);
          this.publish({ progress: total && total > 0 ? Math.min(99, received / total * 100) : null });
        } else {
          this.publish({ phase: "verifying", progress: null });
        }
      }, { timeout: 120_000 });
      this.publish({ phase: "ready", progress: 100 });
    } catch {
      const invalid = this.candidate;
      this.candidate = null;
      await invalid.close().catch(() => undefined);
      this.publish({ phase: "error", version: null, progress: null,
        error: "The update could not be downloaded or verified. Check for updates and try again." });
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
          : "Update paused. Finish active chats, provider sign-ins, pending MCP calls, or hub operations. If an older connection cannot be monitored, restart its AI client, then retry. Your tools were not stopped." });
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
