import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentStore } from "./agentStore";
import { findSession } from "./agentModel";
import { chatSessionId } from "./librechatSettingsContext";

const commands = [
  ["status", "Show this conversation’s status and model"],
  ["compact", "Compact a connected idle Codex thread"],
  ["model", "Open the model and account picker"],
  ["permissions", "Focus the permission selector"],
  ["usage", "Refresh account limits and token totals"],
  ["new", "Open a new conversation"],
  ["stop", "Interrupt the current turn"],
  ["help", "Show Hub commands"],
] as const;
type Name = (typeof commands)[number][0];
export function matches(text: string) {
  return /^\/[a-z]*$/i.test(text)
    ? commands.filter(([name]) => name.startsWith(text.slice(1).toLowerCase()))
    : [];
}

export function HubCommands({
  node,
  store,
  account,
}: {
  node: HTMLElement;
  store: AgentStore;
  account?: string;
}) {
  const [query, search] = useState("");
  const [index, select] = useState(0);
  const [detail, show] = useState("");
  const doc = node.ownerDocument;
  const items = matches(query);
  const view = doc.defaultView!;
  const sid = chatSessionId(view.location);
  const current = () => findSession(store.getSnapshot().state, sid);
  const field = () =>
    doc.querySelector<HTMLTextAreaElement>(
      'textarea[data-testid="text-input"]',
    );
  function disabled(name: Name) {
    const session = current();
    if (name === "compact")
      return (
        !session?.providerSessionId ||
        session.status === "running" ||
        !!session.parentSessionId ||
        !store
          .getSnapshot()
          .state.providers.some(
            (p) =>
              p.id === session.providerInstanceId &&
              p.kind === "codex" &&
              p.id === account,
          )
      );
    return (
      (name === "stop" && current()?.status !== "running") ||
      (name === "permissions" && !node.querySelector("select:enabled")) ||
      (name === "usage" && !account)
    );
  }
  function execute(name: Name) {
    const input = field();
    if (
      !input ||
      input.value !== query ||
      chatSessionId(view.location) !== sid ||
      disabled(name)
    )
      return;
    const setter = Object.getOwnPropertyDescriptor(
      (view as Window & typeof globalThis).HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    if (!setter) return;
    setter.call(input, "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    search("");
    const session = current();
    switch (name) {
      case "compact":
        show("Compacting the Codex thread…");
        void store
          .compact(sid)
          .then(() =>
            show("Codex confirmed compaction. Local history is preserved."),
          )
          .catch(() =>
            show(
              "Compaction was not confirmed. Check the live Codex thread before retrying.",
            ),
          );
        break;
      case "stop":
        void store.interrupt(sid);
        break;
      case "model":
        doc
          .querySelector<HTMLElement>('[data-testid="model-selector-button"]')
          ?.click();
        break;
      case "permissions":
        node.querySelector("select")?.focus();
        break;
      case "new":
        view.history.pushState(null, "", "/librechat/c/new");
        view.dispatchEvent(new PopStateEvent("popstate"));
        break;
      case "status":
        show(
          session
            ? [
                session.status,
                session.effectiveModel || session.model || "Default model",
                session.mode,
              ]
                .filter(Boolean)
                .join(" · ")
            : "New conversation",
        );
        break;
      case "usage":
        if (account) {
          show("Checking usage…");
          void store
            .refreshUsage(account, true)
            .then(() => {
              const data = store.getSnapshot().usage[account];
              show(
                data
                  ? [
                      data.totals.inputTokens.toLocaleString() +
                        " input tokens",
                      data.totals.outputTokens.toLocaleString() +
                        " output tokens",
                      ...data.windows.map(
                        (w) => w.label + " " + w.usedPercent + "% used",
                      ),
                      data.unavailable,
                      data.error,
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : "No usage reported",
              );
            })
            .catch(() => show("Could not refresh usage"));
        }
        break;
      case "help":
        show(commands.map(([n, d]) => "/" + n + "  " + d).join("\n"));
        break;
    }
  }
  useEffect(() => {
    function input(e: Event) {
      const target = field();
      if (!target || target !== e.target) return;
      show("");
      search(matches(target.value).length ? target.value : "");
      select(0);
    }
    function key(e: KeyboardEvent) {
      if (
        e.target !== field() ||
        e.isComposing ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.shiftKey
      )
        return;
      if (e.key === "Escape" && (query || detail)) {
        search("");
        show("");
      } else if (!items.length) return;
      else if (e.key === "ArrowDown" || e.key === "ArrowUp")
        select(
          (index + items.length + (e.key === "ArrowUp" ? -1 : 1)) %
            items.length,
        );
      else if (e.key === "Enter") execute(items[index][0]);
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    doc.addEventListener("input", input, true);
    doc.addEventListener("keydown", key, true);
    return () => {
      doc.removeEventListener("input", input, true);
      doc.removeEventListener("keydown", key, true);
    };
  });
  if (!items.length && !detail) return null;
  const rect = field()?.getBoundingClientRect();
  if (!rect) return null;
  return createPortal(
    <div
      className="fixed z-50 max-h-80 overflow-auto rounded-xl border border-border-light bg-surface-primary p-2 text-sm text-text-primary shadow-xl"
      style={{
        bottom: view.innerHeight - rect.top + 8,
        left: rect.left,
        width: Math.min(390, rect.width),
      }}
      aria-label="Hub commands"
    >
      {detail ? (
        <div role="status" className="whitespace-pre-line p-2">
          <button
            type="button"
            className="float-right"
            aria-label="Dismiss"
            onClick={() => show("")}
          >
            ×
          </button>
          {detail}
        </div>
      ) : (
        items.map(([name, description], i) => (
          <button
            type="button"
            key={name}
            className={
              "flex w-full items-center gap-2 rounded-lg p-2 text-left disabled:opacity-50 " +
              (index === i ? "bg-surface-hover" : "")
            }
            disabled={disabled(name)}
            onMouseEnter={() => select(i)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => execute(name)}
          >
            <strong className="min-w-24">/{name}</strong>
            <span className="text-xs">{description}</span>
          </button>
        ))
      )}
    </div>,
    doc.body,
  );
}
