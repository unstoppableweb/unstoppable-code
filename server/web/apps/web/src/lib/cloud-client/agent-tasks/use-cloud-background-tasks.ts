'use client';

import { useMemo, useSyncExternalStore } from 'react';
import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import {
  cloudAgentTaskStore,
  type CloudAgentTaskStore,
} from './cloud-agent-task-store';

const EMPTY_TASKS: readonly BackgroundTask[] = [];

/** One cloud chat's background tasks; empty for any other chat. */
export function useCloudChatBackgroundTasks(
  chatId: string | undefined,
  store: CloudAgentTaskStore = cloudAgentTaskStore,
): readonly BackgroundTask[] {
  const cloudChatId =
    chatId !== undefined && isCloudLocalId(chatId) ? chatId : undefined;
  return useSyncExternalStore(
    store.subscribe,
    () =>
      cloudChatId === undefined ? EMPTY_TASKS : store.chatTasks(cloudChatId),
    () => EMPTY_TASKS,
  );
}

/**
 * The background tasks of `chatIds` (a worktree's chats), newest change
 * first, as desktop's Activity section lists its worktree's processes.
 */
export function useCloudChatsBackgroundTasks(
  chatIds: readonly string[],
  store: CloudAgentTaskStore = cloudAgentTaskStore,
): readonly BackgroundTask[] {
  const chatIdsKey = chatIds.filter(isCloudLocalId).join('\n');
  const getSnapshot = useMemo(
    () => chatsTasksSnapshot(store, chatIdsKey),
    [chatIdsKey, store],
  );
  return useSyncExternalStore(store.subscribe, getSnapshot, () => EMPTY_TASKS);
}

/** Live background tasks per cloud chat, only chats with at least one. */
export function useCloudBackgroundTaskCounts(
  store: CloudAgentTaskStore = cloudAgentTaskStore,
): ReadonlyMap<string, number> {
  return useSyncExternalStore(
    store.subscribe,
    store.liveCounts,
    store.liveCounts,
  );
}

/**
 * A snapshot reader for several chats' tasks that returns the same array
 * while none of their lists changes, as `useSyncExternalStore` requires.
 */
function chatsTasksSnapshot(
  store: CloudAgentTaskStore,
  chatIdsKey: string,
): () => readonly BackgroundTask[] {
  const ids = chatIdsKey === '' ? [] : chatIdsKey.split('\n');
  let cached: readonly BackgroundTask[] = EMPTY_TASKS;
  let cachedLists: readonly (readonly BackgroundTask[])[] = [];
  return () => {
    const lists = ids.map((chatId) => store.chatTasks(chatId));
    if (
      lists.length === cachedLists.length &&
      lists.every((tasks, index) => tasks === cachedLists[index])
    )
      return cached;
    cachedLists = lists;
    const tasks = lists.flat();
    cached =
      tasks.length === 0
        ? EMPTY_TASKS
        : tasks.sort(
            (left, right) =>
              right.updatedAt - left.updatedAt ||
              left.id.localeCompare(right.id),
          );
    return cached;
  };
}
