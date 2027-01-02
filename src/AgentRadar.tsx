import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowUp,
  ChevronDown,
  Download,
  Gauge,
  Send,
  Square,
  X,
} from "lucide-react";
import { Choices, Toggle, confirmHub } from "./HubControls";
import {
  count,
  forecast,
  hasBudgetWindow,
  off,
  receipt,
  summary,
  type Budget,
  type Task,
  type Radar,
} from "./agentBudget";
import { formatTokens } from "./agentUsageModel";
import type {
  AgentProvider,
  AgentState,
  LocalReference,
  ProviderUsage,
} from "./agentModel";
import type { AgentStore } from "./agentStore";

export function useRadar(enabled: boolean) {
  const [data, set] = useState<Radar>();
  const [version, refresh] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let closed = false,
      timer: number | undefined,
      revision = 0;
    async function read() {
      timer = undefined;
      const n = ++revision;
      try {
        const result = await invoke<Radar>("agent_radar");
        if (!closed && n === revision) set(result);
      } catch {
        if (!closed) set(undefined);
      }
    }
    const sub = listen("agent-radar", () => {
      timer ??= window.setTimeout(read, 180);
    });
    void sub.then(read);
    return () => {
      closed = true;
      window.clearTimeout(timer);
      void sub.then((dispose) => dispose());
    };
  }, [enabled, version]);
  return { data, refresh: () => refresh((n) => n + 1) };
}

type EditorProps = {
  account: AgentProvider;
  usage?: ProviderUsage;
  initial: Budget;
  defaults?: boolean;
  save: (value: Budget) => Promise<void>;
};
function Editor({ account, usage, initial, defaults, save }: EditorProps) {
  const [draft, set] = useState(initial);
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const windows =
    usage?.windows.filter(
      (w) =>
        w.scope?.type === "account" &&
        (w.durationMinutes === 300 || w.durationMinutes === 10080),
    ) ?? [];
  const field = (
    label: string,
    key: "tokens" | "points" | "reserveFive" | "reserveWeek",
  ) => (
    <label>
      {label}
      <input
        inputMode="numeric"
        value={draft[key] || ""}
        placeholder="Off"
        onChange={(e) => {
          if (/^\d{0,10}$/.test(e.target.value))
            set({ ...draft, [key]: Number(e.target.value) });
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") e.preventDefault();
        }}
      />
    </label>
  );
  return (
    <section className="hub-editor">
      <strong>
        {defaults ? "Defaults & reserve" : "Task budget"} · {account.label}
      </strong>
      <div className="hub-muted">
        Best effort · reported usage can arrive late. Applies to{" "}
        {defaults ? "future tasks" : "this chat"}.
      </div>
      <div className="hub-actions">
        {[0, 5000, 25000, 100000].map((tokens) => (
          <button
            type="button"
            key={tokens}
            aria-pressed={draft.tokens === tokens && !draft.points}
            onClick={() => set({ ...draft, tokens, points: 0 })}
          >
            {tokens ? tokens / 1000 + "k" : "Off"}
          </button>
        ))}
      </div>
      {field("Reported tokens", "tokens")}
      {["api", "muse"].includes(account.kind) && (
        <small>
          Final report only. This target cannot interrupt an in-flight call.
        </small>
      )}
      {account.kind !== "api" && (
        <>
          {windows.length ? (
            <div className="hub-muted">
              {windows
                .map(
                  (w) =>
                    w.label +
                    " " +
                    w.usedPercent +
                    "% used · " +
                    (hasBudgetWindow(usage, w.durationMinutes!, Date.now())
                      ? "fresh"
                      : "last known"),
                )
                .join("  ·  ")}
            </div>
          ) : (
            <span className="hub-muted">Account quota unavailable</span>
          )}
          {(windows.length > 0 || draft.points > 0) && (
            <>
              <div className="hub-actions">
                {[300, 10080].map((m) => (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={draft.minutes === m}
                    onClick={() => set({ ...draft, minutes: m })}
                  >
                    {m === 300 ? "5 hours" : "Weekly"}
                  </button>
                ))}
              </div>
              {field("Account-wide increase (pp)", "points")}
            </>
          )}
          {defaults && (
            <>
              {field("Keep remaining · 5h (pp)", "reserveFive")}
              {field("Keep remaining · weekly (pp)", "reserveWeek")}
              <small>
                Reserves apply to all new managed tasks on this account. A fresh
                matching window is required.
              </small>
            </>
          )}
        </>
      )}
      <div className="hub-actions">
        <Toggle
          label="Stop repeated failures"
          checked={draft.stopLoops}
          onChange={(stopLoops) => set({ ...draft, stopLoops })}
        />{" "}
        Stop repeated failures
      </div>
      {error && <span role="alert">{error}</span>}
      <button
        type="button"
        className="hub-primary"
        disabled={busy}
        onClick={async () => {
          if (
            draft.tokens > 1e9 ||
            Math.max(draft.points, draft.reserveFive, draft.reserveWeek) > 100
          ) {
            fail("Use 0–100 pp and up to 1 billion tokens.");
            return;
          }
          const now = Date.now();
          if (
            (draft.points && !hasBudgetWindow(usage, draft.minutes, now)) ||
            (defaults &&
              draft.reserveFive &&
              !hasBudgetWindow(usage, 300, now)) ||
            (defaults &&
              draft.reserveWeek &&
              !hasBudgetWindow(usage, 10080, now))
          ) {
            fail(
              "Each limit needs one fresh account window. Refresh usage or clear the unavailable limit.",
            );
            return;
          }
          wait(true);
          fail("");
          try {
            await save(draft);
          } catch (e) {
            fail(String(e));
          } finally {
            wait(false);
          }
        }}
      >
        Apply {defaults ? "defaults" : "budget"}
      </button>
    </section>
  );
}

