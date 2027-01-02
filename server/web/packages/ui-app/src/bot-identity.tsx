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
  BotImagesWithheldProvider,
  createBotIdentityDirectory,
  type BotIdentityDirectory,
} from '@canopy/ui-shared';
import { BotMonitorsProvider } from './bots/bot-monitors-context';
import { BotHeldTasksProvider } from './bots/bot-held-tasks-context';

const MISS_REREAD_INTERVAL_MS = 5_000;

const RETRY_DELAYS_MS: readonly number[] = [5_000, 10_000, 20_000];

const noop = (): void => undefined;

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
    let failures = 0;
    const missedIds = new Set<string>();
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
    <BotImagesWithheldProvider>
      <BotIdentityDirectoryProvider directory={directory}>
        {children}
      </BotIdentityDirectoryProvider>
    </BotImagesWithheldProvider>
  );
}
