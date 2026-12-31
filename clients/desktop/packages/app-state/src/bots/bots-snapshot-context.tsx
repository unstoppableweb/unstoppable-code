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
  /** The registry this snapshot was read from; undefined when none. */
  readonly bots: BotsClient | undefined;
  /** Reads the registry again now. */
  readonly refresh: () => void;
}

function noRefresh(): void {}

const BotsSnapshotContext = createContext<BotsSnapshotContextValue>({
  snapshot: UNAVAILABLE_BOTS_SNAPSHOT,
  bots: undefined,
  refresh: noRefresh,
});

/**
 * The window's one Bot registry read for the Bots section, the pinned rows
 * and the Bots list, so a registry change costs one read however many
 * surfaces show Bots. Mount it once per window, inside the
 * `CanopyClientProvider`. Reads only on a host that reports
 * `capabilities.bots`.
 *
 * `bots` names the registry outright, for a host whose app-wide rail reads
 * Bots outside any `CanopyClientProvider`. A nested provider over the same
 * registry as an outer one reuses the outer read instead of reading again.
 */
export function BotsSnapshotProvider({
  children,
  bots: suppliedBots,
}: {
  readonly children: ReactNode;
  readonly bots?: BotsClient | undefined;
}): JSX.Element {
  const client = useOptionalCanopyClient();
  const outer = useContext(BotsSnapshotContext);
  // `capabilities.bots` says the host serves the registry; without it the
  // Bots surfaces render as they do without Bots.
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

/** The window's Bot registry snapshot; `unavailable` with no provider. */
export function useSharedBotsSnapshot(): BotsSnapshot {
  return useContext(BotsSnapshotContext).snapshot;
}

/**
 * Reads the window's Bot registry again now, for a surface that waits on it
 * (first run's account step) and can't count on a subscribe notice, such as
 * after a failed read. Does nothing with no provider.
 */
export function useSharedBotsRefresh(): () => void {
  return useContext(BotsSnapshotContext).refresh;
}
