/**
 * Reconciliation of cloud background tasks against Core (CAN-5279), the
 * cloud counterpart of desktop's stale-Running fix (#6223). Stream updates
 * can be missed: a stream that was down when a task settled, a legacy stream
 * closed after its turn, a tab asleep in the background. While the browser
 * shows a chat's background task as live it re-reads Core's live list for
 * that chat on reconnect, when the page becomes visible or focused, and on a
 * slow timer, then reads the rows of tasks Core no longer lists as live, so
 * nothing reads Running after its task settled.
 *
 * The reads use the chat's task list route (`GET /api/cloud/chats/:chatId/
 * agent-tasks`, CAN-5206), or `core.chat.agentTask.list` on the web core
 * connection `useCloudWorkspaces` starts it with (CAN-6107). Rows go to the task store (drawer, Activity,
 * spinners) and to every sink a transport registered for the chat (its fold:
 * agent cards and Subagents). A chat whose server cannot list tasks is left
 * alone for a while.
 */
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

/**
 * A chat's tasks matching `query` from CAN-5206's task list route, or null
 * when the chat cannot list them (agent tasks off, a Core without the list,
 * or a chat the server no longer finds). Other failures throw and are retried
 * on the next cycle.
 */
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
  /** Re-reads the chat's tasks soon, if it shows live background work. */
  readonly request: (
    chatId: string,
    reason: CloudAgentTaskReconcileReason,
  ) => void;
  /** Receives every reconciled row of the chat; returns its removal. */
  readonly registerSink: (
    chatId: string,
    sink: CloudAgentTaskSink,
  ) => () => void;
  /**
   * Starts the timer and page listeners; returns their removal. Reads go
   * over the web core while `webCore` answers a connection (CAN-6107).
   */
  readonly start: (webCore?: () => WebCoreConnection | null) => () => void;
  /** Forgets in-flight reads and unavailable chats (account change). */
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
  /** A chat is read at most once in this window, whatever asks. */
  readonly minSpacingMs?: number;
  /** How long a chat whose server cannot list tasks is left alone. */
  readonly unavailableMs?: number;
  readonly now?: () => number;
  readonly page?: ReconcilerPage;
}

/** The page signals reconciliation listens to; absent outside a browser. */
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

/** The page's one reconciler, over the page's task store. */
export const cloudAgentTaskReconciler: CloudAgentTaskReconciler =
  createCloudAgentTaskReconciler();
