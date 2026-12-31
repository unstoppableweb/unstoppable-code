import { useCallback, useEffect } from 'react';
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type {
  BackgroundTaskStopOutcome,
  BackgroundTaskStopRequest,
  CanopyClient,
} from '@canopy/app-core';
import { useCanopyClient } from '../CanopyClientProvider';

export interface BackgroundTaskStopState {
  readonly pending: Readonly<Record<string, number>>;
  readonly markPending: (key: string) => number;
  readonly clearPending: (key: string, token?: number) => void;
}

export type BackgroundTaskStopStore = UseBoundStore<
  StoreApi<BackgroundTaskStopState>
>;

export function backgroundTaskStopKey(
  request: BackgroundTaskStopRequest,
): string {
  return JSON.stringify([
    request.projectId,
    request.worktreeId,
    request.chatId,
    request.taskId,
  ]);
}

function createBackgroundTaskStopStore(): BackgroundTaskStopStore {
  let nextToken = 0;
  return create<BackgroundTaskStopState>()((set) => ({
    pending: {},
    markPending: (key: string): number => {
      nextToken += 1;
      const token = nextToken;
      set((state) => ({ pending: { ...state.pending, [key]: token } }));
      return token;
    },
    clearPending: (key: string, token?: number): void => {
      set((state) => {
        const current = state.pending[key];
        if (current === undefined) return state;
        if (token !== undefined && current !== token) return state;
        return {
          pending: Object.fromEntries(
            Object.entries(state.pending).filter(([entry]) => entry !== key),
          ),
        };
      });
    },
  }));
}

const storesByClient = new WeakMap<CanopyClient, BackgroundTaskStopStore>();

export function backgroundTaskStopStoreFor(
  client: CanopyClient,
): BackgroundTaskStopStore {
  const existing = storesByClient.get(client);
  if (existing) return existing;
  const store = createBackgroundTaskStopStore();
  storesByClient.set(client, store);
  return store;
}

function parseBackgroundTaskStopKey(
  key: string,
): BackgroundTaskStopRequest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const parts = Array.from<unknown>(parsed);
  if (parts.length !== 4) return null;
  const [projectId, worktreeId, chatId, taskId] = parts;
  return typeof projectId === 'string' &&
    typeof worktreeId === 'string' &&
    typeof chatId === 'string' &&
    typeof taskId === 'string'
    ? { projectId, worktreeId, chatId, taskId }
    : null;
}

export function clearEndedBackgroundTaskStops(
  client: CanopyClient,
  chat: Omit<BackgroundTaskStopRequest, 'taskId'>,
  liveTaskIds: ReadonlySet<string>,
): void {
  const store = backgroundTaskStopStoreFor(client);
  for (const key of Object.keys(store.getState().pending)) {
    const request = parseBackgroundTaskStopKey(key);
    if (
      request &&
      request.projectId === chat.projectId &&
      request.worktreeId === chat.worktreeId &&
      request.chatId === chat.chatId &&
      !liveTaskIds.has(request.taskId)
    ) {
      store.getState().clearPending(key);
    }
  }
}

export async function requestBackgroundTaskStop(
  client: CanopyClient,
  request: BackgroundTaskStopRequest,
): Promise<BackgroundTaskStopOutcome> {
  const store = backgroundTaskStopStoreFor(client);
  const key = backgroundTaskStopKey(request);
  const token = store.getState().markPending(key);
  let outcome: BackgroundTaskStopOutcome;
  try {
    outcome = await client.command('activity.stopBackgroundTask', {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
      taskId: request.taskId,
    });
  } catch (error: unknown) {
    store.getState().clearPending(key, token);
    throw error;
  }
  if (outcome !== 'stopped') store.getState().clearPending(key, token);
  return outcome;
}

export interface BackgroundTaskStopControl {
  readonly stopping: boolean;
  readonly stop: () => Promise<BackgroundTaskStopOutcome>;
}

export function useBackgroundTaskStop(
  request: BackgroundTaskStopRequest,
  live: boolean,
): BackgroundTaskStopControl {
  const client = useCanopyClient();
  const store = backgroundTaskStopStoreFor(client);
  const { projectId, worktreeId, chatId, taskId } = request;
  const key = backgroundTaskStopKey({ projectId, worktreeId, chatId, taskId });
  const stopping = store((state) => state.pending[key] !== undefined);
  useEffect(() => {
    if (!live) store.getState().clearPending(key);
  }, [key, live, store]);
  const stop = useCallback(
    (): Promise<BackgroundTaskStopOutcome> =>
      requestBackgroundTaskStop(client, {
        projectId,
        worktreeId,
        chatId,
        taskId,
      }),
    [chatId, client, projectId, taskId, worktreeId],
  );
  return { stopping: live && stopping, stop };
}
