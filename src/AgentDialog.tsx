import { useEffect, useRef } from "react";
import type { MouseEvent, SyntheticEvent } from "react";

/** Native modal <dialog>: top layer, focus trap and Esc come from the browser; focus returns to the opener on close. */
export function useModal(onClose: () => void) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return { ref: dialog, onCancel: (event: SyntheticEvent) => { event.preventDefault(); onClose(); } };
}

/** A click on the backdrop lands on the <dialog> itself, since its content fills the whole box. */
export const closeOnBackdrop = (onClose: () => void) => (event: MouseEvent<HTMLDialogElement>) => {
  if (event.target === event.currentTarget) onClose();
};
