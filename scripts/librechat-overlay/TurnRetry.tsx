import { useEffect, useRef, useState } from 'react';
import { Button } from '@librechat/client';
import { useChatContext } from '~/Providers';
import { api } from './shared';

export default function TurnRetry({ id }: { id: string }) {
  const { conversation, getMessages, isSubmitting, regenerate } = useChatContext();
  const endpoint = conversation?.endpoint;
  const previous = useRef(endpoint);
  const [status, setStatus] = useState('');
  useEffect(() => {
    let current = true;
    const receive = (event: MessageEvent) => {
      if (event.source === window.parent && event.origin === location.origin &&
          event.data?.type === 'xim3k-retry-status' && event.data.sessionId === id) {
        setStatus(event.data.message ?? '');
      }
    };
    void api<string | null>('retry-status').then(message => {
      if (current) setStatus(message ?? '');
    }, () => {});
    window.addEventListener('message', receive);
    return () => { current = false; window.removeEventListener('message', receive); };
  }, [id]);

  useEffect(() => {
    const before = previous.current;
    previous.current = endpoint;
    if (status && before && endpoint && before !== endpoint) {
      void api('retry-cancel', { endpoint }).catch(() => undefined);
    }
  }, [endpoint, status]);

  const messages = getMessages(id);
  const last = messages?.at(-1) as (NonNullable<typeof messages>[number] & { xim3kRetryable?: boolean }) | undefined;
  if (status) return <span className="text-text-secondary truncate text-xs" role="status">{status}</span>;
  if (!isSubmitting && last?.xim3kRetryable) return <Button variant="outline" type="button"
    onClick={() => regenerate(last)}>Retry</Button>;
  return null;
}
