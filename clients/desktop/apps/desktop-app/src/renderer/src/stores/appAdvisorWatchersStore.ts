import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { create, type StoreApi } from 'zustand';
import type {
  AppAdvisorWatcherChatFiringHoldRequest,
  AppAdvisorWatcherCreateRequest,
  AppAdvisorWatcherDestination,
  AppAdvisorWatcherSummary,
  SetupAppAdvisorWatchersResult,
} from '@canopy/desktop-shared/types';

export interface WatcherTargetChat {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface AppAdvisorWatchersStore {
  watchers: AppAdvisorWatcherSummary[];
  completedWatchers: AppAdvisorWatcherSummary[];
  loading: boolean;
  hydrated: boolean;
  error: string | null;
  deleteErrors: Record<string, string>;
  subscribeBridge: () => () => void;
  hydrate: () => Promise<void>;
  deleteWatcher: (
    watcherId: string,
    options?: { notifySubscriber?: boolean },
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  watchersForChat: (chatId: string) => AppAdvisorWatcherSummary[];
  watchersForDestination: (
    destination: AppAdvisorWatcherDestination,
  ) => AppAdvisorWatcherSummary[];
  watchersForTargetChat: (
    target: WatcherTargetChat,
  ) => AppAdvisorWatcherSummary[];
  createWatcher: (
    request: AppAdvisorWatcherCreateRequest,
  ) => Promise<SetupAppAdvisorWatchersResult>;
  updateWatcherFollowUp: (
    watcherId: string,
    followUpInstruction: string | undefined,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  holdChatFiring: (request: AppAdvisorWatcherChatFiringHoldRequest) => void;
  releaseChatFiring: (request: AppAdvisorWatcherChatFiringHoldRequest) => void;
}

function isVisibleWatcher(watcher: AppAdvisorWatcherSummary): boolean {
  return watcher.status === 'active' || watcher.status === 'delivery_failed';
}

function pruneDeleteErrors(
  existing: Record<string, string>,
  watchers: AppAdvisorWatcherSummary[],
): Record<string, string> {
  if (Object.keys(existing).length === 0) return existing;
  const presentIds = new Set(watchers.map((w) => w.id));
  let changed = false;
  const next: Record<string, string> = {};
  for (const [id, message] of Object.entries(existing)) {
    if (presentIds.has(id)) {
      next[id] = message;
    } else {
      changed = true;
    }
  }
  return changed ? next : existing;
}

export async function readWatcherListed({
  id,
  status,
}: Pick<AppAdvisorWatcherSummary, 'id' | 'status'>): Promise<
  boolean | undefined
> {
  const api =
    typeof window !== 'undefined' ? window.api?.appAdvisor : undefined;
  try {
    const rows = await (status === 'active'
      ? api?.listWatchers?.()
      : api?.listCompletedWatchers?.());
    return rows?.some((row) => row.id === id);
  } catch (error: unknown) {
    reportClientAppError(error, {
      source: 'app_advisor_watchers.read_watcher_listed',
    });
    return undefined;
  }
}

let completedRefreshInFlight = false;
let completedRefreshQueued = false;

function watcherList(
  previous: AppAdvisorWatcherSummary[],
  next: AppAdvisorWatcherSummary[],
): AppAdvisorWatcherSummary[] {
  return previous.length === 0 && next.length === 0 ? previous : next;
}

async function refreshCompletedWatchers(
  set: StoreApi<AppAdvisorWatchersStore>['setState'],
): Promise<void> {
  const api =
    typeof window !== 'undefined' ? window.api?.appAdvisor : undefined;
  if (!api?.listCompletedWatchers) return;
  if (completedRefreshInFlight) {
    completedRefreshQueued = true;
    return;
  }
  completedRefreshInFlight = true;
  try {
    const completedWatchers = await api.listCompletedWatchers();
    set((state) => ({
      completedWatchers: watcherList(
        state.completedWatchers,
        completedWatchers,
      ),
    }));
  } catch {
  } finally {
    completedRefreshInFlight = false;
    if (completedRefreshQueued) {
      completedRefreshQueued = false;
      void refreshCompletedWatchers(set);
    }
  }
}

export const useAppAdvisorWatchersStore = create<AppAdvisorWatchersStore>(
  (set, get) => ({
    watchers: [],
    completedWatchers: [],
    loading: false,
    hydrated: false,
    error: null,
    deleteErrors: {},
    subscribeBridge: (): (() => void) => {
      const api =
        typeof window !== 'undefined' ? window.api?.appAdvisor : undefined;
      if (!api?.onWatchersChanged) {
        return (): void => undefined;
      }
      return api.onWatchersChanged((next) => {
        set((state) => ({
          watchers: watcherList(state.watchers, next),
          hydrated: true,
          deleteErrors: pruneDeleteErrors(state.deleteErrors, next),
        }));
        void refreshCompletedWatchers(set);
      });
    },
    hydrate: async (): Promise<void> => {
      const api =
        typeof window !== 'undefined' ? window.api?.appAdvisor : undefined;
      if (!api?.listWatchers) {
        set({ loading: false, hydrated: true, error: null });
        return;
      }
      set({ loading: true, error: null });
      try {
        const watchers = await api.listWatchers();
        set((state) => ({
          watchers: watcherList(state.watchers, watchers),
          loading: false,
          hydrated: true,
          error: null,
          deleteErrors: pruneDeleteErrors(state.deleteErrors, watchers),
        }));
        void refreshCompletedWatchers(set);
      } catch (error: unknown) {
        const message =
          error instanceof Error
            ? error.message
            : `Failed to load ${ORCHESTRATOR_LABEL} watchers.`;
        set({ loading: false, error: message });
      }
    },
    deleteWatcher: async (
      watcherId,
      options,
    ): Promise<{ ok: true } | { ok: false; error: string }> => {
      const api =
        typeof window !== 'undefined' ? window.api?.appAdvisor : undefined;
      if (!api?.deleteWatcher) {
        const result = {
          ok: false as const,
          error: `${ORCHESTRATOR_LABEL} IPC unavailable.`,
        };
        set((state) => ({
          deleteErrors: { ...state.deleteErrors, [watcherId]: result.error },
        }));
        return result;
      }
      try {
        const result = await api.deleteWatcher(
          options?.notifySubscriber === true
            ? { watcherId, notifySubscriber: true }
            : watcherId,
        );
        if (result.ok) {
          set((state) => {
            if (!(watcherId in state.deleteErrors)) return {};
            const next = { ...state.deleteErrors };
            delete next[watcherId];
            return { deleteErrors: next };
          });
        } else {
          set((state) => ({
            deleteErrors: { ...state.deleteErrors, [watcherId]: result.error },
          }));
        }
        return result;
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : 'Failed to delete watcher.';
        const result = { ok: false as const, error: message };
        set((state) => ({
          deleteErrors: { ...state.deleteErrors, [watcherId]: message },
        }));
        return result;
      }
    },
    watchersForChat: (chatId): AppAdvisorWatcherSummary[] => {
      return get().watchers.filter(
        (watcher) =>
          watcher.destination.chatId === chatId && isVisibleWatcher(watcher),
      );
    },
    watchersForDestination: (destination): AppAdvisorWatcherSummary[] => {
      return get().watchers.filter(
        (watcher) =>
          watcher.destination.projectId === destination.projectId &&
          watcher.destination.worktreeId === destination.worktreeId &&
          watcher.destination.chatId === destination.chatId &&
          isVisibleWatcher(watcher),
      );
    },
    watchersForTargetChat: (target): AppAdvisorWatcherSummary[] => {
      return get().watchers.filter(
        (watcher) =>
          watcher.target.kind === 'worktree_chat' &&
          watcher.target.projectId === target.projectId &&
          watcher.target.worktreeId === target.worktreeId &&
          watcher.target.chatId === target.chatId &&
          isVisibleWatcher(watcher),
      );
    },
    createWatcher: async (request): Promise<SetupAppAdvisorWatchersResult> => {
      const api =
        typeof window !== 'undefined' ? window.api?.appAdvisor : undefined;
      if (!api?.createWatcher) {
        return { ok: false, error: `${ORCHESTRATOR_LABEL} IPC unavailable.` };
      }
      try {
        return await api.createWatcher(request);
      } catch (error: unknown) {
        return {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : 'Failed to create watcher.',
        };
      }
    },
    updateWatcherFollowUp: async (
      watcherId,
      followUpInstruction,
    ): Promise<{ ok: true } | { ok: false; error: string }> => {
      const api =
        typeof window !== 'undefined' ? window.api?.appAdvisor : undefined;
      if (!api?.updateWatcher) {
        return { ok: false, error: `${ORCHESTRATOR_LABEL} IPC unavailable.` };
      }
      try {
        return await api.updateWatcher({ watcherId, followUpInstruction });
      } catch (error: unknown) {
        return {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : 'Failed to update watcher.',
        };
      }
    },
    holdChatFiring: (request): void => {
      const api =
        typeof window !== 'undefined' ? window.api?.appAdvisor : undefined;
      if (!api?.holdChatFiring) return;
      void api.holdChatFiring(request).catch((error: unknown) => {
        reportClientAppError(error, {
          source: 'app_advisor_watchers.hold_chat_firing',
        });
      });
    },
    releaseChatFiring: (request): void => {
      const api =
        typeof window !== 'undefined' ? window.api?.appAdvisor : undefined;
      if (!api?.releaseChatFiring) return;
      void api.releaseChatFiring(request).catch((error: unknown) => {
        reportClientAppError(error, {
          source: 'app_advisor_watchers.release_chat_firing',
        });
      });
    },
  }),
);

let retainedWatchersBridge: { refs: number; unsubscribe: () => void } | null =
  null;

export function retainAppAdvisorWatchersBridge(): () => void {
  const store = useAppAdvisorWatchersStore.getState();
  if (!retainedWatchersBridge) {
    retainedWatchersBridge = { refs: 0, unsubscribe: store.subscribeBridge() };
  }
  const bridge = retainedWatchersBridge;
  bridge.refs += 1;
  if (!store.hydrated && !store.loading) {
    void store.hydrate();
  }
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    bridge.refs -= 1;
    if (bridge.refs === 0 && retainedWatchersBridge === bridge) {
      retainedWatchersBridge = null;
      bridge.unsubscribe();
    }
  };
}
