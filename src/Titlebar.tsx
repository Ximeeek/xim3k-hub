import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Minus, Square, X } from "lucide-react";
import "./titlebar.css";

const native = isTauri();

/** Window controls use Tauri's close request, including existing close guards. */
export function Titlebar({ caption = "Your research workspace" }: { caption?: string } = {}) {
  const [maximized, setMaximized] = useState(false);
  const [focused, setFocused] = useState(true);
  const [error, setError] = useState("");
  const pendingAction = useRef(false);

  useEffect(() => {
    if (!native) return;
    const appWindow = getCurrentWindow();
    let disposed = false;
    const unlisteners: (() => void)[] = [];
    const track = async (listener: Promise<() => void>) => {
      try {
        const unlisten = await listener;
        if (disposed) unlisten();
        else unlisteners.push(unlisten);
      } catch {
        // Window controls remain available if a state listener is unavailable.
      }
    };
    const syncMaximized = async () => {
      try {
        const value = await appWindow.isMaximized();
        if (!disposed) setMaximized(value);
      } catch {
        // A failed state query must not disable otherwise working controls.
      }
    };
    void syncMaximized();
    void appWindow
      .isFocused()
      .then((value) => {
        if (!disposed) setFocused(value);
      })
      .catch(() => {});
    void track(appWindow.onResized(() => void syncMaximized()));
    void track(
      appWindow.onFocusChanged(({ payload }) => {
        if (!disposed) setFocused(payload);
      }),
    );
    return () => {
      disposed = true;
      for (const unlisten of unlisteners) unlisten();
    };
  }, []);

  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(""), 6000);
    return () => window.clearTimeout(timer);
  }, [error]);

  const act = async (action: "minimize" | "maximize" | "close") => {
    if (!native || pendingAction.current) return;
    pendingAction.current = true;
    setError("");
    try {
      const appWindow = getCurrentWindow();
      if (action === "minimize") await appWindow.minimize();
      else if (action === "close") await appWindow.close();
      else {
        await appWindow.toggleMaximize();
        setMaximized(await appWindow.isMaximized());
      }
    } catch {
      setError("The window control could not complete. Please try again.");
    } finally {
      pendingAction.current = false;
    }
  };

  return (
    <header
      className={`window-titlebar${focused ? "" : " window-titlebar-inactive"}`}
      aria-label="Application window"
      data-native={native}
    >
      <div
        className="window-titlebar-drag"
        data-tauri-drag-region={native || undefined}
        onPointerDown={
          native
            ? (event) => {
                // Mouse dragging and double-click maximize use Tauri's native region.
                // Start touch/pen drags directly instead of waiting for mouse synthesis.
                if (event.pointerType === "mouse" || event.button !== 0) return;
                event.preventDefault();
                void getCurrentWindow()
                  .startDragging()
                  .catch(() => {
                    setError(
                      "The window could not be moved. Please try again.",
                    );
                  });
              }
            : undefined
        }
      >
        <svg
          className="window-titlebar-mark"
          viewBox="0 0 40 40"
          fill="none"
          aria-hidden="true"
        >
          <rect width="40" height="40" rx="12" fill="currentColor" />
          <path
            d="M9 10h8l3 7 3-7h8l-8 10 8 10h-8l-3-7-3 7H9l8-10z"
            fill="#22251e"
          />
        </svg>
        <span className="window-titlebar-name">
          xim3k <span>hub</span>
        </span>
        <span className="window-titlebar-divider" />
        <span className="window-titlebar-caption">{caption}</span>
      </div>
      {native ? (
        <div
          className="window-titlebar-controls"
          role="group"
          aria-label="Window controls"
        >
          <button
            type="button"
            aria-label="Minimize window"
            title="Minimize"
            onClick={() => void act("minimize")}
          >
            <Minus size={14} strokeWidth={1.5} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={maximized ? "Restore window" : "Maximize window"}
            title={maximized ? "Restore" : "Maximize"}
            onClick={() => void act("maximize")}
          >
            {maximized ? (
              <svg
                width="14"
                height="14"
                viewBox="0 0 14 14"
                fill="none"
                aria-hidden="true"
              >
                <path d="M4.5 3.5v-1h7v7h-1" stroke="currentColor" />
                <rect
                  x="2.5"
                  y="4.5"
                  width="7"
                  height="7"
                  rx=".5"
                  stroke="currentColor"
                />
              </svg>
            ) : (
              <Square size={12} strokeWidth={1.5} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="window-titlebar-close"
            aria-label="Close window"
            title="Close"
            onClick={() => void act("close")}
          >
            <X size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      ) : (
        <span className="window-titlebar-preview">Web preview</span>
      )}
      {error && (
        <p className="window-titlebar-error" role="status">
          {error}
        </p>
      )}
    </header>
  );
}
