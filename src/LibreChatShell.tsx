/*
 * Collapsible sidebar, mobile drawer, and scrim primitives adapted from LibreChat client/src:
 * - components/UnifiedSidebar/constants.ts (width, transition, drawer, and scrim constants)
 * - components/UnifiedSidebar/UnifiedSidebar.tsx (responsive drawer state, Escape & focus handoff)
 * - components/UnifiedSidebar/ExpandedPanel.tsx & components/Chat/Menus/OpenSidebar.tsx (toggle controls)
 * - components/UnifiedSidebar/mobile/Scrim.tsx (mobile backdrop dismiss layer)
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { PanelLeft, PanelLeftClose, PanelLeftOpen } from "lucide-react";

export const COLLAPSED_WIDTH = 52;
export const HUB_SIDEBAR_WIDTH = 224;
export const AGENT_SIDEBAR_WIDTH = 272;
export const TRANSITION_MS = 300;
export const EASING = "cubic-bezier(0.32, 0.72, 0, 1)";
export const MOBILE_DRAWER_ID = "mobile-drawer";
export const MOBILE_SCRIM_ID = "mobile-drawer-scrim";
export const OPEN_SIDEBAR_ID = "open-sidebar-button";
export const CLOSE_SIDEBAR_ID = "close-sidebar-button";
export const MOBILE_BREAKPOINT_QUERY = "(max-width: 768px)";

function readExpandedPreference(storageKey: string): boolean {
  try {
    return localStorage.getItem(storageKey) !== "false";
  } catch {
    return true;
  }
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(query);
    setMatches(media.matches);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

export function usePrefersReducedMotion(): boolean {
  const mediaReduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  return mediaReduced || (typeof document !== "undefined" && document.documentElement.dataset.motion === "reduced");
}

/** Shared desktop rail/expanded + mobile drawer controller adapted from UnifiedSidebar.tsx & Root.tsx. */
export function useSidebarController(storageKey: string, fixedDesktop = false) {
  const isSmallScreen = useMediaQuery(MOBILE_BREAKPOINT_QUERY);
  const prefersReducedMotion = usePrefersReducedMotion();
  const [desktopExpanded, setDesktopExpanded] = useState(() => readExpandedPreference(storageKey));
  const [mobileOpen, setMobileOpen] = useState(false);
  const [isSliding, setIsSliding] = useState(false);
  const slideTimer = useRef<number | undefined>(undefined);
  const asideRef = useRef<HTMLElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);

  const expanded = isSmallScreen ? mobileOpen : fixedDesktop || desktopExpanded;
  const showLabels = isSmallScreen || expanded;

  useEffect(() => () => window.clearTimeout(slideTimer.current), []);

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, String(desktopExpanded));
    } catch {
      /* Session state still works if storage is unavailable. */
    }
  }, [storageKey, desktopExpanded]);

  useEffect(() => {
    if (!isSmallScreen && mobileOpen) {
      setMobileOpen(false);
      setIsSliding(false);
    }
  }, [isSmallScreen, mobileOpen]);

  const startSlideWindow = useCallback(() => {
    window.clearTimeout(slideTimer.current);
    if (prefersReducedMotion) {
      setIsSliding(false);
      return;
    }
    setIsSliding(true);
    slideTimer.current = window.setTimeout(() => setIsSliding(false), TRANSITION_MS);
  }, [prefersReducedMotion]);

  const openSidebar = useCallback(() => {
    if (isSmallScreen) {
      startSlideWindow();
      setMobileOpen(true);
      window.requestAnimationFrame(() => {
        asideRef.current?.querySelector<HTMLElement>(`#${CLOSE_SIDEBAR_ID}`)?.focus();
      });
      return;
    }
    setDesktopExpanded(true);
  }, [isSmallScreen, startSlideWindow]);

  const closeSidebar = useCallback(() => {
    if (isSmallScreen) {
      if (!mobileOpen) return;
      startSlideWindow();
      setMobileOpen(false);
      const restore = () => {
        if (openerRef.current && openerRef.current.isConnected) openerRef.current.focus();
        else paneRef.current?.focus();
      };
      if (prefersReducedMotion) restore();
      else window.setTimeout(restore, TRANSITION_MS);
      return;
    }
    const active = document.activeElement;
    setDesktopExpanded(false);
    if (active && asideRef.current?.contains(active)) {
      window.requestAnimationFrame(() => {
        asideRef.current?.querySelector<HTMLElement>('[data-testid="open-sidebar-button"]')?.focus();
      });
    }
  }, [isSmallScreen, mobileOpen, prefersReducedMotion, startSlideWindow]);

  const toggleSidebar = useCallback(() => {
    if (expanded) closeSidebar();
    else openSidebar();
  }, [expanded, closeSidebar, openSidebar]);

  // Escape closes the mobile drawer unless a modal dialog, menu, or listbox handled it first.
  useEffect(() => {
    if (!isSmallScreen || !mobileOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="menu"]:not([hidden]), [role="listbox"]:not([hidden]), dialog[open]') != null) return;
      event.preventDefault();
      closeSidebar();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isSmallScreen, mobileOpen, closeSidebar]);

  // Ctrl/Cmd+B toggles the sidebar globally without colliding with Ctrl+K (search) or Ctrl+Shift+D (changes).
  useEffect(() => {
    if (fixedDesktop && !isSmallScreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "b") {
        event.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleSidebar, fixedDesktop, isSmallScreen]);

  return {
    isSmallScreen,
    prefersReducedMotion,
    expanded,
    showLabels,
    isSliding,
    asideRef,
    paneRef,
    openerRef,
    openSidebar,
    closeSidebar,
    toggleSidebar,
    closeOnMobile: useCallback(() => {
      if (isSmallScreen) closeSidebar();
    }, [isSmallScreen, closeSidebar]),
  };
}