export function BudgetButton(props: EditorProps) {
  const panel = useRef<HTMLDivElement>(null);
  const [expanded, show] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const label = "Task budget · " + summary(props.initial);
  return (
    <>
      <button
        type="button"
        className="hub-shield"
        ref={button}
        title={label}
        aria-label={label}
        aria-expanded={expanded}
        aria-haspopup="dialog"
        onClick={(e) => {
          const el = panel.current!,
            rect = e.currentTarget.getBoundingClientRect();
          if (el.matches(":popover-open")) {
            el.hidePopover();
            return;
          }
          el.style.left =
            Math.max(
              8,
              Math.min(
                rect.left,
                el.ownerDocument.documentElement.clientWidth - 333,
              ),
            ) + "px";
          el.style.bottom =
            Math.max(
              8,
              el.ownerDocument.documentElement.clientHeight - rect.top + 5,
            ) + "px";
          el.style.maxHeight = Math.max(190, rect.top - 16) + "px";
          el.showPopover();
        }}
      >
        <Gauge size={18} />
      </button>
      <div
        className="hub-budget"
        ref={panel}
        popover="auto"
        role="dialog"
        aria-label="Task budget"
        onToggle={(e) => {
          const open = e.currentTarget.matches(":popover-open");
          show(open);
          if (open)
            requestAnimationFrame(() =>
              panel.current?.querySelector("button")?.focus(),
            );
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") {
            panel.current?.hidePopover();
            button.current?.focus();
          }
        }}
      >
        {expanded && (
          <Editor
            {...props}
            save={async (b) => {
              await props.save(b);
              panel.current?.hidePopover();
              button.current?.focus();
            }}
          />
        )}
      </div>
    </>
  );
}

