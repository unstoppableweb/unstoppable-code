import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import type { SidebarActivityHost } from '@canopy/ui-app';
import {
  sidebarActivityChatStatus,
  sidebarActivityStandaloneChatKey,
  sidebarActivityWorktreeChatKey,
  type SidebarActivityChatStatus,
} from '@canopy/app-state';
import type { CanopyClient, SessionViewModel } from '@canopy/app-core';
import {
  COMPUTER_CHANGE_QUIET_MS,
  COMPUTER_CHANGE_MAX_WAIT_MS,
  createQuietRefresh,
} from '@/lib/remote-control-direct/computer-refresh';

export const WEB_ACTIVITY_INVENTORY_TIMEOUT_MS = 60_000;

function isSupersededInventory(error: unknown): boolean {
  return error instanceof Error && /superseded/i.test(error.message);
}

class InventorySuperseded extends Error {
  constructor() {
    super('The Activity inventory was superseded.');
  }
}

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

interface ActivityRows extends Pick<
  SessionViewModel,
  'chatSummaries' | 'standaloneChats' | 'worktrees'
> {
  readonly readAt: number;
}
interface WebActivityInventory {
  readonly sessionKey: string;
  load(): Promise<SessionViewModel>;
  stop(): void;
  getSnapshot(): ActivityRows | undefined;
  subscribe(listener: () => void): () => void;
}

export function createWebActivityInventory(
  client: Pick<CanopyClient, 'query' | 'subscribe'>,
  sessionKey: string,
): WebActivityInventory {
  const listeners = new Set<() => void>();
  let refreshed: ActivityRows | undefined;
  let cancel: (() => void) | undefined;
  const publish = (rows: ActivityRows | undefined): void => {
    if (refreshed === rows) return;
    refreshed = rows;
    for (const listener of listeners) listener();
  };
  const stop = (): void => {
    cancel?.();
    cancel = undefined;
    publish(undefined);
  };
  const read = async (): Promise<{
    snapshot: SessionViewModel;
    readAt: number;
  }> => {
    const readAt = performance.now();
    const snapshot = await withInventoryTimeout(
      client.query('session.snapshot', {
        includeChatSummaries: true,
        compactChats: true,
      }),
      WEB_ACTIVITY_INVENTORY_TIMEOUT_MS,
    );
    return { snapshot, readAt };
  };

  const load = async (): Promise<SessionViewModel> => {
    stop();
    let disposed = false;
    let reading = true;
    let again = false;
    const finished = (): void => {
      reading = false;
      if (again && !disposed) {
        again = false;
        quiet.request();
      }
    };
    const refresh = async (): Promise<void> => {
      if (disposed) return;
      reading = true;
      try {
        const {
          snapshot: { chatSummaries, standaloneChats, worktrees },
          readAt,
        } = await read();
        if (disposed) return;
        publish({ chatSummaries, standaloneChats, worktrees, readAt });
      } catch {
      } finally {
        finished();
      }
    };
    const quiet = createQuietRefresh(() => void refresh(), {
      quietMs: COMPUTER_CHANGE_QUIET_MS,
      maxWaitMs: COMPUTER_CHANGE_MAX_WAIT_MS,
    });
    const unsubscribe = client.subscribe('session.snapshot-stale', () => {
      if (reading) again = true;
      else quiet.request();
    });
    cancel = () => {
      disposed = true;
      quiet.cancel();
      unsubscribe();
    };
    try {
      const { snapshot, readAt } = await read().catch((error: unknown) => {
        if (disposed || !isSupersededInventory(error)) throw error;
        return read();
      });
      if (disposed) throw new InventorySuperseded();
      publish({
        chatSummaries: snapshot.chatSummaries,
        standaloneChats: snapshot.standaloneChats,
        worktrees: snapshot.worktrees,
        readAt,
      });
      finished();
      return snapshot;
    } catch (error) {
      if (!disposed) stop();
      throw error;
    }
  };

  return {
    sessionKey,
    load,
    stop,
    getSnapshot: () => refreshed,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function projectWebActivity(
  summaries: RemoteControlSessionShellState['chatSummaries'],
  overviewReadAt: number | undefined,
  refreshed: ActivityRows | undefined,
): Pick<SidebarActivityHost, 'refreshed' | 'knownScopes' | 'liveChats'> {
  const knownScopes = new Set<string>();
  const liveChats = new Map<string, SidebarActivityChatStatus>();

  const retained = new Set<string>();
  for (const chat of summaries) {
    if (
      chat.scope !== 'worktree' ||
      !chat.workspaceLocalId ||
      !chat.worktreeLocalId
    )
      continue;
    knownScopes.add(chat.workspaceLocalId + '/' + chat.worktreeLocalId);
    if (refreshed && (chat.worktreeReadAt ?? -1) < refreshed.readAt)
      retained.add(
        sidebarActivityWorktreeChatKey(
          chat.workspaceLocalId,
          chat.worktreeLocalId,
          chat.chatId,
        ),
      );
  }
  if (retained.size) {
    for (const chat of refreshed?.chatSummaries ?? []) {
      if (
        chat.scope !== 'worktree' ||
        !chat.workspaceLocalId ||
        !chat.worktreeLocalId
      )
        continue;
      const key = sidebarActivityWorktreeChatKey(
        chat.workspaceLocalId,
        chat.worktreeLocalId,
        chat.chatId,
      );
      if (retained.has(key))
        liveChats.set(key, sidebarActivityChatStatus(chat));
    }
  }

  if (!refreshed) return { knownScopes, liveChats };
  const newer = (overviewReadAt ?? -1) < refreshed.readAt;
  if (newer) {
    for (const chat of refreshed.standaloneChats) {
      if (!chat.projectLocalId || !chat.localId) continue;
      liveChats.set(
        sidebarActivityStandaloneChatKey(chat.projectLocalId, chat.localId),
        sidebarActivityChatStatus(chat),
      );
    }
  }
  return {
    knownScopes,
    liveChats,
    refreshed: {
      chatSummaries: refreshed.chatSummaries,
      standaloneChats: refreshed.standaloneChats,
      worktrees: newer ? refreshed.worktrees : undefined,
    },
  };
}
