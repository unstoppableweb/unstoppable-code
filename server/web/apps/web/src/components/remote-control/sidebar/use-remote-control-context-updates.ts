'use client';

import { useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { createRemoteControlContextUpdatesTracker } from '@/lib/remote-control/context-updates-tracker';
import { SidebarStoreContext } from './sidebar-context';

const NO_SOURCES: readonly never[] = [];
const noopSubscribe = (): (() => void) => (): void => {};

export function useRemoteControlContextUpdates(
  context: WorkspaceContext,
  enabled: boolean,
): ReadonlySet<string> {
  const store = useContext(SidebarStoreContext);
  const snapshot = useSyncExternalStore(
    store?.subscribeValue ?? noopSubscribe,
    () => store?.getValue().snapshot ?? null,
    () => store?.getValue().snapshot ?? null,
  );
  const sources = useSyncExternalStore(
    store?.subscribeValue ?? noopSubscribe,
    () => store?.getValue().activitySources ?? NO_SOURCES,
    () => store?.getValue().activitySources ?? NO_SOURCES,
  );
  const [tracker] = useState(createRemoteControlContextUpdatesTracker);

  useEffect((): (() => void) => (): void => tracker.dispose(), [tracker]);
  useEffect((): void => {
    tracker.update({ enabled, context, snapshot, sources });
  }, [tracker, enabled, context, snapshot, sources]);

  return useSyncExternalStore(
    tracker.subscribe,
    tracker.getUpdates,
    tracker.getUpdates,
  );
}