function GaugeLine({ task: t }: { task: Task }) {
  const n = count(t);
  const fractions = t.windows.flatMap((w) =>
    w.threshold != null && !w.invalid && w.threshold > w.baseline
      ? [(w.used - w.baseline) / (w.threshold - w.baseline)]
      : [],
  );
  if (t.budget.tokens && n != null) fractions.push(n / t.budget.tokens);
  const value = Math.min(100, Math.max(0, ...fractions) * 100);
  return (
    <span className="hub-meter">
      <span>
        {n == null
          ? t.ended
            ? "Tokens N/A"
            : "Awaiting usage"
          : formatTokens(n) + " tokens"}
        {t.budget.tokens > 0 ? " / " + formatTokens(t.budget.tokens) : ""}
      </span>
      {fractions.length > 0 && (
        <span
          role="progressbar"
          aria-label="Budget consumed"
          aria-valuenow={Math.round(value)}
        >
          <i style={{ width: value + "%" }} />
        </span>
      )}
    </span>
  );
}
function Observations({ task: t, now }: { task: Task; now: number }) {
  return (
    <>
      {t.windows.map((w, i) => {
        const f = !t.ended && forecast(w, now);
        return (
          <span
            className="hub-muted"
            key={i}
            title={
              "Account-wide · resets " + new Date(w.reset).toLocaleString()
            }
          >
            {w.minutes === 300 ? "5h" : "Weekly"} ·{" "}
            {w.invalid
              ? "Window changed"
              : w.baseline +
                " → " +
                w.used +
                "%" +
                (w.threshold != null ? " / " + w.threshold + "%" : "")}
            {!t.ended && now - w.checked >= 60000 ? " · stale" : ""}
            {f &&
              " · ~" +
                f.perHour.toFixed(1) +
                " pp/h · " +
                (f.empty
                  ? "empty around " + new Date(f.empty).toLocaleTimeString()
                  : "reset first")}
          </span>
        );
      })}
      {t.loopWarning && (
        <span role="alert">
          Possible loop · six failed tools repeated a sequence within five
          minutes without an observed edit.
        </span>
      )}
    </>
  );
}
export function LiveActions({
  task,
  queue,
  store,
  tray,
  refs,
  accepted,
  refresh,
}: {
  task: Task;
  queue: Radar["queue"][string];
  store: AgentStore;
  tray: HTMLElement;
  refs: LocalReference[];
  accepted: () => void;
  refresh: () => void;
}) {
  const [notice, set] = useState("");
  const [busy, wait] = useState(false);
  const sending = useRef(false);
  const doc = tray.ownerDocument;
  async function act(action: string, id = crypto.randomUUID() as string) {
    if (sending.current || !tray.isConnected) return;
    const editing = action === "cancel" || action === "first";
    const text =
      doc.querySelector<HTMLTextAreaElement>("textarea[data-testid=text-input]")
        ?.value ?? "";
    if (!editing && Number(tray.dataset.uploadCount) > 0) {
      set(
        "Keep uploaded attachments for the next ordinary turn. Nothing sent.",
      );
      return;
    }
    if (!editing && !text.trim() && !refs.length) {
      set("Type a message first.");
      return;
    }
    sending.current = true;
    wait(true);
    try {
      await store.control(task.session, {
        task: task.id,
        generation: task.generation,
        account: task.account,
        action,
        id,
        text: editing ? "" : text,
        paths: editing ? [] : refs.map((r) => r.path),
      });
      if (!editing) {
        accepted();
        if (tray.isConnected)
          doc.defaultView?.dispatchEvent(
            new CustomEvent("hub-consumed", { detail: text }),
          );
      }
      set(
        action === "steer"
          ? "Steer accepted · " + text.slice(0, 75)
          : action === "replace"
            ? "Waiting for confirmed stop"
            : editing
              ? "Queue updated"
              : "Queued",
      );
      refresh();
    } catch (error) {
      set(String(error));
    } finally {
      sending.current = false;
      wait(false);
    }
  }
  const native = ["pi", "codex"].includes(task.kind);
  return (
    <div data-hub-running="" className="hub-live">
      <div className="hub-actions">
        <strong className={task.warning ? "hub-alert" : ""}>
          {task.warning && !task.stopped ? "Near budget" : task.status}
        </strong>
        <GaugeLine task={task} />
        <Observations task={task} now={Date.now()} />
      </div>
      {!task.stopped && !task.parent && (
        <div className="hub-actions">
          <button
            type="button"
            disabled={busy || !native}
            title={
              native
                ? "Inject input into this turn"
                : "This transport only supports queueing"
            }
            onClick={() => void act("steer")}
          >
            Steer now
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void act("queue")}
          >
            Queue
          </button>
          {task.kind === "codex" && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void act("replace")}
            >
              Interrupt &amp; send
            </button>
          )}
        </div>
      )}
      {queue.map((q) => (
        <div key={q.id} className="hub-actions">
          <span>Queued · {q.preview}</span>
          <button
            type="button"
            aria-label="Move to front"
            onClick={() => void act("first", q.id)}
          >
            <ArrowUp size={13} />
          </button>
          <button
            type="button"
            aria-label="Cancel queued message"
            onClick={() => void act("cancel", q.id)}
          >
            <X size={13} />
          </button>
        </div>
      ))}
      {notice && <small role="status">{notice}</small>}
    </div>
  );
}

