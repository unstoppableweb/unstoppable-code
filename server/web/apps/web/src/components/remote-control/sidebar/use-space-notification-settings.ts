'use client';

import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { SidebarSurfaceProps } from '@canopy/ui-app';
import {
  SpaceNotificationSettingsStore,
  type SpaceNotificationFetch,
} from './space-notification-settings';

/**
 * Maps a rail row (a worktree, or a Cowork Work Entry in its workspace's
 * worktree slot) to the server notification space id the paired desktop
 * projected for it, or `undefined` when it has none. The id must come from
 * the projection: never derive it from names, hashes, or selection.
 */
export type ResolveNotificationSpaceId = (
  workspaceLocalId: string,
  worktreeLocalId: string,
) => string | undefined;

export interface UseSpaceNotificationSettingsOptions {
  /**
   * The signed-in account's Remote Control session; a change discards every
   * choice and pending save. `null` offers no choices.
   */
  readonly accountKey: string | null;
  readonly resolveSpaceId: ResolveNotificationSpaceId;
  /** Injected in tests; defaults to the browser's same-origin `fetch`. */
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

/**
 * One store for the whole rail, read synchronously per row on render and
 * refreshed only when a row's menu opens. Rows hold no subscription of
 * their own.
 */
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
        // `version` is read so this identity changes with the store.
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
