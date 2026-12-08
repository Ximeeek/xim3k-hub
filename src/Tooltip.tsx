import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { Info } from "lucide-react";
import "./tooltip.css";

/** A resting pointer opens the hint; crossing a badge never opens it. */
export function Tooltip({ title, content, children }: {
  title: string;
  content: string;
  children: ReactNode;
}) {
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pointer = useRef({ x: 0, y: 0, inside: false, dismissed: false });
  const focused = useRef(false);
  const [open, setOpen] = useState(false);
  const [portal, setPortal] = useState<Element | null>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });

  const show = () => {
    clearTimeout(closeTimer.current);
    setPortal(anchor.current?.closest("dialog") || document.body);
    setOpen(true);
  };
  const arm = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (pointer.current.inside && !pointer.current.dismissed) show();
    }, 550);
  };
  const hide = () => {
    clearTimeout(timer.current);
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      if (!focused.current) setOpen(false);
    }, 130);
  };
  useEffect(() => () => {
    clearTimeout(timer.current);
    clearTimeout(closeTimer.current);
  }, []);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      pointer.current.dismissed = true;
      clearTimeout(timer.current);
      clearTimeout(closeTimer.current);
      setOpen(false);
    };
    document.addEventListener("keydown", dismiss, true);
    return () => document.removeEventListener("keydown", dismiss, true);
  }, [open]);
  useLayoutEffect(() => {
    if (!open) return;
    bubble.current?.showPopover?.();
    const reposition = () => {
      const trigger = anchor.current?.getBoundingClientRect();
      const hint = bubble.current?.getBoundingClientRect();
      if (!trigger || !hint) return;
      const margin = 12;
      const below = trigger.bottom + 9;
      const top = below + hint.height <= window.innerHeight - margin
        ? below : trigger.top - hint.height - 9;
      setPosition({
        left: Math.max(margin, Math.min(trigger.left, window.innerWidth - hint.width - margin)),
        top: Math.max(margin, Math.min(top, window.innerHeight - hint.height - margin)),
      });
    };
    reposition();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  return <>
    <span ref={anchor} className="hub-hint-anchor" tabIndex={0}
      aria-describedby={open ? id : undefined}
      onPointerEnter={(event) => {
        if (event.pointerType === "touch") return;
        pointer.current = { x: event.clientX, y: event.clientY, inside: true, dismissed: false };
        clearTimeout(closeTimer.current);
        arm();
      }}
      onPointerMove={(event) => {
        if (open || !pointer.current.inside || pointer.current.dismissed) return;
        const dx = event.clientX - pointer.current.x;
        const dy = event.clientY - pointer.current.y;
        if (dx * dx + dy * dy <= 16) return;
        pointer.current.x = event.clientX;
        pointer.current.y = event.clientY;
        arm();
      }}
      onPointerLeave={() => { pointer.current.inside = false; hide(); }}
      onFocus={() => { focused.current = true; pointer.current.dismissed = false; show(); }}
      onBlur={() => { focused.current = false; hide(); }}>
      {children}
    </span>
    {open && portal && createPortal(
      <div ref={bubble} id={id} className="hub-hint" role="tooltip" popover="manual"
        style={{ left: position.left, top: position.top }}
        onPointerEnter={() => clearTimeout(closeTimer.current)} onPointerLeave={hide}>
        <Info size={15} aria-hidden="true" />
        <div><strong>{title}</strong><p>{content}</p></div>
      </div>, portal)}
  </>;
}
