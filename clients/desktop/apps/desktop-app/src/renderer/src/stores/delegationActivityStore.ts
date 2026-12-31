import { create } from 'zustand';
import type { ChatDelegationActivity } from '@canopy/desktop-shared/types';

export interface ChatDelegationActivityEntry {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly live: number;
  readonly queued: number;
}

export interface ChatDelegationTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface DelegationActivityState {
  byChat: Readonly<Record<string, ChatDelegationActivityEntry>>;
  hydrated: boolean;
  hydrate: (activities: readonly ChatDelegationActivity[]) => void;
  applyActivity: (activity: ChatDelegationActivity) => void;
  reset: () => void;
}

export function chatDelegationKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}/${worktreeId}/${chatId}`;
}

function hasWork(counts: { live: number; queued: number }): boolean {
  return counts.live + counts.queued > 0;
}

function toEntry(
  activity: ChatDelegationActivity,
): ChatDelegationActivityEntry {
  return {
    projectId: activity.projectId,
    worktreeId: activity.worktreeId,
    chatId: activity.chatId,
    live: Math.max(0, activity.live),
    queued: Math.max(0, activity.queued),
  };
}

type SettledListener = (target: ChatDelegationTarget) => void;
const settledListeners = new Set<SettledListener>();

function notifySettled(targets: readonly ChatDelegationTarget[]): void {
  for (const target of targets) {
    settledListeners.forEach((listener: SettledListener): void => {
      try {
        listener(target);
      } catch {}
    });
  }
}

export function subscribeChatDelegatesSettled(
  listener: SettledListener,
): () => void {
  settledListeners.add(listener);
  return (): void => {
    settledListeners.delete(listener);
  };
}

export const useDelegationActivityStore = create<DelegationActivityState>(
  (set, get) => ({
    byChat: {},
    hydrated: false,
    hydrate: (activities): void => {
      const previous = get().byChat;
      const next: Record<string, ChatDelegationActivityEntry> = {};
      for (const activity of activities) {
        if (!hasWork(activity)) continue;
        next[
          chatDelegationKey(
            activity.projectId,
            activity.worktreeId,
            activity.chatId,
          )
        ] = toEntry(activity);
      }
      const settled = Object.entries(previous)
        .filter(([key]) => next[key] === undefined)
        .map(([, entry]) => ({
          projectId: entry.projectId,
          worktreeId: entry.worktreeId,
          chatId: entry.chatId,
        }));
      set({ byChat: next, hydrated: true });
      notifySettled(settled);
    },
    applyActivity: (activity): void => {
      const key = chatDelegationKey(
        activity.projectId,
        activity.worktreeId,
        activity.chatId,
      );
      const previous = get().byChat[key];
      if (!hasWork(activity)) {
        if (previous === undefined) return;
        const next = { ...get().byChat };
        delete next[key];
        set({ byChat: next });
        notifySettled([
          {
            projectId: activity.projectId,
            worktreeId: activity.worktreeId,
            chatId: activity.chatId,
          },
        ]);
        return;
      }
      if (
        previous !== undefined &&
        previous.live === activity.live &&
        previous.queued === activity.queued
      ) {
        return;
      }
      set({ byChat: { ...get().byChat, [key]: toEntry(activity) } });
    },
    reset: (): void => {
      set({ byChat: {}, hydrated: false });
    },
  }),
);

export function selectChatHasLiveDelegates(
  state: DelegationActivityState,
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  const entry = state.byChat[chatDelegationKey(projectId, worktreeId, chatId)];
  return entry !== undefined && hasWork(entry);
}

export function selectWorktreeHasLiveDelegates(
  state: DelegationActivityState,
  projectId: string,
  worktreeId: string,
): boolean {
  for (const entry of Object.values(state.byChat)) {
    if (
      entry.projectId === projectId &&
      entry.worktreeId === worktreeId &&
      hasWork(entry)
    ) {
      return true;
    }
  }
  return false;
}

export function selectDelegationCountsByWorktree(
  state: DelegationActivityState,
  projectId: string,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of Object.values(state.byChat)) {
    if (entry.projectId !== projectId || !hasWork(entry)) continue;
    counts[entry.worktreeId] =
      (counts[entry.worktreeId] ?? 0) + entry.live + entry.queued;
  }
  return counts;
}

export function chatHasLiveDelegates(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return selectChatHasLiveDelegates(
    useDelegationActivityStore.getState(),
    projectId,
    worktreeId,
    chatId,
  );
}

let disposeInitialization: (() => void) | null = null;

export function initializeDelegationActivityStore(): () => void {
  if (disposeInitialization !== null) {
    return disposeInitialization;
  }
  const api =
    typeof window === 'undefined' ? undefined : window.api?.managedDelegation;
  if (
    api === undefined ||
    typeof api.listActivity !== 'function' ||
    typeof api.onActivityChanged !== 'function'
  ) {
    return (): void => {};
  }

  let disposed = false;
  let snapshotApplied = false;
  const buffered: ChatDelegationActivity[] = [];
  const unsubscribe = api.onActivityChanged((activity): void => {
    if (disposed) return;
    if (!snapshotApplied) {
      buffered.push(activity);
      return;
    }
    useDelegationActivityStore.getState().applyActivity(activity);
  });

  const applySnapshot = (
    activities: readonly ChatDelegationActivity[],
  ): void => {
    if (disposed) return;
    const store = useDelegationActivityStore.getState();
    store.hydrate(activities);
    snapshotApplied = true;
    for (const activity of buffered.splice(0)) {
      store.applyActivity(activity);
    }
  };

  void api
    .listActivity()
    .then(applySnapshot)
    .catch((): void => {
      applySnapshot([]);
    });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    buffered.length = 0;
    if (disposeInitialization === dispose) {
      disposeInitialization = null;
    }
  };
  disposeInitialization = dispose;
  return dispose;
}
