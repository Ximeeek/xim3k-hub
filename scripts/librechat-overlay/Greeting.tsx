import { useLayoutEffect, useRef } from 'react';
import './motion.css';

export default function Greeting({ text, className, onLineCountChange, onLetterAnimationComplete }: {
  text: string; className: string; onLineCountChange: (lines: number) => void;
  onLetterAnimationComplete: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current!;
    const observer = new ResizeObserver(() => {
      const height = parseFloat(getComputedStyle(node).lineHeight);
      if (height) onLineCountChange(Math.max(1, Math.round(node.offsetHeight / height)));
    });
    observer.observe(node);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) onLetterAnimationComplete();
    return () => observer.disconnect();
  }, [onLineCountChange, onLetterAnimationComplete]);
  const words = text.split(' ');
  return <div ref={ref} className={'split-parent text-center ' + className}>
    {words.map((word, i) => <span key={i}>{i > 0 && ' '}<span
      className="will-change-transform xim-word"
      style={{ animationDelay: Math.min(i, 8) * 55 + 'ms' }}
      onAnimationEnd={i === words.length - 1 ? onLetterAnimationComplete : undefined}
    >{word}</span></span>)}
  </div>;
}
