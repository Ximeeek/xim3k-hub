import { describe, expect, it, vi } from "vitest";
import { AppUpdateController } from "./appUpdateController";
import type { AppUpdatePackage, UpdateAdapter, UpdateDownloadEvent } from "./appUpdateController";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture(automatic = true) {
  const candidate = { version: "0.6.0", download: vi.fn(async () => {}), install: vi.fn(async () => {}), close: vi.fn(async () => {}) } satisfies AppUpdatePackage;
  const adapter: UpdateAdapter = { check: vi.fn(async () => candidate), prepare: vi.fn(async () => {}), cancel: vi.fn(async () => {}),
    restart: vi.fn(async () => {}), saveAutomatic: vi.fn(), now: () => 1234 };
  const controller = new AppUpdateController(adapter, automatic);
  return { candidate, adapter, controller };
}
describe("signed application update lifecycle", () => {
  it("reports the current version without a download when no newer version exists", async () => {
    const { adapter, candidate, controller } = fixture();
    adapter.check = vi.fn(async () => null);
    await controller.check(true);
    expect(controller.snapshot()).toMatchObject({ phase: "current", checkedAt: 1234 });
    expect(candidate.download).not.toHaveBeenCalled();
  });
  it("coalesces simultaneous checks and never installs in the background", async () => {
    const { adapter, candidate, controller } = fixture();
    const wait = deferred<AppUpdatePackage | null>();
    adapter.check = vi.fn(() => wait.promise);
    const first = controller.check();
    await controller.check(true);
    expect(adapter.check).toHaveBeenCalledTimes(1);
    wait.resolve(candidate);
    await first;
    expect(candidate.download).toHaveBeenCalledTimes(1);
    expect(candidate.install).not.toHaveBeenCalled();
    expect(controller.snapshot().phase).toBe("ready");
    await controller.check(true);
    expect(adapter.check).toHaveBeenCalledTimes(1);
  });
  it("keeps completion below 100 until signature verification actually resolves", async () => {
    const { adapter, candidate, controller } = fixture();
    const wait = deferred<void>();
    candidate.download = vi.fn(async (event: (e: UpdateDownloadEvent) => void) => {
      event({ event: "Started", data: { contentLength: 100 } });
      event({ event: "Progress", data: { chunkLength: 100 } });
      expect(controller.snapshot().progress).toBe(99);
      event({ event: "Finished" });
      await wait.promise;
    }) as typeof candidate.download;
    const run = controller.check();
    await Promise.resolve();
    expect(controller.snapshot()).toMatchObject({ phase: "verifying", progress: null });
    expect(adapter.prepare).not.toHaveBeenCalled();
    wait.resolve(); await run;
    expect(controller.snapshot()).toMatchObject({ phase: "ready", progress: 100 });
  });
  it("closes and refuses a package whose signature or download fails", async () => {
    const { adapter, candidate, controller } = fixture();
    candidate.download.mockRejectedValueOnce(new Error("Invalid signature with a private local path"));
    await controller.check();
    await controller.install(false);
    expect(candidate.close).toHaveBeenCalledTimes(1);
    expect(candidate.install).not.toHaveBeenCalled();
    expect(adapter.prepare).not.toHaveBeenCalled();
    expect(controller.snapshot().phase).toBe("error");
    expect(controller.snapshot().error).not.toContain("private local path");
  });
  it("leaves failed checks retryable", async () => {
    const { adapter, controller } = fixture();
    vi.mocked(adapter.check).mockRejectedValueOnce(new Error("offline"));
    await controller.check();
    expect(controller.snapshot().phase).toBe("error");
    await controller.check(true);
    expect(controller.snapshot().phase).toBe("ready");
  });
  it("honors automatic opt-out while allowing an explicit manual check", async () => {
    const { adapter, controller } = fixture(false);
    await controller.check();
    expect(adapter.check).not.toHaveBeenCalled();
    await controller.check(true);
    expect(controller.snapshot().phase).toBe("ready");
  });
  it("closes a late automatic response if checking was disabled meanwhile", async () => {
    const { adapter, candidate, controller } = fixture();
    const wait = deferred<AppUpdatePackage | null>();
    adapter.check = vi.fn(() => wait.promise);
    const run = controller.check();
    controller.setAutomatic(false);
    wait.resolve(candidate); await run;
    expect(candidate.close).toHaveBeenCalled();
    expect(candidate.download).not.toHaveBeenCalled();
    expect(controller.snapshot().phase).toBe("idle");
    expect(adapter.saveAutomatic).toHaveBeenCalledWith(false);
  });
  it("blocks restart during frontend operations and active native sessions", async () => {
    const { adapter, candidate, controller } = fixture();
    await controller.check();
    await controller.install(true);
    expect(adapter.prepare).not.toHaveBeenCalled();
    vi.mocked(adapter.prepare).mockRejectedValueOnce(new Error("active MCP"));
    await controller.install(false);
    expect(candidate.install).not.toHaveBeenCalled();
    expect(adapter.cancel).not.toHaveBeenCalled();
    expect(controller.snapshot()).toMatchObject({ phase: "ready" });
  });
  it("releases the native lease after a failed installer start and permits retry", async () => {
    const { adapter, candidate, controller } = fixture();
    candidate.install.mockRejectedValueOnce(new Error("installer could not start"));
    await controller.check();
    await controller.install(false);
    expect(controller.snapshot().phase).toBe("ready");
    expect(adapter.cancel).toHaveBeenCalledTimes(1);
    await controller.install(false);
    expect(candidate.install).toHaveBeenCalledTimes(2);
    expect(adapter.restart).toHaveBeenCalledTimes(1);
  });
  it("prevents repeated apply clicks while a native idle check is pending", async () => {
    const { adapter, candidate, controller } = fixture();
    const wait = deferred<void>();
    adapter.prepare = vi.fn(() => wait.promise);
    await controller.check();
    const run = controller.install(false);
    await controller.install(false);
    expect(adapter.prepare).toHaveBeenCalledTimes(1);
    wait.resolve(); await run;
    expect(candidate.install).toHaveBeenCalledTimes(1);
  });
});
