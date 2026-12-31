'use client';

import {
  createContext,
  useContext,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import type { BotsClient, BotsSnapshot } from '@canopy/app-core';
import { useOptionalCanopyClient } from '../CanopyClientProvider';
import {
  UNAVAILABLE_BOTS_SNAPSHOT,
  useBotsSnapshotReader,
} from './use-bots-snapshot';

interface BotsSnapshotContextValue {
  readonly snapshot: BotsSnapshot;
  readonly bots: BotsClient | undefined;
  readonly refresh: () => void;
}

function noRefresh(): void {}

const BotsSnapshotContext = createContext<BotsSnapshotContextValue>({
  snapshot: UNAVAILABLE_BOTS_SNAPSHOT,
  bots: undefined,
  refresh: noRefresh,
});

export function BotsSnapshotProvider({
  children,
  bots: suppliedBots,
}: {
  readonly children: ReactNode;
  readonly bots?: BotsClient | undefined;
}): JSX.Element {
  const client = useOptionalCanopyClient();
  const outer = useContext(BotsSnapshotContext);
  const clientBots =
    client?.capabilities.bots === true ? client.bots : undefined;
  const bots = suppliedBots ?? clientBots;
  const sharesOuter = bots !== undefined && bots === outer.bots;
  const own = useBotsSnapshotReader(sharesOuter ? undefined : bots);
  const { snapshot: ownSnapshot, refresh: ownRefresh } = own;
  const ownValue = useMemo(
    (): BotsSnapshotContextValue => ({
      snapshot: ownSnapshot,
      bots,
      refresh: ownRefresh,
    }),
    [ownSnapshot, bots, ownRefresh],
  );
  const value = sharesOuter ? outer : ownValue;
  return (
    <BotsSnapshotContext.Provider value={value}>
      {children}
    </BotsSnapshotContext.Provider>
  );
}

export function useSharedBotsSnapshot(): BotsSnapshot {
  return useContext(BotsSnapshotContext).snapshot;
}

export function useSharedBotsRefresh(): () => void {
  return useContext(BotsSnapshotContext).refresh;
}
