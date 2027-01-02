import { create } from 'zustand';
import { isWebCoreScope } from '@/lib/chat-authority';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import type { ChildToolLiveness } from '@canopy/agent-transcript';
import { isCloseBlockingTaskType } from '@canopy/desktop-shared/lib/background-work';
import type {
  ActivityLiveBgTasksChangedEvent,
  ActivityLiveBgTasksChatState,
} from '@canopy/desktop-shared/types';

type ActivityLiveBgTask = ActivityLiveBgTasksChatState['liveTasks'][number];

export type LiveBgTasksChatRead = ActivityLiveBgTasksChatState & {
  readonly truncated?: true;
};

export interface LiveBgTasksRead {
  readonly chats: Record<string, LiveBgTasksChatRead>;
  readonly truncatedChats?: true;
}

export type LiveBgTasksPush = ActivityLiveBgTasksChangedEvent & {
  readonly truncated?: true;
};

export interface LiveBackgroundTaskChatEntry {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly sessionActive: boolean;
  readonly liveTasks: readonly ActivityLiveBgTask[];
}

export interface LiveBackgroundTaskWorktreeTarget {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface LiveBackgroundTaskChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface LiveBackgroundTaskState {
  byChat: Readonly<Record<string, LiveBackgroundTaskChatEntry>>;
  hydratedWorktrees: Readonly<Record<string, true>>;
  applyPush: (
    event: LiveBgTasksPush,
  ) => LiveBackgroundTaskChatEntry | undefined;
  refreshWorktree: (
    projectId: string,
    worktreeId: string,
  ) => Promise<LiveBgTasksRead | null>;
  ensureWorktreesHydrated: (
    targets: readonly LiveBackgroundTaskWorktreeTarget[],
  ) => Promise<void>;
  reset: () => void;
}

export function liveBackgroundTaskKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}/${worktreeId}/${chatId}`;
}

function worktreeKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

function liveTasksEqual(
  left: readonly ActivityLiveBgTask[],
  right: readonly ActivityLiveBgTask[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (task, index) => JSON.stringify(task) === JSON.stringify(right[index]),
    )
  );
}

function reuseEntry(
  previous: LiveBackgroundTaskChatEntry | undefined,
  next: LiveBackgroundTaskChatEntry,
): LiveBackgroundTaskChatEntry {
  return previous !== undefined &&
    previous.sessionActive === next.sessionActive &&
    liveTasksEqual(previous.liveTasks, next.liveTasks)
    ? previous
    : next;
}

function toEntry(
  projectId: string,
  worktreeId: string,
  chatId: string,
  state: ActivityLiveBgTasksChatState,
): LiveBackgroundTaskChatEntry {
  return {
    projectId,
    worktreeId,
    chatId,
    sessionActive: state.sessionActive,
    liveTasks: [...state.liveTasks],
  };
}

function recordsShallowEqual(
  left: Readonly<Record<string, LiveBackgroundTaskChatEntry>>,
  right: Readonly<Record<string, LiveBackgroundTaskChatEntry>>,
): boolean {
  const leftKeys = Object.keys(left);
  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every((key) => left[key] === right[key])
  );
}

const pendingPushBuffers = new Map<string, Set<Map<string, LiveBgTasksPush>>>();

const PAIRED_CHATS_PER_WORKTREE = 200;

const PAIRED_TASKS_PER_WORKTREE = 1_000;

const overflowedBuffers = new WeakSet<Map<string, LiveBgTasksPush>>();

const hydrationsInFlight = new Map<string, Promise<unknown>>();

function hasPullBridge(): boolean {
  const activityApi =
    typeof window === 'undefined' ? undefined : window.api?.activity;
  return typeof activityApi?.listLiveBgTasks === 'function';
}

function tasksBlockClose(
  liveTasks: readonly ActivityLiveBgTask[] | undefined,
): boolean {
  return (
    liveTasks?.some((task) => isCloseBlockingTaskType(task.taskType)) === true
  );
}

function entryBlocksClose(
  entry: LiveBackgroundTaskChatEntry | undefined,
): boolean {
  return (
    entry !== undefined &&
    !isPairedComputerId(entry.projectId) &&
    tasksBlockClose(entry.liveTasks)
  );
}

type SettledListener = (target: LiveBackgroundTaskChatTarget) => void;
const settledListeners = new Set<SettledListener>();

function notifySettled(targets: readonly LiveBackgroundTaskChatTarget[]): void {
  for (const target of targets) {
    settledListeners.forEach((listener: SettledListener): void => {
      try {
        listener(target);
      } catch {}
    });
  }
}

export function subscribeChatProviderWorkSettled(
  listener: SettledListener,
): () => void {
  settledListeners.add(listener);
  return (): void => {
    settledListeners.delete(listener);
  };
}

type PairedLiveTaskSource = (scope: {
  projectId: string;
  worktreeId: string;
}) => Promise<LiveBgTasksRead>;

let pairedLiveTaskSource: PairedLiveTaskSource | null = null;

export function setPairedLiveTaskSource(
  source: PairedLiveTaskSource | null,
): void {
  pairedLiveTaskSource = source;
}

function pairedBufferOverLimit(
  buffer: ReadonlyMap<string, LiveBgTasksPush>,
  event: ActivityLiveBgTasksChangedEvent,
): boolean {
  if (!buffer.has(event.chatId) && buffer.size >= PAIRED_CHATS_PER_WORKTREE)
    return true;
  let tasks = event.liveTasks.length;
  for (const [chatId, held] of buffer)
    if (chatId !== event.chatId) tasks += held.liveTasks.length;
  return tasks > PAIRED_TASKS_PER_WORKTREE;
}

export const useLiveBackgroundTaskStore = create<LiveBackgroundTaskState>(
  (set, get) => ({
    byChat: {},
    hydratedWorktrees: {},
    applyPush: (event): LiveBackgroundTaskChatEntry | undefined => {
      const paired = isPairedComputerId(event.projectId);
      const buffered =
        paired && !event.sessionActive ? { ...event, liveTasks: [] } : event;
      pendingPushBuffers
        .get(worktreeKey(event.projectId, event.worktreeId))
        ?.forEach((buffer): void => {
          if (paired && pairedBufferOverLimit(buffer, buffered)) {
            overflowedBuffers.add(buffer);
            buffer.clear();
          }
          if (!overflowedBuffers.has(buffer))
            buffer.set(event.chatId, buffered);
        });
      const key = liveBackgroundTaskKey(
        event.projectId,
        event.worktreeId,
        event.chatId,
      );
      const byChat = get().byChat;
      const previous = byChat[key];
      const settled =
        tasksBlockClose(previous?.liveTasks) &&
        !(event.sessionActive && tasksBlockClose(event.liveTasks));
      if (!event.sessionActive) {
        if (previous === undefined) return previous;
        const next = { ...byChat };
        delete next[key];
        set({ byChat: next });
      } else {
        const entry = reuseEntry(
          previous,
          toEntry(event.projectId, event.worktreeId, event.chatId, event),
        );
        if (entry !== previous) {
          set({ byChat: { ...byChat, [key]: entry } });
        }
      }
      if (settled) {
        notifySettled([
          {
            projectId: event.projectId,
            worktreeId: event.worktreeId,
            chatId: event.chatId,
          },
        ]);
      }
      return previous;
    },
    refreshWorktree: async (
      projectId,
      worktreeId,
    ): Promise<LiveBgTasksRead | null> => {
      if (isWebCoreScope(projectId)) return null;
      const paired = isPairedComputerId(projectId);
      const activityApi =
        typeof window === 'undefined' ? undefined : window.api?.activity;
      const listLiveBgTasks: PairedLiveTaskSource | null = paired
        ? pairedLiveTaskSource
        : typeof activityApi?.listLiveBgTasks === 'function'
          ? (scope) => activityApi.listLiveBgTasks(scope)
          : null;
      if (listLiveBgTasks === null) return null;

      const bufferKey = worktreeKey(projectId, worktreeId);
      const buffer = new Map<string, LiveBgTasksPush>();
      let buffers = pendingPushBuffers.get(bufferKey);
      if (buffers === undefined) {
        buffers = new Set();
        pendingPushBuffers.set(bufferKey, buffers);
      }
      buffers.add(buffer);

      let snapshot: LiveBgTasksRead;
      try {
        snapshot = await listLiveBgTasks({ projectId, worktreeId });
      } catch {
        return null;
      } finally {
        buffers.delete(buffer);
        if (buffers.size === 0) pendingPushBuffers.delete(bufferKey);
      }

      if (overflowedBuffers.has(buffer)) return null;

      const merged = new Map<string, LiveBgTasksChatRead>();
      for (const event of buffer.values()) {
        merged.set(event.chatId, {
          sessionActive: event.sessionActive,
          liveTasks: event.liveTasks,
          ...(event.truncated ? { truncated: true } : {}),
        });
      }
      for (const [chatId, chatState] of Object.entries(snapshot.chats)) {
        if (!merged.has(chatId)) merged.set(chatId, chatState);
      }

      const previous = get().byChat;
      const next: Record<string, LiveBackgroundTaskChatEntry> = {};
      const prefix = `${bufferKey}/`;
      for (const [key, entry] of Object.entries(previous)) {
        if (!key.startsWith(prefix)) next[key] = entry;
      }
      const chats: Record<string, LiveBgTasksChatRead> = {};
      let truncatedChats = snapshot.truncatedChats === true;
      let kept = 0;
      let keptTasks = 0;
      for (const [chatId, chatState] of Array.from(merged.entries())) {
        if (!chatState.sessionActive) {
          if (paired) chats[chatId] = { sessionActive: false, liveTasks: [] };
          continue;
        }
        if (
          paired &&
          (kept === PAIRED_CHATS_PER_WORKTREE ||
            keptTasks + chatState.liveTasks.length > PAIRED_TASKS_PER_WORKTREE)
        ) {
          truncatedChats = true;
          continue;
        }
        kept += 1;
        keptTasks += chatState.liveTasks.length;
        const key = liveBackgroundTaskKey(projectId, worktreeId, chatId);
        const entry = reuseEntry(
          previous[key],
          toEntry(projectId, worktreeId, chatId, chatState),
        );
        next[key] = entry;
        chats[chatId] = {
          sessionActive: entry.sessionActive,
          liveTasks: [...entry.liveTasks],
          ...(chatState.truncated ? { truncated: true } : {}),
        };
      }
      if (
        paired &&
        (kept === PAIRED_CHATS_PER_WORKTREE ||
          keptTasks === PAIRED_TASKS_PER_WORKTREE)
      )
        truncatedChats = true;
      const settled: LiveBackgroundTaskChatTarget[] = [];
      for (const [key, entry] of Object.entries(previous)) {
        if (
          key.startsWith(prefix) &&
          tasksBlockClose(entry.liveTasks) &&
          !tasksBlockClose(next[key]?.liveTasks)
        ) {
          settled.push({
            projectId: entry.projectId,
            worktreeId: entry.worktreeId,
            chatId: entry.chatId,
          });
        }
      }
      const hydratedWorktrees = get().hydratedWorktrees;
      const alreadyHydrated = paired || hydratedWorktrees[bufferKey] === true;
      const byChatChanged = !recordsShallowEqual(previous, next);
      if (byChatChanged || !alreadyHydrated) {
        set({
          ...(byChatChanged ? { byChat: next } : {}),
          ...(alreadyHydrated
            ? {}
            : {
                hydratedWorktrees: { ...hydratedWorktrees, [bufferKey]: true },
              }),
        });
      }
      notifySettled(settled);
      return { chats, ...(truncatedChats ? { truncatedChats: true } : {}) };
    },
    ensureWorktreesHydrated: async (targets): Promise<void> => {
      const pulls: Promise<unknown>[] = [];
      const seen = new Set<string>();
      for (const { projectId, worktreeId } of targets) {
        const key = worktreeKey(projectId, worktreeId);
        if (seen.has(key)) continue;
        seen.add(key);
        if (isWorktreeLiveTasksHydrated(projectId, worktreeId, get())) continue;
        let pull = hydrationsInFlight.get(key);
        if (pull === undefined) {
          const started = get()
            .refreshWorktree(projectId, worktreeId)
            .finally((): void => {
              if (hydrationsInFlight.get(key) === started) {
                hydrationsInFlight.delete(key);
              }
            });
          hydrationsInFlight.set(key, started);
          pull = started;
        }
        pulls.push(pull);
      }
      await Promise.all(pulls);
    },
    reset: (): void => {
      set({ byChat: {}, hydratedWorktrees: {} });
    },
  }),
);

export function isWorktreeLiveTasksHydrated(
  projectId: string,
  worktreeId: string,
  state: Pick<
    LiveBackgroundTaskState,
    'hydratedWorktrees'
  > = useLiveBackgroundTaskStore.getState(),
): boolean {
  return (
    state.hydratedWorktrees[worktreeKey(projectId, worktreeId)] === true ||
    !hasPullBridge()
  );
}

export function selectChatProviderBlocksClose(
  state: Pick<LiveBackgroundTaskState, 'byChat'>,
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return entryBlocksClose(
    state.byChat[liveBackgroundTaskKey(projectId, worktreeId, chatId)],
  );
}

export function selectChatTabProviderBlocksClose(
  state: Pick<LiveBackgroundTaskState, 'byChat'>,
  chatId: string,
): boolean {
  return Object.values(state.byChat).some(
    (entry) => entry.chatId === chatId && entryBlocksClose(entry),
  );
}

export function selectChildToolLiveness(
  state: Pick<LiveBackgroundTaskState, 'byChat' | 'hydratedWorktrees'>,
  projectId: string,
  worktreeId: string,
  chatId: string,
): ChildToolLiveness {
  if (!isWorktreeLiveTasksHydrated(projectId, worktreeId, state)) {
    return { kind: 'unknown' };
  }
  const entry =
    state.byChat[liveBackgroundTaskKey(projectId, worktreeId, chatId)];
  if (entry === undefined) return { kind: 'no-live-session' };
  return {
    kind: 'known',
    liveParentToolUseIds: entry.liveTasks.flatMap((task) =>
      task.toolUseId === undefined ? [] : [task.toolUseId],
    ),
    hasUncorrelatedLiveTask: entry.liveTasks.some(
      (task) => task.toolUseId === undefined,
    ),
  };
}

export function selectWorktreeProviderBlocksClose(
  state: Pick<LiveBackgroundTaskState, 'byChat'>,
  projectId: string,
  worktreeId: string,
): boolean {
  return Object.values(state.byChat).some(
    (entry) =>
      entry.projectId === projectId &&
      entry.worktreeId === worktreeId &&
      entryBlocksClose(entry),
  );
}

export function selectLiveTaskCountsByWorktree(
  state: Pick<LiveBackgroundTaskState, 'byChat'>,
  projectId: string,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of Object.values(state.byChat)) {
    if (entry.projectId !== projectId || entry.liveTasks.length === 0) continue;
    counts[entry.worktreeId] =
      (counts[entry.worktreeId] ?? 0) + entry.liveTasks.length;
  }
  return counts;
}

export function selectWorkspaceProviderBlocksClose(
  state: Pick<LiveBackgroundTaskState, 'byChat'>,
  projectId: string,
): boolean {
  return Object.values(state.byChat).some(
    (entry) => entry.projectId === projectId && entryBlocksClose(entry),
  );
}

export function chatProviderBlocksClose(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return selectChatProviderBlocksClose(
    useLiveBackgroundTaskStore.getState(),
    projectId,
    worktreeId,
    chatId,
  );
}

export type LiveBackgroundTaskPushHandler = (
  previous: LiveBackgroundTaskChatEntry | undefined,
  next: ActivityLiveBgTasksChangedEvent,
) => void;

let pushHandler: LiveBackgroundTaskPushHandler | null = null;

export function setLiveBackgroundTaskPushHandler(
  handler: LiveBackgroundTaskPushHandler | null,
): void {
  pushHandler = handler;
}

function pairedChatOverLimit(event: ActivityLiveBgTasksChangedEvent): boolean {
  if (!event.sessionActive || !isPairedComputerId(event.projectId))
    return false;
  const { byChat } = useLiveBackgroundTaskStore.getState();
  const prefix = `${worktreeKey(event.projectId, event.worktreeId)}/`;
  const own = `${prefix}${event.chatId}`;
  let chats = 0;
  let tasks = event.liveTasks.length;
  for (const [key, entry] of Object.entries(byChat)) {
    if (!key.startsWith(prefix) || key === own) continue;
    chats += 1;
    tasks += entry.liveTasks.length;
  }
  return (
    (byChat[own] === undefined && chats >= PAIRED_CHATS_PER_WORKTREE) ||
    tasks > PAIRED_TASKS_PER_WORKTREE
  );
}

export function deliverLiveBackgroundTaskPush(event: LiveBgTasksPush): void {
  if (pairedChatOverLimit(event)) return;
  const previous = useLiveBackgroundTaskStore.getState().applyPush(event);
  try {
    pushHandler?.(previous, event);
  } catch {}
}

let disposeInitialization: (() => void) | null = null;

export function initializeLiveBackgroundTaskStore(): () => void {
  if (disposeInitialization !== null) {
    return disposeInitialization;
  }
  const api = typeof window === 'undefined' ? undefined : window.api?.activity;
  if (typeof api?.onLiveBgTasksChanged !== 'function') {
    return (): void => {};
  }

  let disposed = false;
  const unsubscribe = api.onLiveBgTasksChanged((event): void => {
    if (disposed) return;
    deliverLiveBackgroundTaskPush(event);
  });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    if (disposeInitialization === dispose) {
      disposeInitialization = null;
    }
  };
  disposeInitialization = dispose;
  return dispose;
}

registerPairedTeardown('live background tasks', (drops) => {
  for (const [key, buffers] of pendingPushBuffers)
    if (drops(key)) buffers.forEach((buffer) => overflowedBuffers.add(buffer));
  const { byChat } = useLiveBackgroundTaskStore.getState();
  const kept = Object.fromEntries(
    Object.entries(byChat).filter(([, entry]) => !drops(entry.projectId)),
  );
  if (Object.keys(kept).length !== Object.keys(byChat).length)
    useLiveBackgroundTaskStore.setState({ byChat: kept });
});
