import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { optionIndex } from "./selectNavigation";
import "./select.css";

export interface SelectOption<T extends string> { value: T; label: string }

/** Focus stays on the combobox while aria-activedescendant follows the list. */
export function Select<T extends string>({ id, label, value, options, onChange }: {
  id?: string;
  label: string;
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
}) {
  const generatedId = useId().replace(/:/g, "");
  const listId = `${id || generatedId}-options`;
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const typeahead = useRef({ text: "", at: 0 });
  const selected = Math.max(0, options.findIndex((option) => option.value === value));
  const [active, setActive] = useState(selected);
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0, width: 160, maxHeight: 220 });
  const [portal, setPortal] = useState<Element | null>(null);

  const close = () => {
    setOpen(false);
    clearTimeout(timer.current);
    if (document.documentElement.dataset.motion === "reduced") setMounted(false);
    else timer.current = setTimeout(() => setMounted(false), 150);
  };
  const show = (index = selected) => {
    clearTimeout(timer.current);
    setActive(index);
    setPortal(trigger.current?.closest("dialog") || document.body);
    setMounted(true);
    setOpen(true);
  };
  const choose = (index: number) => {
    if (options[index]) onChange(options[index].value);
    close();
    trigger.current?.focus();
  };

  useEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    if (!mounted) return;
    // The browser's top layer escapes clipping and transformed ancestors,
    // including when this control is reused inside a modal dialog.
    menu.current?.showPopover?.();
    const reposition = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const margin = 10;
      const gap = 7;
      const idealHeight = options.length * 34 + 10;
      const below = window.innerHeight - rect.bottom - margin - gap;
      const above = rect.top - margin - gap;
      const upward = below < idealHeight && above > below;
      const maxHeight = Math.max(34, Math.min(220, upward ? above : below));
      const height = Math.min(idealHeight, maxHeight);
      const width = Math.min(Math.max(160, rect.width), window.innerWidth - margin * 2);
      setPosition({ width, maxHeight,
        left: Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)),
        top: upward ? rect.top - gap - height : rect.bottom + gap,
      });
    };
    reposition();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [mounted, options.length]);
  useEffect(() => {
    if (open) menu.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent | FocusEvent) => {
      if (!(event.target instanceof Node) || trigger.current?.contains(event.target) || menu.current?.contains(event.target)) return;
      close();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const next = optionIndex(event.key, open ? active : selected, options.length);
    if (next !== null) {
      event.preventDefault();
      if (open) setActive(next);
      else show(event.key === "Home" || event.key === "End" ? next : selected);
      return;
    }
    if (event.key === "Escape" && open) {
      event.preventDefault(); event.stopPropagation(); close(); return;
    }
    if (event.key === "Tab") { if (open) close(); return; }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (open) choose(active); else show();
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = Date.now();
      const text = (now - typeahead.current.at > 650 ? "" : typeahead.current.text) + event.key.toLowerCase();
      typeahead.current = { text, at: now };
      const index = options.findIndex((option) => option.label.toLowerCase().startsWith(text));
      if (index >= 0) { event.preventDefault(); if (open) setActive(index); else show(index); }
    }
  };

  return <>
    <button ref={trigger} id={id} type="button" className="hub-select-trigger"
      role="combobox" aria-label={label} aria-haspopup="listbox" aria-expanded={open}
      aria-controls={mounted ? listId : undefined}
      aria-activedescendant={open ? `${listId}-${active}` : undefined}
      onKeyDown={onKeyDown} onClick={() => open ? close() : show()}>
      <span className="hub-select-value" key={value}>{options[selected]?.label || value}</span>
      <ChevronDown size={13} aria-hidden="true" />
    </button>
    {mounted && portal && createPortal(
      <div ref={menu} id={listId} className="hub-select-menu" role="listbox" popover="manual"
        aria-label={label} data-open={open} inert={!open}
        style={{ left: position.left, top: position.top, width: position.width, maxHeight: position.maxHeight }}>
        <div className="hub-select-options">
          <span className="hub-select-highlight" aria-hidden="true" style={{ transform: `translateY(${active * 34}px)` }} />
          {options.map((option, index) => <div key={option.value} id={`${listId}-${index}`}
            role="option" aria-selected={option.value === value} data-index={index}
            className="hub-select-option" data-active={active === index}
            onPointerMove={() => setActive(index)}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => choose(index)}>
            <span>{option.label}</span>
            {option.value === value && <Check size={13} aria-hidden="true" />}
          </div>)}
        </div>
      </div>, portal)}
  </>;
}
