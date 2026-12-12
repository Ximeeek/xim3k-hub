import { useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';

/** Upstream leaves the previous session toggle in the header each time the session control
 *  remounts, so the row grew by a button per remount. Keep only the slot React still owns. */
export default function SessionSlot({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = ref.current;
    slot?.parentElement?.querySelectorAll(':scope > [data-xim3k-session]').forEach((other) => {
      if (other !== slot) other.remove();
    });
  });
  return <div ref={ref} data-xim3k-session="" className="contents">{children}</div>;
}
