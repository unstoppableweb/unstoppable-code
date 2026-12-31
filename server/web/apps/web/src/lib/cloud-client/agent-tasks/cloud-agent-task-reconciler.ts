import { isLiveBackgroundTask } from '@/lib/cloud/cloud-background-tasks';
import type { CloudAgentTask } from '@/lib/cloud/core-wire';
import {
  cloudAgentTaskStore,
  type CloudAgentTaskStore,
} from './cloud-agent-task-store';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  CLOUD_TASK_READ_IDS_MAX,
  CloudSubagentReadError,
  readCloudChatAgentTasks,
} from './cloud-subagent-reads';

export interface CloudAgentTaskListQuery {
  readonly status: 'live' | 'all';
  readonly taskIds?: readonly string[];
}

export async function readChatTasksForReconcile(
  chatId: string,
  query: CloudAgentTaskListQuery,
  webCore: WebCoreConnection | null,
): Promise<readonly CloudAgentTask[] | null> {
  try {
    const read = await readCloudChatAgentTasks(
      cloudExternalIdOf(chatId),
      query,
      undefined,
      webCore,
    );
    return read.kind === 'ok' ? read.value : null;
  } catch (error) {
    if (error instanceof CloudSubagentReadError && error.status === 404)
      return null;
    throw error;
  }
}

export type CloudAgentTaskReconcileReason = 'reconnect' | 'visible' | 'timer';

export type CloudAgentTaskSink = (tasks: readonly CloudAgentTask[]) => void;

export interface CloudAgentTaskReconciler {
  readonly request: (
    chatId: string,
    reason: CloudAgentTaskReconcileReason,
  ) => void;
  readonly registerSink: (
    chatId: string,
    sink: CloudAgentTaskSink,
  ) => () => void;
  readonly start: (webCore?: () => WebCoreConnection | null) => () => void;
  readonly reset: () => void;
}

export interface CloudAgentTaskReconcilerOptions {
  readonly store?: CloudAgentTaskStore;
  readonly read?: (
    chatId: string,
    query: CloudAgentTaskListQuery,
    webCore: WebCoreConnection | null,
  ) => Promise<readonly CloudAgentTask[] | null>;
  readonly intervalMs?: number;
  readonly minSpacingMs?: number;
  readonly unavailableMs?: number;
  readonly now?: () => number;
  readonly page?: ReconcilerPage;
}

export interface ReconcilerPage {
  readonly isVisible: () => boolean;
  readonly onVisible: (listener: () => void) => () => void;
}

const DEFAULT_INTERVAL_MS = 15_000;
const DEFAULT_MIN_SPACING_MS = 5_000;
const DEFAULT_UNAVAILABLE_MS = 5 * 60_000;

function browserPage(): ReconcilerPage | undefined {
  if (typeof document === 'undefined' || typeof window === 'undefined')
    return undefined;
  return {
    isVisible: () => document.visibilityState !== 'hidden',
    onVisible(listener) {
      const onVisibility = (): void => {
        if (document.visibilityState === 'visible') listener();
      };
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('focus', listener);
      return () => {
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('focus', listener);
      };
    },
  };
}

function liveChatIds(store: CloudAgentTaskStore): readonly string[] {
  return [...store.liveCounts().keys()];
}

export function createCloudAgentTaskReconciler(
  options: CloudAgentTaskReconcilerOptions = {},
): CloudAgentTaskReconciler {
  const store = options.store ?? cloudAgentTaskStore;
  const read = options.read ?? readChatTasksForReconcile;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const minSpacingMs = options.minSpacingMs ?? DEFAULT_MIN_SPACING_MS;
  const unavailableMs = options.unavailableMs ?? DEFAULT_UNAVAILABLE_MS;
  const now = options.now ?? Date.now;
  const sinks = new Map<string, Set<CloudAgentTaskSink>>();
  let inFlight = new Set<string>();
  let lastRead = new Map<string, number>();
  let unavailableUntil = new Map<string, number>();
  let generation = 0;
  let webCore: () => WebCoreConnection | null = () => null;

  const deliver = (
    chatId: string,
    tasks: readonly CloudAgentTask[] | null,
  ): void => {
    if (tasks === null || tasks.length === 0) return;
    store.publish(chatId, tasks);
    for (const sink of [...(sinks.get(chatId) ?? [])]) sink(tasks);
  };

  const reconcile = async (chatId: string): Promise<void> => {
    const readGeneration = generation;
    const current = (): boolean => readGeneration === generation;
    const live = await read(chatId, { status: 'live' }, webCore());
    if (!current()) return;
    if (live === null) {
      unavailableUntil.set(chatId, now() + unavailableMs);
      return;
    }
    deliver(chatId, live);
    const listed = new Set(live.map((task) => task.taskId));
    const stale = store
      .liveTaskIds(chatId)
      .filter((taskId) => !listed.has(taskId));
    for (
      let start = 0;
      start < stale.length;
      start += CLOUD_TASK_READ_IDS_MAX
    ) {
      const rows = await read(
        chatId,
        {
          status: 'all',
          taskIds: stale.slice(start, start + CLOUD_TASK_READ_IDS_MAX),
        },
        webCore(),
      );
      if (!current()) return;
      deliver(chatId, rows);
    }
  };

  const reconciler: CloudAgentTaskReconciler = {
    request(chatId) {
      if (inFlight.has(chatId)) return;
      if (!store.chatTasks(chatId).some(isLiveBackgroundTask)) return;
      const at = now();
      if ((unavailableUntil.get(chatId) ?? 0) > at) return;
      const previous = lastRead.get(chatId);
      if (previous !== undefined && at - previous < minSpacingMs) return;
      lastRead.set(chatId, at);
      inFlight.add(chatId);
      const flights = inFlight;
      void reconcile(chatId)
        .catch(() => undefined)
        .finally(() => flights.delete(chatId));
    },
    registerSink(chatId, sink) {
      const chatSinks = sinks.get(chatId) ?? new Set<CloudAgentTaskSink>();
      chatSinks.add(sink);
      sinks.set(chatId, chatSinks);
      return () => {
        chatSinks.delete(sink);
        if (chatSinks.size === 0 && sinks.get(chatId) === chatSinks)
          sinks.delete(chatId);
      };
    },
    start(connection) {
      if (connection !== undefined) webCore = connection;
      const page = options.page ?? browserPage();
      const requestAll = (reason: CloudAgentTaskReconcileReason): void => {
        for (const chatId of liveChatIds(store))
          reconciler.request(chatId, reason);
      };
      let timer: ReturnType<typeof setInterval> | undefined;
      const sync = (): void => {
        const wanted = liveChatIds(store).length > 0;
        if (wanted && timer === undefined) {
          timer = setInterval(() => {
            if (page === undefined || page.isVisible()) requestAll('timer');
          }, intervalMs);
        } else if (!wanted && timer !== undefined) {
          clearInterval(timer);
          timer = undefined;
        }
      };
      const unsubscribe = store.subscribe(sync);
      const removeVisible = page?.onVisible(() => requestAll('visible'));
      sync();
      return () => {
        unsubscribe();
        removeVisible?.();
        if (timer !== undefined) clearInterval(timer);
        webCore = () => null;
      };
    },
    reset() {
      generation += 1;
      inFlight = new Set();
      lastRead = new Map();
      unavailableUntil = new Map();
    },
  };
  return reconciler;
}

export const cloudAgentTaskReconciler: CloudAgentTaskReconciler =
  createCloudAgentTaskReconciler();
