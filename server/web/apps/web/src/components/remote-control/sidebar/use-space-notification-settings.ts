'use client';

import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { SidebarSurfaceProps } from '@canopy/ui-app';
import {
  SpaceNotificationSettingsStore,
  type SpaceNotificationFetch,
} from './space-notification-settings';

export type ResolveNotificationSpaceId = (
  workspaceLocalId: string,
  worktreeLocalId: string,
) => string | undefined;

export interface UseSpaceNotificationSettingsOptions {
  readonly accountKey: string | null;
  readonly resolveSpaceId: ResolveNotificationSpaceId;
  readonly fetchImpl?: SpaceNotificationFetch;
}

export interface SpaceNotificationSidebarProps {
  readonly getWorktreeNotificationSettings: NonNullable<
    SidebarSurfaceProps['getWorktreeNotificationSettings']
  >;
  readonly onWorktreeNotificationSettingsRequested: NonNullable<
    SidebarSurfaceProps['onWorktreeNotificationSettingsRequested']
  >;
  readonly onSetWorktreeNotificationLevel: NonNullable<
    SidebarSurfaceProps['onSetWorktreeNotificationLevel']
  >;
}

const browserFetch: SpaceNotificationFetch = (input, init) =>
  fetch(input, {
    ...init,
    credentials: 'same-origin',
    signal: AbortSignal.timeout(10_000),
  });

export function useSpaceNotificationSettings({
  accountKey,
  resolveSpaceId,
  fetchImpl = browserFetch,
}: UseSpaceNotificationSettingsOptions): SpaceNotificationSidebarProps {
  const { store, accountKey: storeAccountKey } = useMemo(
    () => ({
      accountKey,
      store: new SpaceNotificationSettingsStore(fetchImpl),
    }),
    [accountKey, fetchImpl],
  );
  useEffect(() => {
    return (): void => store.reset();
  }, [store]);
  const version = useSyncExternalStore(
    store.subscribe,
    store.getVersion,
    store.getVersion,
  );
  return useMemo(
    (): SpaceNotificationSidebarProps => ({
      getWorktreeNotificationSettings: (workspaceLocalId, worktreeLocalId) => {
        void version;
        if (storeAccountKey === null) return undefined;
        const id = resolveSpaceId(workspaceLocalId, worktreeLocalId);
        return id === undefined ? undefined : store.stateFor(id);
      },
      onWorktreeNotificationSettingsRequested: (
        workspaceLocalId,
        worktreeLocalId,
      ) => {
        if (storeAccountKey === null) return;
        const id = resolveSpaceId(workspaceLocalId, worktreeLocalId);
        if (id !== undefined) void store.refresh(id);
      },
      onSetWorktreeNotificationLevel: (
        workspaceLocalId,
        worktreeLocalId,
        choice,
      ) => {
        if (storeAccountKey === null) return;
        const id = resolveSpaceId(workspaceLocalId, worktreeLocalId);
        if (id !== undefined) void store.set(id, choice);
      },
    }),
    [storeAccountKey, resolveSpaceId, store, version],
  );
}
