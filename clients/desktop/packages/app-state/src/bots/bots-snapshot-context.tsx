'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { BotsSnapshot } from '@canopy/app-core';
import { useOptionalCanopyClient } from '../CanopyClientProvider';
import {
  UNAVAILABLE_BOTS_SNAPSHOT,
  useBotsSnapshot,
} from './use-bots-snapshot';

const BotsSnapshotContext = createContext<BotsSnapshot>(
  UNAVAILABLE_BOTS_SNAPSHOT,
);

/**
 * The window's one Bot registry read for the Bots section, the pinned rows
 * and the Bots list, so a registry change costs one read however many
 * surfaces show Bots. Mount it once per window, inside the
 * `CanopyClientProvider`. Reads only on a host that reports
 * `capabilities.bots`.
 */
export function BotsSnapshotProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const client = useOptionalCanopyClient();
  // `capabilities.bots` says the host serves the registry; without it the
  // Bots surfaces render as they do without Bots.
  const snapshot = useBotsSnapshot(
    client?.capabilities.bots === true ? client.bots : undefined,
  );
  return (
    <BotsSnapshotContext.Provider value={snapshot}>
      {children}
    </BotsSnapshotContext.Provider>
  );
}

/** The window's Bot registry snapshot; `unavailable` with no provider. */
export function useSharedBotsSnapshot(): BotsSnapshot {
  return useContext(BotsSnapshotContext);
}
