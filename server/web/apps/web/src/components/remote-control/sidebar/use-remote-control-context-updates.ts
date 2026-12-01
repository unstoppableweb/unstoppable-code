'use client';

import { useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { createRemoteControlContextUpdatesTracker } from '@/lib/remote-control/context-updates-tracker';
import { SidebarStoreContext } from './sidebar-context';

const NO_SOURCES: readonly never[] = [];
const noopSubscribe = (): (() => void) => (): void => {};

/**
 * Other-context updates for the portal's footer scope switcher (CAN-3522).
 * A thin consumer: `@/lib/remote-control/context-updates-tracker` owns the carryover
 * state and its timer; this hook feeds it the sidebar store's snapshot and
 * authoritative legs and subscribes to the result. Outside the sidebar data
 * provider there is nothing to observe, so nothing is reported.
 */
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
