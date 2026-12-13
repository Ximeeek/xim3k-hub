import { useState } from 'react';
import { AlertTriangle, Eye, Files, History, Undo2 } from 'lucide-react';
import { Button } from '@librechat/client';
import { Action, Empty, api, card, code, note, useData, useOperation } from './shared';
import { checkpointFileCount, patchTone } from './checkpointDisplay';

type Data = { sessionId: string; items: { messageId: string; prompt: string; hasDiff: boolean; time?: number }[] };
type Diff = { files: string; patch: string };
const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export default function Checkpoints() {
  const { data, error, reload } = useData<Data | null>('checkpoints');
  const { busy, run } = useOperation();
  const [diffs, setDiffs] = useState<Record<string, Diff>>({});
  const [visible, setVisible] = useState('');
  const [confirm, setConfirm] = useState('');
  if (error) return <p role="alert">{error} <Button onClick={reload}>Retry</Button></p>;
  if (data === undefined) return <p role="status">Loading checkpoints…</p>;
  if (!data) return <Empty icon={History}>Open a chat.</Empty>;
  const { sessionId, items } = data;
  if (!items.length) return <Empty icon={History}>No checkpoints yet.</Empty>;
  return <ol className="border-border-medium ms-3 space-y-3 border-s ps-5">
    {items.map(({ messageId, prompt, hasDiff, time }) => {
      const diff = diffs[messageId];
      const count = diff ? checkpointFileCount(diff.files) : undefined;
      return <li key={messageId} className={card + ' relative space-y-2'}>
        <span className="border-border-medium bg-surface-primary absolute -start-[27px] top-5 size-3 rounded-full border" aria-hidden="true" />
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium" title={prompt}>{prompt || 'Attachment message'}</p>
            <div className={note + ' mt-1 flex flex-wrap items-center gap-2'}>
              {time !== undefined && <time dateTime={new Date(time).toISOString()}>{timeFormat.format(time)}</time>}
              {hasDiff && <span className="bg-surface-secondary inline-flex items-center gap-1 rounded-full px-2 py-0.5"
                title={count === undefined ? 'View diff for file count' : 'Changed files'}>
                <Files size={13} aria-hidden="true" />{count === undefined ? 'Diff' : count}
              </span>}
            </div>
          </div>
          <Action icon={Eye} label="View diff" disabled={busy || !hasDiff} aria-expanded={visible === messageId} onClick={() => {
            if (visible === messageId) setVisible('');
            else if (diff) setVisible(messageId);
            else void run(async () => {
              const value = await api<Diff>('checkpoints/diff', { sessionId, messageId });
              setDiffs((current) => ({ ...current, [messageId]: value }));
              setVisible(messageId);
            });
          }} />
          <Action icon={Undo2} label="Revert to before" disabled={busy} aria-expanded={confirm === messageId}
            onClick={() => setConfirm(confirm === messageId ? '' : messageId)} />
        </div>
        {confirm === messageId && <div className="border-status-error-border space-y-2 rounded-lg border p-3" role="group" aria-label="Confirm revert">
          <p className="flex items-center gap-2 text-sm"><AlertTriangle size={18} className="text-status-error shrink-0" aria-hidden="true" />
            Rewind this chat and undo all later project changes, including manual edits?</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setConfirm('')}>Cancel</Button>
            <Button variant="destructive" className="gap-2" disabled={busy} onClick={() => void run(async () => {
              await api('checkpoints/revert', { sessionId, messageId, confirmed: true });
              window.location.replace('/librechat/index.html?conversation=' + encodeURIComponent(sessionId));
            })}><Undo2 size={16} aria-hidden="true" />Revert</Button>
          </div>
        </div>}
        {visible === messageId && diff && <section aria-label="Checkpoint diff" className="space-y-2">
          <h4 className={note}>Changed files</h4>
          <pre className={code} tabIndex={0}>{diff.files || 'No file changes.'}</pre>
          {diff.patch && <pre className={code} aria-label="Patch" tabIndex={0}>
            {diff.patch.split('\n').map((line, index) => {
              const tone = patchTone(line);
              return <span key={index} className={tone === 'add' ? 'bg-status-success-subtle text-status-success' :
                tone === 'remove' ? 'bg-status-error-subtle text-status-error' : ''}>{line}{'\n'}</span>;
            })}
          </pre>}
        </section>}
      </li>;
    })}
  </ol>;
}
