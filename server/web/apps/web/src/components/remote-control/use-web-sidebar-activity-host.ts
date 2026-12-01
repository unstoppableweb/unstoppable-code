'use client';

import { useEffect, useMemo, useRef } from 'react';
import {
  sidebarActivityStandaloneChatKey,
  sidebarActivityWorktreeChatKey,
  type SidebarActivityEntry,
} from '@canopy/app-state';
import type {
  SidebarActivityHost,
  SidebarActivityHostInventory,
} from '@canopy/ui-app';
import { snapshotWorkspaceMatchesContext } from '@canopy/ui-app';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { CanopyClient, SessionViewModel } from '@canopy/app-core';
import type {
  RemoteControlSessionShellState,
  RemoteControlStandaloneChatEntity,
} from './remote-control-types';

/** How long a complete inventory may take before Activity reports failure. */
export const WEB_ACTIVITY_INVENTORY_TIMEOUT_MS = 60_000;

/**
 * The composite rejects a complete inventory with this wording when its remote
 * leg changed mid-read (`workspaces-canopy-client.ts`).
 */
function isSupersededInventory(error: unknown): boolean {
  return error instanceof Error && /superseded/i.test(error.message);
}

class InventorySuperseded extends Error {
  constructor() {
    super('The Activity inventory was superseded.');
  }
}

/** Rejects after `ms`; the query keeps running and its result is dropped. */
function withInventoryTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('The Activity inventory timed out.')),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface WebSidebarActivityHostOptions {
  /**
   * The direct computer's authority id, or `null` with none. Part of the
   * Activity session key, so a new computer ends the current cycle.
   */
  readonly authorityId: string | null;
  readonly context?: WorkspaceContext;
  /** False hides Activity: no inventory scope, or the desktop is offline. */
  readonly available: boolean;
  /** The composite client the complete inventory is read through. */
  readonly client: Pick<CanopyClient, 'query'>;
  /**
   * Live shell state: `onOpenChat` checks a chat still exists against it, or,
   * for a worktree whose chats it has not loaded, against the last inventory.
   */
  readonly state: Pick<
    RemoteControlSessionShellState,
    'workspaces' | 'worktrees' | 'chatSummaries'
  >;
  /** Standalone chats with this session's read receipts applied. */
  readonly standaloneChats: readonly RemoteControlStandaloneChatEntity[];
  /** {@link webActivityUnreadSignature} of the live unread chats. */
  readonly unreadSignature: string;
  readonly activeChatKey: string | null;
  readonly onOpenChat: (entry: SidebarActivityEntry) => void;
  readonly onUnavailableChat?: () => void;
}

/**
 * Direct Remote Control host for the shared sidebar Activity mode (CAN-390,
 * CAN-7433). Each load reads the computer's complete, strict chat inventory
 * through the composite's `session.snapshot` with chat summaries, as desktop
 * does, and drops a result that lands after the computer, the context or the
 * availability changed. Drafts live on the desktop and are never supplied
 * here.
 */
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
  // A new set only when membership changes, so unchanged rows keep their props.
  const unreadKeys = useMemo(
    (): ReadonlySet<string> =>
      new Set(unreadSignature === '' ? [] : unreadSignature.split('\n')),
    [unreadSignature],
  );
  const latestRef = useRef({
    sessionKey,
    available,
    state,
    standaloneChats,
    unreadKeys,
  });
  const generationRef = useRef(0);
  // The last inventory this cycle loaded: it lists worktree chats the live
  // state has not loaded yet (a direct shell reads a worktree's chats only
  // once a view asks for them).
  const inventoryRef = useRef<{
    readonly generation: number;
    readonly chatSummaries: SessionViewModel['chatSummaries'];
  } | null>(null);
  const clientRef = useRef(client);
  const openRef = useRef(onOpenChat);
  const unavailableRef = useRef(onUnavailableChat);
  // Loads read these when they settle, always after this commit's effects.
  useEffect(() => {
    if (
      latestRef.current.sessionKey !== sessionKey ||
      latestRef.current.available !== available
    )
      generationRef.current++;
    latestRef.current = {
      sessionKey,
      available,
      state,
      standaloneChats,
      unreadKeys,
    };
    clientRef.current = client;
    openRef.current = onOpenChat;
    unavailableRef.current = onUnavailableChat;
  });

  useEffect(
    () => () => {
      generationRef.current++;
    },
    [],
  );

  return useMemo((): SidebarActivityHost | undefined => {
    if (!available) return undefined;
    const loadInventory = async (): Promise<SidebarActivityHostInventory> => {
      const generation = generationRef.current;
      const current = (): boolean =>
        generation === generationRef.current && latestRef.current.available;
      const read = (): Promise<SessionViewModel> =>
        withInventoryTimeout(
          clientRef.current.query('session.snapshot', {
            includeChatSummaries: true,
          }),
          WEB_ACTIVITY_INVENTORY_TIMEOUT_MS,
        );
      let snapshot: SessionViewModel;
      try {
        snapshot = await read();
      } catch (error) {
        // The composite's remote leg changed mid-read. That is not a failure:
        // when this cycle still stands (the same computer came back), read
        // again against the new leg; otherwise the new session key has
        // already ended this cycle.
        if (!isSupersededInventory(error) || !current()) throw error;
        snapshot = await read();
      }
      if (!current()) throw new InventorySuperseded();
      inventoryRef.current = {
        generation,
        chatSummaries: snapshot.chatSummaries,
      };
      return {
        inventory: {
          workspaces: snapshot.workspaces.filter((workspace) =>
            snapshotWorkspaceMatchesContext(workspace, context),
          ),
          worktrees: snapshot.worktrees,
          standaloneChats: snapshot.standaloneChats,
          chatSummaries: snapshot.chatSummaries,
        },
        unreadKeys: latestRef.current.unreadKeys,
      };
    };
    return {
      sessionKey,
      loadInventory,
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
          // A worktree the live state has loaded answers for itself; until
          // then this cycle's inventory vouches for its chats.
          const live = current.state.chatSummaries.filter(inWorktree);
          const inventory = inventoryRef.current;
          const listed =
            live.length > 0
              ? live
              : inventory?.generation === generationRef.current
                ? inventory.chatSummaries.filter(inWorktree)
                : [];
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
  }, [activeChatKey, available, context, sessionKey, unreadKeys]);
}

/**
 * Unread Activity keys as one sorted signature, so a caller can memoize the
 * set on membership rather than on every projection update.
 */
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

/**
 * Worktree chat summaries in the read-receipt shape, keyed by Activity key so
 * receipts never collide across scopes.
 */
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
