import { useCallback, useRef } from 'react';
import { firstVersionOfQueuedRow } from '@/stores/chat/queue-mirror';
import type { QueuedChatMessage } from '@/stores/chatStore';

export function useQueuedMessageKey(): (message: QueuedChatMessage) => string {
  const keysRef = useRef<WeakMap<QueuedChatMessage, string> | null>(null);
  if (keysRef.current === null) {
    keysRef.current = new WeakMap();
  }
  const counterRef = useRef(0);
  return useCallback((message: QueuedChatMessage): string => {
    if (message.hostQueueEntryId) return `host-${message.hostQueueEntryId}`;
    const cache = keysRef.current;
    if (!cache) return 'qm-0';
    const row = firstVersionOfQueuedRow(message);
    const existing = cache.get(row);
    if (existing !== undefined) return existing;
    counterRef.current += 1;
    const id = `qm-${counterRef.current}`;
    cache.set(row, id);
    return id;
  }, []);
}
