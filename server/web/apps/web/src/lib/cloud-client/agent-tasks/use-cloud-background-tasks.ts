'use client';

import { useMemo, useSyncExternalStore } from 'react';
import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import {
  cloudAgentTaskStore,
  type CloudAgentTaskStore,
} from './cloud-agent-task-store';

const EMPTY_TASKS: readonly BackgroundTask[] = [];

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

export function useCloudBackgroundTaskCounts(
  store: CloudAgentTaskStore = cloudAgentTaskStore,
): ReadonlyMap<string, number> {
  return useSyncExternalStore(
    store.subscribe,
    store.liveCounts,
    store.liveCounts,
  );
}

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
