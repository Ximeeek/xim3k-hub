import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { RunCodeProps } from '@librechat/chat/components';
import { useMessageContext } from '~/Providers';

export default function DesktopRun({ lang, codeRef, iconOnly }: RunCodeProps) {
  const { conversationId, isSubmitting } = useMessageContext();
  const [terminal, setTerminal] = useState<{ output: string; done: boolean }>();
  const controller = useRef<AbortController>();
  useEffect(() => () => controller.current?.abort(), [conversationId]);
  if (iconOnly || !conversationId || isSubmitting || !/^(powershell|ps1|cmd)$/i.test(lang)) return null;

  const start = async () => {
    const script = codeRef.current?.textContent;
    if (!script || controller.current) return;
    const job = new AbortController();
    controller.current = job;
    setTerminal({ output: '', done: false });
    const append = (text: string, done = false) => {
      if (controller.current === job) setTerminal(t => ({ output: (t?.output ?? '') + text, done }));
    };
    try {
      const result = await window.parent.xim3kRun(conversationId, lang.toLowerCase(), script, job.signal, append);
      append('\n' + result, true);
    } catch (error) {
      append('\n' + String(error), true);
    } finally {
      controller.current = undefined;
    }
  };

  return <>
    <button type="button" className="rounded px-2 py-1 hover:bg-surface-hover" disabled={!!terminal}
      onClick={e => { if (e.isTrusted) void start(); }}>Run</button>
    {terminal && createPortal(
      <div role="region" aria-label="Command output" className="fixed bottom-4 right-4 z-50 w-96 max-w-full rounded-xl border border-border-light bg-surface-primary p-3 shadow-xl">
        <div className="flex items-center justify-between">
          <strong>{lang} · {terminal.done ? 'Finished' : 'Pending / running'}</strong>
          <button type="button" onClick={() => terminal.done ? setTerminal(undefined) : controller.current?.abort()}>
            {terminal.done ? 'Close' : 'Cancel'}
          </button>
        </div>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">{terminal.output}</pre>
      </div>, document.body)}
  </>;
}
