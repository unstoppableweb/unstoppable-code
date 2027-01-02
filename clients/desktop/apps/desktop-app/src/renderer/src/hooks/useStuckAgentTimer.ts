import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  useChatTabRenderState,
  useChatTabRenderStore,
  type ChatRenderTarget,
} from '@/stores/chatStore';
import { latestChatActivityAt } from '@/stores/chat/canonical-changes';
import type { ChatTabRenderEntry } from '@/stores/chat/render-stores';

const STUCK_THRESHOLD_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 10_000;

interface QuietPeriod {
  key: string;
  minutes: number;
}

interface QuietPeriodConfirmation {
  key: string;
  active: boolean;
}

function lastEventAtOf({
  tab,
  runtime,
}: ChatTabRenderEntry): number | undefined {
  return latestChatActivityAt(tab?.lastEventAt, runtime?.lastActivityAt);
}

function quietPeriodOf(
  entry: ChatTabRenderEntry,
  keyPrefix: string,
): QuietPeriod | null {
  const lastEventAt = lastEventAtOf(entry);
  if (lastEventAt === undefined) return null;
  const elapsed = Date.now() - lastEventAt;
  return elapsed >= STUCK_THRESHOLD_MS
    ? {
        key: `${keyPrefix}${String(lastEventAt)}`,
        minutes: Math.floor(elapsed / 60_000),
      }
    : null;
}

export function useStuckAgentTimer(
  isStreaming: boolean,
  target: ChatRenderTarget | null,
  confirmQuietPeriod: () => Promise<boolean>,
): number | null {
  const store = useChatTabRenderStore(target);
  const keyPrefix = `${target?.chatId ?? ''}\u0000`;
  const tracking = useChatTabRenderState(
    target,
    (entry) => isStreaming && lastEventAtOf(entry) !== undefined,
  );
  const [storedPeriod, setStoredPeriod] = useState<QuietPeriod | null>(null);
  const [confirmation, setConfirmation] =
    useState<QuietPeriodConfirmation | null>(null);
  const confirmQuietPeriodRef = useRef(confirmQuietPeriod);
  confirmQuietPeriodRef.current = confirmQuietPeriod;

  const quietPeriod =
    tracking && storedPeriod?.key.startsWith(keyPrefix) ? storedPeriod : null;
  const quietPeriodKey = quietPeriod?.key ?? null;
  const needsConfirmation =
    quietPeriodKey !== null && confirmation?.key !== quietPeriodKey;

  useLayoutEffect(() => {
    if (!tracking) setConfirmation(null);
  }, [tracking]);

  useEffect(() => {
    if (!needsConfirmation || quietPeriodKey === null) return;
    let current = true;
    void confirmQuietPeriodRef
      .current()
      .catch(() => false)
      .then((active) => {
        if (current) setConfirmation({ key: quietPeriodKey, active });
      });
    return (): void => {
      current = false;
    };
  }, [needsConfirmation, quietPeriodKey]);

  useLayoutEffect(() => {
    let shown: QuietPeriod | null = null;
    const show = (next: QuietPeriod | null): void => {
      if (next?.key === shown?.key && next?.minutes === shown?.minutes) return;
      shown = next;
      setStoredPeriod(next);
    };
    setStoredPeriod(null);
    if (!tracking) return;

    const check = (): void => show(quietPeriodOf(store.getState(), keyPrefix));
    let id: number | undefined;

    const startPolling = (): void => {
      check();
      if (id == null) {
        id = window.setInterval(check, POLL_INTERVAL_MS);
      }
    };

    const stopPolling = (): void => {
      if (id != null) {
        window.clearInterval(id);
        id = undefined;
      }
    };

    const handleVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        startPolling();
      } else {
        stopPolling();
      }
    };

    if (document.visibilityState === 'visible') {
      startPolling();
    } else {
      check();
    }

    const unsubscribe = store.subscribe((entry, previous) => {
      if (lastEventAtOf(entry) !== lastEventAtOf(previous)) check();
    });
    document.addEventListener('visibilitychange', handleVisibility);
    return (): void => {
      unsubscribe();
      document.removeEventListener('visibilitychange', handleVisibility);
      stopPolling();
    };
  }, [tracking, store, keyPrefix]);

  if (quietPeriod === null || confirmation === null || !confirmation.active)
    return null;
  return confirmation.key.startsWith(keyPrefix) ? quietPeriod.minutes : null;
}
