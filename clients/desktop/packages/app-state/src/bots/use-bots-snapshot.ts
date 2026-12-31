'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BotsClient, BotsSnapshot } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';

/** The snapshot every Bots surface reads while Bots are off or absent. */
export const UNAVAILABLE_BOTS_SNAPSHOT: BotsSnapshot = Object.freeze({
  status: 'unavailable',
} as const);

/** Bots are on but their first read failed. */
const FAILED_BOTS_SNAPSHOT: BotsSnapshot = Object.freeze({
  status: 'failed',
} as const);

function samePins(a: BotRecord, b: BotRecord): boolean {
  return (
    a.pins.length === b.pins.length &&
    a.pins.every(
      (pin, index) =>
        pin.projectId === b.pins[index]?.projectId &&
        pin.pinnedAt === b.pins[index]?.pinnedAt,
    )
  );
}

/**
 * The same registry content: status, writability, and the same Bots at the
 * same revisions with the same visible pins, in the same order. A record's
 * revision changes on every write to it; its visible pins can also change
 * when a saved project is removed or restored.
 */
/** What a failed read leaves: the Bots last read, marked stale, or failed. */
function staleOrFailed(previous: BotsSnapshot): BotsSnapshot {
  return previous.status === 'ready'
    ? previous.stale === true
      ? previous
      : { ...previous, stale: true }
    : FAILED_BOTS_SNAPSHOT;
}

export function sameBotsSnapshot(a: BotsSnapshot, b: BotsSnapshot): boolean {
  if (a.status !== 'ready' || b.status !== 'ready') {
    return a.status === b.status;
  }
  return (
    a.stale === b.stale &&
    a.writable === b.writable &&
    a.bots.length === b.bots.length &&
    a.bots.every((bot, index) => {
      const other = b.bots[index];
      return (
        other !== undefined &&
        bot.botId === other.botId &&
        bot.revision === other.revision &&
        bot.deletedAt === other.deletedAt &&
        samePins(bot, other)
      );
    })
  );
}

/**
 * Reads the Bot registry through `client.bots`: once on mount and again on
 * every `bots.subscribe()` notice (a registry change, the `bots` Labs
 * experiment turning on or off, the paired computer changing). A host
 * without a `bots` client reads as `unavailable`. A read with the same
 * content keeps the previous snapshot object, so projections memoized on it
 * (`deriveBotsSection`, `deriveBotsPinnedRows`) run once per registry
 * revision. Mount it once per window through `BotsSnapshotProvider`.
 */
export function useBotsSnapshot(bots: BotsClient | undefined): BotsSnapshot {
  return useBotsSnapshotReader(bots).snapshot;
}

/** No registry is being read: a refresh has nothing to do. */
function noRead(): void {}

/**
 * {@link useBotsSnapshot}, with `refresh` to read the registry again now,
 * for a caller that waits on it without a subscribe notice (a failed read
 * the person asks to try again).
 */
export function useBotsSnapshotReader(bots: BotsClient | undefined): {
  readonly snapshot: BotsSnapshot;
  readonly refresh: () => void;
} {
  const reread = useRef<() => void>(noRead);
  const refresh = useCallback((): void => {
    reread.current();
  }, []);
  const [loaded, setLoaded] = useState<{
    readonly bots: BotsClient;
    readonly snapshot: BotsSnapshot;
  } | null>(null);

  useEffect(() => {
    if (!bots) return undefined;
    let live = true;
    let sequence = 0;
    const read = (): void => {
      const current = ++sequence;
      void bots.list().then(
        (snapshot) => {
          if (!live || current !== sequence) return;
          setLoaded((previous) => {
            if (previous?.bots !== bots) return { bots, snapshot };
            // A failed read keeps the Bots last read, marked stale: one
            // failure is not an empty registry, but it is still said. The
            // next notice reads again.
            const next =
              snapshot.status === 'failed'
                ? staleOrFailed(previous.snapshot)
                : snapshot;
            return sameBotsSnapshot(previous.snapshot, next)
              ? previous
              : { bots, snapshot: next };
          });
        },
        () => {
          if (!live || current !== sequence) return;
          setLoaded((previous) => {
            if (previous?.bots !== bots)
              return { bots, snapshot: FAILED_BOTS_SNAPSHOT };
            const next = staleOrFailed(previous.snapshot);
            return sameBotsSnapshot(previous.snapshot, next)
              ? previous
              : { bots, snapshot: next };
          });
        },
      );
    };
    const unsubscribe = bots.subscribe(read);
    reread.current = read;
    read();
    return (): void => {
      live = false;
      reread.current = noRead;
      unsubscribe();
    };
  }, [bots]);

  return {
    snapshot:
      bots !== undefined && loaded?.bots === bots
        ? loaded.snapshot
        : UNAVAILABLE_BOTS_SNAPSHOT,
    refresh,
  };
}
