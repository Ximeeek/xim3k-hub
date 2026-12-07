import { useEffect, useRef, useState } from "react";
import type { Progress } from "./model";
import { progressFraction, smoothProgressStep } from "./operations";

/** Interpolate genuine measurements; the moving highlight covers quiet stages. */
export function ProgressBar({ name, progress, label }: {
  name: string;
  progress?: Progress;
  label: string;
}) {
  const confirmed = progress?.stage === "confirmed";
  const fraction = progressFraction(progress?.percent);
  const target = fraction === undefined ? undefined : Math.min(confirmed ? 1 : 0.99, fraction);
  const targetRef = useRef(target);
  const displayed = useRef(0);
  const [value, setValue] = useState(0);
  targetRef.current = target;

  useEffect(() => {
    let frame = 0;
    let previous = performance.now();
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const tick = (time: number) => {
      const next = targetRef.current;
      const reduced = document.documentElement.dataset.motion === "reduced" ||
        (!document.documentElement.dataset.motion && motion.matches);
      if (next !== undefined) {
        displayed.current = reduced ? Math.max(displayed.current, next) :
          smoothProgressStep(displayed.current, next, time - previous);
        setValue((current) => Math.abs(current - displayed.current) >= 0.00005
          ? displayed.current : current);
      }
      previous = time;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <div className={`card-progress${confirmed ? " is-complete" : ""}`}
      title={progress?.message || label} role="progressbar"
      aria-label={`${name} progress`} aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={fraction === undefined ? undefined : Math.round((confirmed ? 1 : Math.min(fraction, 0.99)) * 100)}
      aria-valuetext={progress?.message || label}>
      <div className={target === undefined ? "progress-fill indeterminate" : "progress-fill"}
        style={target === undefined ? undefined : { transform: `scaleX(${confirmed ? 1 : value})` }} />
      {!confirmed && <span className="progress-sheen" aria-hidden="true" />}
    </div>
  );
}
