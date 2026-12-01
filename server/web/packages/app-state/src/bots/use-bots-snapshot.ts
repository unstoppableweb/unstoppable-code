'use client';

import { useEffect, useState } from 'react';
import type { BotsClient, BotsSnapshot } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';

/** The snapshot every Bots surface reads while Bots are off or absent. */
export const UNAVAILABLE_BOTS_SNAPSHOT: BotsSnapshot = Object.freeze({
  status: 'unavailable',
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
export function sameBotsSnapshot(a: BotsSnapshot, b: BotsSnapshot): boolean {
  if (a.status === 'unavailable' || b.status === 'unavailable') {
    return a.status === b.status;
  }
  return (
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
          setLoaded((previous) =>
            previous?.bots === bots &&
            sameBotsSnapshot(previous.snapshot, snapshot)
              ? previous
              : { bots, snapshot },
          );
        },
        () => undefined,
      );
    };
    const unsubscribe = bots.subscribe(read);
    read();
    return (): void => {
      live = false;
      unsubscribe();
    };
  }, [bots]);

  return bots !== undefined && loaded?.bots === bots
    ? loaded.snapshot
    : UNAVAILABLE_BOTS_SNAPSHOT;
}
