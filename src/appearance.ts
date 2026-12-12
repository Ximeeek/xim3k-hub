import { useEffect, useState } from "react";

export type Theme = "dark" | "light";
export type MotionPreference = "full" | "system" | "reduced";
export interface Appearance {
  theme: Theme;
  motion: MotionPreference;
}
export const APPEARANCE_KEY = "xim3k-hub:appearance";
export const DEFAULT_APPEARANCE: Appearance = { theme: "dark", motion: "full" };

/** These preferences belong to this WebView, never to an AI client's config. */
export function parseAppearance(value: string | null): Appearance {
  try {
    const saved: unknown = JSON.parse(value || "null");
    if (!saved || typeof saved !== "object") return { ...DEFAULT_APPEARANCE };
    const item = saved as Record<string, unknown>;
    return {
      theme: item.theme === "light" || item.theme === "dark"
        ? item.theme : DEFAULT_APPEARANCE.theme,
      motion: ["full", "system", "reduced"].includes(String(item.motion))
        ? item.motion as MotionPreference : DEFAULT_APPEARANCE.motion,
    };
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function effectiveMotion(
  preference: MotionPreference,
  systemReduced: boolean,
): "full" | "reduced" {
  return preference === "reduced" || (preference === "system" && systemReduced)
    ? "reduced" : "full";
}

function readAppearance(): Appearance {
  try { return parseAppearance(localStorage.getItem(APPEARANCE_KEY)); }
  catch { return { ...DEFAULT_APPEARANCE }; }
}

export function applyAppearance(appearance: Appearance) {
  document.documentElement.dataset.theme = appearance.theme;
  document.documentElement.dataset.motion = effectiveMotion(
    appearance.motion,
    matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  // Only the agent window wears the LibreChat palette; the hub keeps its original colors.
  if (new URLSearchParams(window.location.search).get("window") === "agent") {
    document.documentElement.dataset.gui = "librechat";
  } else {
    delete document.documentElement.dataset.gui;
  }
  document.documentElement.style.colorScheme = appearance.theme;
}

/** Run before mounting React, so the first painted content has the saved theme. */
export function initializeAppearance() {
  applyAppearance(readAppearance());
}

export function useAppearance() {
  const [appearance, setAppearance] = useState<Appearance>(readAppearance);
  useEffect(() => {
    applyAppearance(appearance);
    try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearance)); }
    catch { /* The current session remains usable if storage is unavailable. */ }
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => applyAppearance(appearance);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [appearance]);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === APPEARANCE_KEY) setAppearance(parseAppearance(event.newValue));
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  return {
    appearance,
    setAppearance: (patch: Partial<Appearance>) =>
      setAppearance((current) => ({ ...current, ...patch })),
  };
}
