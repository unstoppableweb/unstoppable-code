'use client';

import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import {
  createWebActivityInventory,
  projectWebActivity,
} from '@/lib/remote-control/sidebar-activity-inventory';
import {
  sidebarActivityStandaloneChatKey,
  sidebarActivityWorktreeChatKey,
  useSidebarActivityModeStore,
  type SidebarActivityEntry,
} from '@canopy/app-state';
import type {
  SidebarActivityHost,
  SidebarActivityHostInventory,
} from '@canopy/ui-app';
import { snapshotWorkspaceMatchesContext } from '@canopy/ui-app';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { CanopyClient } from '@canopy/app-core';
import type {
  RemoteControlSessionShellState,
  RemoteControlStandaloneChatEntity,
} from './remote-control-types';

export interface WebSidebarActivityHostOptions {
  readonly authorityId: string | null;
  readonly context?: WorkspaceContext;
  readonly available: boolean;
  readonly client: Pick<CanopyClient, 'query' | 'subscribe'>;
  readonly state: Pick<
    RemoteControlSessionShellState,
    'workspaces' | 'worktrees' | 'chatSummaries' | 'overviewReadAt'
  >;
  readonly standaloneChats: readonly RemoteControlStandaloneChatEntity[];
  readonly unreadSignature: string;
  readonly activeChatKey: string | null;
  readonly onOpenChat: (entry: SidebarActivityEntry) => void;
  readonly onUnavailableChat?: () => void;
}

export function useWebSidebarActivityHost(
  options: WebSidebarActivityHostOptions,
): SidebarActivityHost | undefined {
  const {
    authorityId,
    available,
    client,
    state,
    standaloneChats,
    unreadSignature,
    activeChatKey,
    onOpenChat,
    onUnavailableChat,
    context,
  } = options;
  const sessionKey = JSON.stringify([authorityId, context ?? null]);
  const unreadKeys = useMemo(
    (): ReadonlySet<string> =>
      new Set(unreadSignature === '' ? [] : unreadSignature.split('\n')),
    [unreadSignature],
  );
  const inventory = useMemo(
    () => createWebActivityInventory(client, sessionKey),
    [client, sessionKey],
  );
  const active = useSidebarActivityModeStore(
    (store) =>
      available && store.enabled && store.sessionKey === inventory.sessionKey,
  );
  useEffect(() => {
    if (!active) {
      inventory.stop();
      return;
    }
    return inventory.stop;
  }, [active, inventory]);
  const refreshed = useSyncExternalStore(
    inventory.subscribe,
    inventory.getSnapshot,
    inventory.getSnapshot,
  );
  const projection = useMemo(
    () =>
      active
        ? projectWebActivity(
            state.chatSummaries,
            state.overviewReadAt,
            refreshed,
          )
        : undefined,
    [active, state.chatSummaries, state.overviewReadAt, refreshed],
  );
  const latestRef = useRef({ available, state, standaloneChats });
  const openRef = useRef(onOpenChat);
  const unavailableRef = useRef(onUnavailableChat);
  useEffect(() => {
    latestRef.current = { available, state, standaloneChats };
    openRef.current = onOpenChat;
    unavailableRef.current = onUnavailableChat;
  });

  return useMemo((): SidebarActivityHost | undefined => {
    if (!available) return undefined;
    const loadInventory = async (): Promise<SidebarActivityHostInventory> => {
      const snapshot = await inventory.load();
      return {
        inventory: {
          workspaces: snapshot.workspaces.filter((workspace) =>
            snapshotWorkspaceMatchesContext(workspace, context),
          ),
          worktrees: snapshot.worktrees,
          standaloneChats: snapshot.standaloneChats,
          chatSummaries: snapshot.chatSummaries,
        },
      };
    };
    return {
      sessionKey,
      loadInventory,
      ...projection,
      unreadKeys,
      activeChatKey,
      onOpenChat: (entry): void => {
        const current = latestRef.current;
        const parentId =
          entry.kind === 'worktree-chat'
            ? entry.workspaceLocalId
            : entry.projectLocalId;
        const parent = current.state.workspaces.find(
          (workspace) => workspace.localId === parentId && !workspace.hidden,
        );
        const worktreeChatExists = (): boolean => {
          if (entry.kind !== 'worktree-chat') return false;
          const inWorktree = (chat: {
            readonly scope: string;
            readonly workspaceLocalId?: string;
            readonly worktreeLocalId?: string;
          }): boolean =>
            chat.scope === 'worktree' &&
            chat.workspaceLocalId === entry.workspaceLocalId &&
            chat.worktreeLocalId === entry.worktreeLocalId;
          const live = current.state.chatSummaries.filter(inWorktree);
          const listed =
            live.length > 0
              ? live
              : (inventory.getSnapshot()?.chatSummaries.filter(inWorktree) ??
                []);
          return listed.some((chat) => chat.chatId === entry.chatId);
        };
        const exists =
          current.available &&
          parent &&
          (entry.kind === 'worktree-chat'
            ? current.state.worktrees.some(
                (tree) =>
                  tree.workspaceLocalId === entry.workspaceLocalId &&
                  tree.localId === entry.worktreeLocalId &&
                  !tree.hidden,
              ) && worktreeChatExists()
            : current.standaloneChats.some(
                (chat) =>
                  chat.projectLocalId === entry.projectLocalId &&
                  chat.localId === entry.chatId &&
                  !chat.archived,
              ));
        if (!exists) {
          unavailableRef.current?.();
          return;
        }
        openRef.current(entry);
      },
    };
  }, [
    activeChatKey,
    available,
    context,
    sessionKey,
    unreadKeys,
    projection,
    inventory,
  ]);
}

export function webActivityUnreadSignature(
  worktreeChats: readonly {
    readonly localId: string;
    readonly hasUnread?: boolean;
  }[],
  standaloneChats: readonly RemoteControlStandaloneChatEntity[],
): string {
  const keys: string[] = [];
  for (const chat of worktreeChats)
    if (chat.hasUnread === true) keys.push(chat.localId);
  for (const chat of standaloneChats)
    if (chat.hasUnread === true && chat.projectLocalId)
      keys.push(
        sidebarActivityStandaloneChatKey(chat.projectLocalId, chat.localId),
      );
  return keys.sort().join('\n');
}

export function webWorktreeReadStateChats(
  summaries: RemoteControlSessionShellState['chatSummaries'],
): {
  localId: string;
  hasUnread?: boolean;
  hasActiveChat?: boolean;
  lastMessageAt?: string;
}[] {
  return summaries.flatMap((summary) =>
    summary.scope === 'worktree' &&
    summary.workspaceLocalId !== undefined &&
    summary.worktreeLocalId !== undefined
      ? [
          {
            localId: sidebarActivityWorktreeChatKey(
              summary.workspaceLocalId,
              summary.worktreeLocalId,
              summary.chatId,
            ),
            hasUnread: summary.hasUnread,
            hasActiveChat: summary.turnActive,
            lastMessageAt: summary.lastMessageAt,
          },
        ]
      : [],
  );
}
