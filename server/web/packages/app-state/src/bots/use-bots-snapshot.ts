'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BotsClient, BotsSnapshot } from '@canopy/app-core';
import { botImageUrl } from '@canopy/protocol/bot-glyph';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';

export const UNAVAILABLE_BOTS_SNAPSHOT: BotsSnapshot = Object.freeze({
  status: 'unavailable',
} as const);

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
        botImageUrl(bot.glyph) === botImageUrl(other.glyph) &&
        samePins(bot, other)
      );
    })
  );
}

export function useBotsSnapshot(bots: BotsClient | undefined): BotsSnapshot {
  return useBotsSnapshotReader(bots).snapshot;
}

function noRead(): void {}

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
