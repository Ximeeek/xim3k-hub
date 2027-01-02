import { Toggle, Choices } from "./HubControls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Bell } from "lucide-react";
import { chatSessionId } from "./librechatSettingsContext";

const labels = {
  away: "Show only when away",
  approval: "Approval needed",
  input: "Input needed",
  done: "Task completed",
  budget:"Approaching a budget",
  paused:"Budget stop confirmed",
  unconfirmed:"Stop unconfirmed",
  loop:"Repeated failures",
  reset:"Quota window changed",
  error: "Task failed or provider stopped",
};
type Key = keyof typeof labels;
type Notice = { kind: Exclude<Key, "away">; sessionId: string; id: string };
const key = (name: Key) => "xim3k-notifications-" + name;
const enabled = (name: Key) => localStorage.getItem(key(name)) !== "off";

export function shouldNotify(
  notice: Notice,
  awayOnly: boolean,
  focused: boolean,
  current: string,
) {
  return !awayOnly || !focused || current !== notice.sessionId;
}

export function useAgentNotifications(
  native: boolean,
  open: (id: string, ticket?: string) => void,
) {
  const route = useRef(open);
  route.current = open;
  const [unread, setUnread] = useState("");
  useEffect(() => {
    if (!native) return;
    let closed = false;
    const seen = new Set<string>();
    const subscriptions = [
      listen<Notice>("agent-notice", ({ payload }) => {
        if (closed || !enabled(payload.kind)) return;
        const id = JSON.stringify([
          payload.sessionId,
          payload.id,
          payload.kind,
        ]);
        if (seen.has(id)) return;
        seen.add(id);
        if (seen.size > 256) seen.delete(seen.values().next().value!);
        const frame = document.querySelector<HTMLIFrameElement>(
          ".librechat-frame iframe",
        );
        const current = frame?.getClientRects().length
          ? chatSessionId(frame.contentWindow?.location)
          : "";
        if (
          !shouldNotify(
            payload,
            enabled("away"),
            document.hasFocus() && !document.hidden,
            current,
          )
        )
          return;
        void invoke("agent_notify", {
          kind: payload.kind,
          ticket: payload.kind === "approval" || payload.kind === "input" ? payload.id : undefined,
          sessionId: payload.sessionId,
        }).catch(() => {
          if (!closed) setUnread(payload.sessionId);
        });
      }),
      listen<{sessionId:string;ticket:string|null}>("agent-activated", async ({ payload }) => {
        const { sessionId, ticket } = payload;
        if (ticket) {
          const pending = await invoke<{ticket:string}[]>("agent_requests", {sessionId}).catch(() => []);
          if (!pending.some(item => item.ticket === ticket)) return;
        }
        if (!closed) {
          setUnread("");
          route.current(sessionId, ticket ?? undefined);
        }
      }),
    ];
    return () => {
      closed = true;
      for (const subscription of subscriptions)
        void subscription.then((dispose) => dispose());
    };
  }, [native]);
  return (
    unread && (
      <button
        className="theme-toggle"
        title="Agent activity"
        aria-label="Open agent activity"
        onClick={() => {
          route.current(unread);
          setUnread("");
        }}
      >
        <Bell size={16} />
      </button>
    )
  );
}

function Preference({ name }: { name: Key }) {
  const [checked, set] = useState(() => enabled(name));
  return (
    <label className="setting-row">
      {labels[name]}
      <Toggle label={labels[name]} checked={checked} onChange={next => {
          localStorage.setItem(key(name), next ? "on" : "off");
          set(next);
        }}
      />
    </label>
  );
}
export function NotificationSettings() {
  const [toasts, setToasts]=useState(localStorage.getItem("provider-toasts")==="on");
  const [interval,setIntervalValue]=useState(localStorage.getItem("provider-interval")??"30");
  const [status, set] = useState("");
  return (
    <section className="settings-panel">
      <div className="settings-section-icon">
        <Bell size={20} />
      </div>
      <h2>Notifications</h2>
      <p>
        Windows alerts use generic text. Keep Hub open for background work and
        click navigation.
      </p>
      {(Object.keys(labels) as Key[]).map((name) => (
        <Preference key={name} name={name} />
      ))}
      <label className="setting-row">Windows provider update alerts
        <Toggle label="Windows provider update alerts" checked={toasts}
          onChange={v=>{setToasts(v);localStorage.setItem("provider-toasts",v?"on":"off");}}/>
      </label>
      <label className="setting-row">Check used providers
        <Choices label="Check used providers" value={interval} options={[
          {value:"15",label:"Every 15 minutes"},{value:"30",label:"Every 30 minutes"},
          {value:"60",label:"Hourly"},{value:"0",label:"Off"}]} onChange={v=>{
            setIntervalValue(v);localStorage.setItem("provider-interval",v);
            window.dispatchEvent(new Event("provider-schedule"));
          }}/>
      </label>
      <button
        className="btn"
        onClick={() =>
          void invoke("agent_notify", { kind: "test", sessionId: "" })
            .then(() =>
              set("Sent to Windows. Do Not Disturb may hide the banner."),
            )
            .catch(() =>
              set(
                "Windows notifications unavailable. Check notification settings.",
              ),
            )
        }
      >
        Test notification
      </button>
      <p role="status">{status}</p>
    </section>
  );
}
