'use client';

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import {
  BotIdentityDirectoryProvider,
  createBotIdentityDirectory,
  type BotIdentityDirectory,
} from '@canopy/ui-shared';
import { BotMonitorsProvider } from './bots/bot-monitors-context';
import { BotHeldTasksProvider } from './bots/bot-held-tasks-context';

/** A Bot made since the last read shows on its next message within this. */
const MISS_REREAD_INTERVAL_MS = 5_000;

/**
 * Waits before each retry after an `unavailable` read, in a row. A failed
 * read and the `bots` experiment off look the same, so the retries are few
 * and stop; a subscribe event (focus, visibility, Labs) reads at once.
 */
const RETRY_DELAYS_MS: readonly number[] = [5_000, 10_000, 20_000];

const noop = (): void => undefined;

/**
 * The one Bot identity feed for display surfaces (BOTS-10): the host
 * client's `bots.list()`, read again on `bots.subscribe()` and when a title
 * names a Bot the last read did not have: one read per missing Bot ID (a
 * miss inside the interval waits for its end), until the next `subscribe()`
 * event clears the missed IDs, so a deleted Bot's messages do not poll. An
 * `unavailable` read clears the directory and retries after 5, 10 and 20
 * seconds, then stops; a ready read or a subscribe event resets that, and a
 * subscribe event replaces any pending timed read (one timer at most). `null`
 * (every consumer renders as without Bots) when the host has no `bots` client
 * or its snapshot is `unavailable`. `unavailable` means the `bots` experiment
 * is off or the read failed; the two look the same, so the limited retries
 * recover a failed read and stop when the experiment is off. It reads `bots`
 * without `capabilities.bots`: display identity is not a write affordance,
 * and the snapshot already carries availability.
 */
export function useClientBotIdentityDirectory(): BotIdentityDirectory | null {
  const bots = useOptionalCanopyClient()?.bots;
  const [records, setRecords] = useState<readonly BotRecord[] | null>(null);
  const missRead = useRef<(botId: string) => void>(noop);

  useEffect(() => {
    if (!bots) {
      setRecords(null);
      return undefined;
    }
    let live = true;
    let generation = 0;
    let lastReadAt = 0;
    // Unavailable reads in a row; a ready read or a subscribe event resets it.
    let failures = 0;
    // IDs that already got their miss read since the last subscribe event.
    const missedIds = new Set<string>();
    // One pending trailing read at a time, cleared on unmount.
    let pending: ReturnType<typeof setTimeout> | undefined;
    const readLater = (delay: number): void => {
      if (pending !== undefined) return;
      pending = setTimeout(() => {
        pending = undefined;
        if (live) read();
      }, delay);
    };
    function read(): void {
      generation += 1;
      const current = generation;
      lastReadAt = Date.now();
      void bots?.list().then((snapshot) => {
        if (!live || current !== generation) return;
        if (snapshot.status === 'ready') {
          failures = 0;
          setRecords(snapshot.bots);
          return;
        }
        setRecords(null);
        // A failed read or the experiment off: a few timed retries, then stop.
        const delay = RETRY_DELAYS_MS[failures];
        if (delay !== undefined) {
          failures += 1;
          readLater(delay);
        }
      });
    }
    missRead.current = (botId: string): void => {
      if (missedIds.has(botId)) return;
      missedIds.add(botId);
      const since = Date.now() - lastReadAt;
      if (since >= MISS_REREAD_INTERVAL_MS) read();
      else readLater(MISS_REREAD_INTERVAL_MS - since);
    };
    read();
    const unsubscribe = bots.subscribe(() => {
      missedIds.clear();
      failures = 0;
      // This read replaces a pending retry or miss read: one timer at most.
      if (pending !== undefined) {
        clearTimeout(pending);
        pending = undefined;
      }
      read();
    });
    return (): void => {
      live = false;
      if (pending !== undefined) clearTimeout(pending);
      missRead.current = noop;
      unsubscribe();
    };
  }, [bots]);

  return useMemo((): BotIdentityDirectory | null => {
    if (records === null) return null;
    const directory = createBotIdentityDirectory(records);
    return {
      get: (botId) => directory.get(botId),
      onMiss: (botId): void => {
        missRead.current(botId);
      },
    };
  }, [records]);
}

/**
 * Mount once per window or app root, inside the `CanopyClientProvider`. It
 * also provides the window's Bot monitors (BOTS-21) for the creator marks,
 * and its held Bot tasks (CAN-10290) for the Waiting line and status.
 */
export function ClientBotIdentityDirectoryProvider({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  const directory = useClientBotIdentityDirectory();
  return (
    <BotIdentityDirectoryProvider directory={directory}>
      <BotMonitorsProvider>
        <BotHeldTasksProvider>{children}</BotHeldTasksProvider>
      </BotMonitorsProvider>
    </BotIdentityDirectoryProvider>
  );
}

/**
 * The Bot identity directory from the window's one shared Bots snapshot
 * (`BotsSnapshotProvider`), for a host that already reads its Bots there and
 * wants no second read (CAN-10102: web Remote Control). `null` while
 * `enabled` is off (the host's Bots Labs choice: Bots off names every Bot,
 * the Orchestrator included, as without Bots, as on desktop) or the snapshot
 * is not ready. A Bot the snapshot lacks waits for its next read; it asks
 * for none.
 */
export function SnapshotBotIdentityDirectoryProvider({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const snapshot = useSharedBotsSnapshot();
  const directory = useMemo(
    (): BotIdentityDirectory | null =>
      enabled && snapshot.status === 'ready'
        ? createBotIdentityDirectory(snapshot.bots)
        : null,
    [enabled, snapshot],
  );
  return (
    <BotIdentityDirectoryProvider directory={directory}>
      {children}
    </BotIdentityDirectoryProvider>
  );
}
