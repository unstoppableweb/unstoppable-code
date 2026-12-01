'use client';

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { useGuestGate } from '@/components/guest-gate';
import {
  EMPTY_OWNER_DEPARTURES,
  SharedContainerOwnerDeparturesStore,
  type OwnerDeparturesSnapshot,
} from '@/lib/remote-control/shared-container-owner-departures-store';

import { createVisibilityAwarePoll } from './visibility-aware-poll';

const NOTICE_POLL_INTERVAL_MS = 15_000;

const store = new SharedContainerOwnerDeparturesStore((input, init) =>
  fetchBackendUrl(input, {
    ...init,
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
  }),
);

const getServerSnapshot = (): OwnerDeparturesSnapshot => EMPTY_OWNER_DEPARTURES;

export interface SharedContainerOwnerDepartures extends OwnerDeparturesSnapshot {
  readonly dismiss: (noticeId: string) => Promise<void>;
  readonly retry: () => Promise<void>;
  readonly refresh: () => Promise<void>;
  readonly retrying: boolean;
}

/**
 * Subscribes to the account's notices. A caller with a refresh key also reads
 * on mount, on account or key changes, and when the page becomes visible.
 */
export function useSharedContainerOwnerDepartures(
  refreshKey?: string,
  pollWhileVisible = false,
): SharedContainerOwnerDepartures {
  const { accountId, isGuest } = useGuestGate();
  const accountKey = isGuest ? null : (accountId ?? null);
  useEffect(() => {
    store.activate(accountKey);
    if (accountKey === null || refreshKey === undefined) return undefined;
    if (pollWhileVisible) {
      const poll = createVisibilityAwarePoll(
        () => store.refresh(accountKey),
        NOTICE_POLL_INTERVAL_MS,
      );
      poll.start();
      return poll.stop;
    }
    void store.refresh(accountKey);
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible')
        void store.refresh(accountKey);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return (): void => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [accountKey, refreshKey, pollWhileVisible]);
  const getSnapshot = useCallback(
    (): OwnerDeparturesSnapshot => store.getSnapshotForAccount(accountKey),
    [accountKey],
  );
  const snapshot = useSyncExternalStore(
    store.subscribe,
    getSnapshot,
    getServerSnapshot,
  );
  return {
    ...snapshot,
    dismiss: (noticeId): Promise<void> => store.dismiss(accountKey, noticeId),
    retry: (): Promise<void> => store.retry(accountKey),
    refresh: (): Promise<void> => store.refresh(accountKey),
    retrying:
      snapshot.error?.kind === 'dismiss'
        ? snapshot.dismissingIds.has(snapshot.error.noticeId)
        : snapshot.refreshing,
  };
}