async function exportReceipt(t: Task, doc: Document) {
  const lines = receipt(t);
  if (
    !(await confirmHub(
      "Private PNG preview · identifiers, model aliases, paths and messages excluded\n\n" +
        lines.join("\n"),
      "Save PNG",
      doc,
    ))
  )
    return;
  const canvas = doc.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 170 + lines.length * 50;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#15171a";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#e2ece9";
  ctx.font = "600 36px Segoe UI";
  ctx.fillText("xim3k Hub   /   Agent receipt", 56, 79);
  ctx.font = "26px Segoe UI";
  lines.forEach((line, i) => {
    ctx.fillStyle = i === 2 ? "#7ed9bf" : "#d4d5da";
    ctx.fillText(line, 56, 148 + i * 50, 1080);
  });
  await invoke("agent_save_receipt", { png: canvas.toDataURL().split(",")[1] });
}

export function TaskManager({
  data,
  state,
  usage,
  store,
  open,
}: {
  data: Radar;
  state: AgentState;
  usage: Readonly<Record<string, ProviderUsage>>;
  store: AgentStore;
  open: (id: string) => void;
}) {
  const [account, choose] = useState("");
  const [active, toggle] = useState(false);
  const [sort, order] = useState("tokens");
  const [now, tick] = useState(Date.now);
  const [notice, set] = useState("");
  const [editing, edit] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const selected = state.providers.find((p) => p.id === account);
  const rows = data.tasks.filter(
    (t) => (!account || t.account === account) && (!active || !t.ended),
  );
  if (sort === "tokens")
    rows.sort((a, b) => (count(b) ?? -1) - (count(a) ?? -1));
  return (
    <section className="hub-radar">
      <div className="hub-actions">
        <strong>Usage &amp; Budgets</strong>
        <small>Managed tasks · {rows.length}</small>
      </div>
      <div className="hub-actions">
        <Choices
          label="Account"
          options={[
            { value: "", label: "All accounts" },
            ...state.providers.map((p) => ({
              value: p.id,
              label: p.kind + " · " + p.label,
            })),
          ]}
          value={account}
          onChange={(v) => {
            choose(v);
            edit(false);
          }}
        />
        <Choices
          label="Sort"
          options={[
            { value: "tokens", label: "Most tokens" },
            { value: "time", label: "Newest" },
          ]}
          value={sort}
          onChange={order}
        />
        <Toggle label="Active only" checked={active} onChange={toggle} /> Active
        {selected && (
          <button type="button" onClick={() => edit(!editing)}>
            Defaults &amp; reserve
          </button>
        )}
      </div>
      {!selected && (
        <small className="hub-muted">
          Choose an account to configure default budgets and reserves.
        </small>
      )}
      {editing && selected && (
        <Editor
          defaults
          account={selected}
          usage={usage[account]}
          initial={data.defaults[account] ?? off}
          save={async (b) => {
            await store.budget(account, null, b);
            edit(false);
            set("Saved for future tasks.");
          }}
        />
      )}
      {notice && <span role="status">{notice}</span>}
      {!rows.length && (
        <p className="hub-muted">
          No matching tasks. New turns appear here as they start.
        </p>
      )}
      {rows.map((t) => {
        const session = state.projects
          .flatMap((p) => p.sessions)
          .find((s) => s.id === t.session);
        const duration = Math.max(
          1,
          Math.floor(((t.ended ?? now) - t.started) / 1000),
        );
        const n = count(t);
        const managed =
          session && !t.parent && session.providerInstanceId === t.account;
        return (
          <details key={t.id + t.started}>
            <summary>
              <ChevronDown size={14} />
              <span>
                <b>
                  {t.parent ? "↳ " : ""}
                  {session?.title || "Archived task"}
                </b>
                <small
                  title={state.projects.find((p) => p.id === t.project)?.name}
                >
                  {state.projects.find((p) => p.id === t.project)?.name} ·{" "}
                  {t.kind} · {t.model || "Default"} · {t.effort || "Auto"}
                </small>
              </span>
              <GaugeLine task={t} />
              <span>
                {t.status}
                <small>
                  {duration}s ·{" "}
                  {n == null ? "N/A" : (n / duration).toFixed(1) + " tok/s"}
                </small>
              </span>
            </summary>
            <article>
              <Observations task={t} now={now} />
              <div className="hub-receipt">
                {[
                  ["Uncached input", t.usage?.inputTokens],
                  ["Output", t.usage?.outputTokens],
                  ["Reasoning in output", t.usage?.reasoningTokens],
                  ["Cache reads", t.usage?.cacheReadTokens || undefined],
                  ["Cache writes", t.usage?.cacheWriteTokens || undefined],
                  ["Tools observed", t.tools || undefined],
                ].map(([label, value]) => (
                  <div key={label}>
                    <small>{label}</small>
                    <b>{value?.toLocaleString() ?? "N/A"}</b>
                  </div>
                ))}
              </div>
              <div>{receipt(t)[6]}</div>
              <div>{receipt(t)[7]}</div>
              <small>
                {new Date(t.started).toLocaleString()} ·{" "}
                {t.retries ? t.retries + " retries" : "Retries N/A"} · Quota is
                shared account-wide.
              </small>
              <div className="hub-actions">
                {managed && !t.ended && !t.stopped && (
                  <button
                    type="button"
                    onClick={async (e) => {
                      if (
                        await confirmHub(
                          "Interrupt this task and clear its unsent queue?",
                          "Interrupt",
                          e.currentTarget.ownerDocument,
                        )
                      )
                        await store
                          .budget(t.account, t.session, t.budget, t.id, true)
                          .catch((e) => set(String(e)));
                    }}
                  >
                    <Square size={13} /> Interrupt
                  </button>
                )}
                {managed && (
                  <button type="button" onClick={() => open(t.session)}>
                    <Send size={13} />{" "}
                    {t.status === "Interrupted"
                      ? "Resume in chat"
                      : "Open chat"}
                  </button>
                )}
                {t.ended && (
                  <button
                    type="button"
                    onClick={(e) =>
                      void exportReceipt(
                        t,
                        e.currentTarget.ownerDocument,
                      ).catch(() => set("Could not save this receipt."))
                    }
                  >
                    <Download size={14} /> Preview PNG
                  </button>
                )}
              </div>
            </article>
          </details>
        );
      })}
    </section>
  );
}
