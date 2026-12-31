import { confirmHub } from "./HubControls";
import { useEffect, useState, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import type { AgentSnapshot, AgentStore } from "./agentStore";

export function usedInstallations({ state, providerKinds }: AgentSnapshot) {
  const used = new Set(
    state.projects.flatMap((project) =>
      project.sessions.map((s) => s.providerInstanceId),
    ),
  );
  const kinds = new Set(
    state.providers
      .filter((p) => p.enabled !== false && used.has(p.id))
      .map((p) => p.kind),
  );
  return providerKinds.filter(
    (p) => p.installed && p.kind !== "api" && kinds.has(p.kind),
  );
}

export function ProviderAlerts({ store }: { store: AgentStore }) {
  const updates = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().updates,
  );
  const [selected, select] = useState("");
  const [dismissed, dismiss] = useState(new Set<object>());
  useEffect(() => {
    let closed = false,
      running = false,
      next = 0,
      failures = 0;
    let timer: number;
    const schedule = (delay: number) => {
      clearTimeout(timer);
      next = Date.now() + delay;
      timer = window.setTimeout(check, delay);
    };
    async function check() {
      if (closed || running) return;
      const minutes = Number(localStorage.getItem("provider-interval") ?? 30);
      if (![15, 30, 60].includes(minutes)) return;
      if (store.getSnapshot().loading) {
        schedule(5000);
        return;
      }
      running = true;
      let failed = false;
      for (const { kind } of usedInstallations(store.getSnapshot())) {
        if (closed) return;
        const result = await store.checkProviderUpdate(kind).catch(() => null);
        if (!result || result.error) failed = true;
      }
      running = false;
      failures = failed ? Math.min(failures + 1, 3) : 0;
      if (!closed)
        schedule(minutes * 60000 * 2 ** failures * (1 + Math.random() * 0.1));
    }
    const focus = () => {
      if (Date.now() >= next) void check();
    };
    const reset = () => schedule(1000);
    const activation = listen<string>(
      "provider-update-activated",
      ({ payload }) => {
        if (
          closed ||
          !store.getSnapshot().providerKinds.some((k) => k.kind === payload)
        )
          return;
        select(payload);
        void store.checkProviderUpdate(payload).catch(() => {});
      },
    );
    schedule(12000);
    window.addEventListener("focus", focus);
    window.addEventListener("provider-schedule", reset);
    return () => {
      closed = true;
      clearTimeout(timer);
      window.removeEventListener("focus", focus);
      window.removeEventListener("provider-schedule", reset);
      void activation.then((stop) => stop());
    };
  }, [store]);

  const entries = Object.entries(updates ?? {});
  const chosen =
    entries.find(([, job]) => job.running) ??
    entries.find(([kind]) => kind === selected) ??
    entries.find(([kind, job]) => {
      const status = job.status;
      if (job.completed || job.failure) return !dismissed.has(job);
      return (
        status?.outdated &&
        status.installed &&
        status.available &&
        localStorage.getItem("provider-dismiss-" + kind) !== status.available
      );
    });
  const [kind, job] = chosen ?? [];
  const status = job?.status;
  useEffect(() => {
    if (
      !kind ||
      !status?.outdated ||
      !status.available ||
      !status.installed ||
      localStorage.getItem("provider-toasts") !== "on" ||
      localStorage.getItem("provider-notified-" + kind) === status.available
    )
      return;
    localStorage.setItem("provider-notified-" + kind, status.available);
    void invoke("agent_notify", {
      kind: "providerUpdate",
      ticket: kind,
      sessionId: "",
    }).catch(() => {});
  }, [kind, status]);
  if (!kind || !job) return null;
  const label =
    store.getSnapshot().providerKinds.find((k) => k.kind === kind)?.label ??
    kind;
  return (
    <div className="app-update-banner" role="status">
      <strong>{label}</strong>
      {job.running ? (
        <>
          <progress /> Updating and verifying…
        </>
      ) : (
        <>
          {job.failure ||
            (job.completed
              ? "Installed " + status?.installed
              : status?.outdated
                ? "Update available · " + status.available
                : "Installed " + status?.installed)}
          {status?.canUpdate && (
            <button
              className="button"
              onClick={async () => {
                if (
                  await confirmHub(
                    "Update " +
                      label +
                      " to " +
                      status.available +
                      " for all accounts?",
                  )
                )
                  void store.updateProvider(kind).catch(() => {});
              }}
            >
              {job.failure ? "Retry" : "Update"}
            </button>
          )}
          {status?.outdated && !status.canUpdate && status.instructions && (
            <button
              className="button"
              onClick={() => void store.openProviderInstructions(kind)}
            >
              Manual update
            </button>
          )}
          <button
            className="button"
            onClick={() => {
              if (status?.available)
                localStorage.setItem(
                  "provider-dismiss-" + kind,
                  status.available,
                );
              dismiss(
                (previous) => new Set([...previous].slice(-20).concat(job)),
              );
              select("");
            }}
          >
            Dismiss
          </button>
        </>
      )}
    </div>
  );
}