/** Original xim3k geometric mark (no external brand assets). */
export function BrandMark({ small = false, className = "" }: { small?: boolean; className?: string }) {
  return (
    <svg
      className={`${small ? "brand-mark small" : "brand-mark"} ${className}`.trim()}
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
    >
      <rect width="40" height="40" rx="12" fill="currentColor" />
      <path d="M9 10h8l3 7 3-7h8l-8 10 8 10h-8l-3-7-3 7H9l8-10z" fill="#1d1e1b" />
    </svg>
  );
}

/** Adapted from LibreChat UnifiedSidebar/ExpandedPanel.tsx sidebar toggle button. */
export function SidebarToggleButton({
  expanded,
  controlsId,
  onClick,
}: {
  expanded: boolean;
  controlsId: string;
  onClick: () => void;
}) {
  const label = expanded ? "Close sidebar" : "Open sidebar";
  return (
    <button
      type="button"
      id={expanded ? CLOSE_SIDEBAR_ID : OPEN_SIDEBAR_ID}
      data-testid={expanded ? "close-sidebar-button" : "open-sidebar-button"}
      className="lc-sidebar-toggle"
      aria-label={label}
      title={`${label} (Ctrl+B)`}
      aria-expanded={expanded}
      aria-controls={controlsId}
      aria-keyshortcuts="Control+B Meta+B"
      onClick={onClick}
    >
      {expanded ? <PanelLeftClose size={18} aria-hidden="true" /> : <PanelLeftOpen size={18} aria-hidden="true" />}
    </button>
  );
}

/** Adapted from LibreChat components/Chat/Menus/OpenSidebar.tsx for compact mobile toolbars. */
export function OpenSidebarButton({
  buttonRef,
  expanded,
  onClick,
}: {
  buttonRef?: React.RefObject<HTMLButtonElement | null>;
  expanded: boolean;
  onClick: () => void;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid="header-open-sidebar-button"
      className="lc-open-sidebar"
      aria-label="Open sidebar"
      title="Open sidebar (Ctrl+B)"
      aria-expanded={expanded}
      aria-controls={MOBILE_DRAWER_ID}
      aria-keyshortcuts="Control+B Meta+B"
      onClick={onClick}
    >
      <PanelLeft size={18} aria-hidden="true" />
    </button>
  );
}

/** Adapted from LibreChat components/UnifiedSidebar/mobile/Scrim.tsx. */
export function MobileDrawerScrim({
  expanded,
  isSliding,
  prefersReducedMotion,
  onClick,
}: {
  expanded: boolean;
  isSliding: boolean;
  prefersReducedMotion: boolean;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      id={MOBILE_SCRIM_ID}
      className="lc-mobile-scrim"
      aria-label="Close sidebar"
      tabIndex={expanded ? 0 : -1}
      aria-hidden={!expanded || undefined}
      data-sliding={isSliding ? "true" : undefined}
      onClick={onClick}
      style={{
        opacity: expanded ? 1 : 0,
        transition: prefersReducedMotion ? undefined : `opacity ${TRANSITION_MS}ms ${EASING}`,
        pointerEvents: !expanded && !isSliding ? "none" : "auto",
      }}
    >
      <span aria-hidden="true" className="lc-scrim-fill" />
      <span aria-hidden="true" className="lc-scrim-ring" />
    </button>
  );
}
