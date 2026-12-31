import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import { isAgentTaskTerminalStatus } from '@canopy/protocol/cloud-session';
import {
  cloudBackgroundTask,
  cloudBackgroundTasks,
  isLiveBackgroundTask,
  type CloudBackgroundTaskOptions,
} from '@/lib/cloud/cloud-background-tasks';
import type {
  CloudAgentTask,
  CloudCoreToolActivity,
} from '@/lib/cloud/core-wire';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  readCloudAgentTaskControls,
  type CloudAgentTaskControls,
} from './cloud-agent-task-stop-requests';

const SETTLED_TASKS_PER_CHAT = 100;
const UNLISTED_VERSIONS_PER_CHAT = 1_000;

const EMPTY_TASKS: readonly BackgroundTask[] = [];
const EMPTY_COUNTS: ReadonlyMap<string, number> = new Map();
const EMPTY_ROWS: ReadonlyMap<string, CloudAgentTask> = new Map();
const NO_CONTROLS: CloudAgentTaskControls = { stop: false, stopAll: false };
const CONTROLS_RETRY_MS = 30_000;

interface ChatEntry {
  readonly rows: ReadonlyMap<string, CloudAgentTask>;
  readonly tasks: readonly BackgroundTask[];
  readonly versions: ReadonlyMap<string, bigint>;
}

export interface CloudAgentTaskStore {
  readonly publish: (
    chatId: string,
    tasks: Iterable<CloudAgentTask>,
  ) => boolean;
  readonly publishRows: (
    chatId: string,
    rows: ReadonlyMap<string, CloudAgentTask>,
  ) => void;
  readonly chatTasks: (chatId: string) => readonly BackgroundTask[];
  readonly row: (taskId: string) => CloudAgentTask | undefined;
  readonly chatOf: (taskId: string) => string | undefined;
  readonly controls: (chatId: string) => CloudAgentTaskControls;
  readonly setControls: (
    chatId: string,
    controls: CloudAgentTaskControls,
  ) => void;
  readonly liveCounts: () => ReadonlyMap<string, number>;
  readonly liveTaskIds: (chatId: string) => readonly string[];
  readonly subscribe: (listener: () => void) => () => void;
  readonly connectWebCore: (
    webCore: () => WebCoreConnection | null,
  ) => () => void;
  readonly reset: () => void;
}

function retained(
  rows: Map<string, CloudAgentTask>,
  tasks: readonly BackgroundTask[],
): readonly BackgroundTask[] {
  let settled = 0;
  const kept: BackgroundTask[] = [];
  for (const task of tasks) {
    if (!isLiveBackgroundTask(task) && ++settled > SETTLED_TASKS_PER_CHAT) {
      rows.delete(task.id);
      continue;
    }
    kept.push(task);
  }
  return kept;
}

function bounded(
  versions: Map<string, bigint>,
  rows: ReadonlyMap<string, CloudAgentTask>,
): Map<string, bigint> {
  let excess = versions.size - rows.size - UNLISTED_VERSIONS_PER_CHAT;
  for (const taskId of versions.keys()) {
    if (excess <= 0) break;
    if (rows.has(taskId)) continue;
    versions.delete(taskId);
    excess -= 1;
  }
  return versions;
}

function sameCounts(
  left: ReadonlyMap<string, number>,
  right: ReadonlyMap<string, number>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [chatId, count] of left)
    if (right.get(chatId) !== count) return false;
  return true;
}

export function cloudTaskStoppable(
  task: CloudAgentTask,
  controls: CloudAgentTaskControls,
): boolean {
  return (
    controls.stop &&
    task.stoppable === true &&
    !(task.harness === 'CODEX' && task.kind === 'subagent')
  );
}

function stoppableLive(task: CloudAgentTask): boolean {
  return (
    task.stoppable === true &&
    task.status !== 'unknown' &&
    !isAgentTaskTerminalStatus(task.status)
  );
}

export interface CloudAgentTaskStoreOptions {
  readonly loadControls?: (
    chatId: string,
    webCore: WebCoreConnection | null,
  ) => Promise<CloudAgentTaskControls>;
  readonly now?: () => number;
}

export function createCloudAgentTaskStore(
  options: CloudAgentTaskStoreOptions = {},
): CloudAgentTaskStore {
  const { loadControls, now = Date.now } = options;
  let chats = new Map<string, ChatEntry>();
  let controlsByChat = new Map<string, CloudAgentTaskControls>();
  let controlReads = new Map<string, 'pending' | number>();
  let generation = 0;
  let webCore: () => WebCoreConnection | null = () => null;
  let counts: ReadonlyMap<string, number> = EMPTY_COUNTS;
  let published = new WeakMap<ReadonlyMap<string, CloudAgentTask>, string>();
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };

  const recount = (): void => {
    const next = new Map<string, number>();
    for (const [chatId, entry] of chats) {
      const live = entry.tasks.filter(isLiveBackgroundTask).length;
      if (live > 0) next.set(chatId, live);
    }
    if (!sameCounts(next, counts)) counts = next;
  };

  const optionsFor = (chatId: string): CloudBackgroundTaskOptions => {
    const controls = controlsByChat.get(chatId) ?? NO_CONTROLS;
    return { canStop: (task) => cloudTaskStoppable(task, controls) };
  };

  const ensureControls = (chatId: string): void => {
    if (loadControls === undefined || controlsByChat.has(chatId)) return;
    const read = controlReads.get(chatId);
    if (read === 'pending') return;
    if (read !== undefined && now() - read < CONTROLS_RETRY_MS) return;
    controlReads.set(chatId, 'pending');
    const readGeneration = generation;
    loadControls(chatId, webCore()).then(
      (controls) => {
        if (readGeneration !== generation) return;
        controlReads.delete(chatId);
        store.setControls(chatId, controls);
      },
      () => {
        if (readGeneration !== generation) return;
        controlReads.set(chatId, now());
      },
    );
  };

  const store: CloudAgentTaskStore = {
    publish(chatId, tasks) {
      const entry = chats.get(chatId);
      let versions: Map<string, bigint> | undefined;
      let rows: Map<string, CloudAgentTask> | undefined;
      for (const task of tasks) {
        if (stoppableLive(task)) ensureControls(chatId);
        const version = BigInt(task.stateVersion);
        const floor = (versions ?? entry?.versions)?.get(task.taskId);
        if (floor !== undefined && version <= floor) continue;
        versions ??= new Map(entry?.versions);
        versions.delete(task.taskId);
        versions.set(task.taskId, version);
        const background = cloudBackgroundTask(task) !== null;
        if (!background && !(rows ?? entry?.rows)?.has(task.taskId)) continue;
        rows ??= new Map(entry?.rows);
        if (background) rows.set(task.taskId, task);
        else rows.delete(task.taskId);
      }
      if (versions === undefined) return false;
      const next = new Map(chats);
      if (rows === undefined) {
        const unchanged = entry?.rows ?? EMPTY_ROWS;
        next.set(chatId, {
          rows: unchanged,
          tasks: entry?.tasks ?? EMPTY_TASKS,
          versions: bounded(versions, unchanged),
        });
        chats = next;
        return false;
      }
      next.set(chatId, {
        rows,
        tasks: retained(
          rows,
          cloudBackgroundTasks(rows.values(), optionsFor(chatId)),
        ),
        versions: bounded(versions, rows),
      });
      chats = next;
      recount();
      notify();
      return true;
    },
    publishRows(chatId, rows) {
      if (published.get(rows) === chatId) return;
      published.set(rows, chatId);
      store.publish(chatId, rows.values());
    },
    chatTasks: (chatId) => chats.get(chatId)?.tasks ?? EMPTY_TASKS,
    row(taskId) {
      for (const entry of chats.values()) {
        const row = entry.rows.get(taskId);
        if (row !== undefined) return row;
      }
      return undefined;
    },
    chatOf(taskId) {
      for (const [chatId, entry] of chats)
        if (entry.rows.has(taskId)) return chatId;
      return undefined;
    },
    controls: (chatId) => controlsByChat.get(chatId) ?? NO_CONTROLS,
    setControls(chatId, controls) {
      const previous = controlsByChat.get(chatId);
      if (
        previous?.stop === controls.stop &&
        previous.stopAll === controls.stopAll
      )
        return;
      controlsByChat = new Map(controlsByChat).set(chatId, controls);
      const entry = chats.get(chatId);
      if (entry !== undefined) {
        chats = new Map(chats).set(chatId, {
          ...entry,
          tasks: cloudBackgroundTasks(entry.rows.values(), optionsFor(chatId)),
        });
      }
      notify();
    },
    liveCounts: () => counts,
    liveTaskIds: (chatId) =>
      (chats.get(chatId)?.tasks ?? EMPTY_TASKS)
        .filter(isLiveBackgroundTask)
        .map((task) => task.id),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    connectWebCore(connection) {
      webCore = connection;
      return () => {
        webCore = () => null;
      };
    },
    reset() {
      published = new WeakMap();
      generation += 1;
      controlReads = new Map();
      if (chats.size === 0 && controlsByChat.size === 0) return;
      chats = new Map();
      controlsByChat = new Map();
      counts = EMPTY_COUNTS;
      notify();
    },
  };
  return store;
}

export function toolActivityAgentTasks(
  activity: readonly CloudCoreToolActivity[],
): CloudAgentTask[] {
  return activity.flatMap((entry) =>
    entry.kind !== 'call'
      ? []
      : [
          ...(entry.call.agentTask === undefined ? [] : [entry.call.agentTask]),
          ...(entry.call.agentTasks ?? []),
        ],
  );
}

export const cloudAgentTaskStore: CloudAgentTaskStore =
  createCloudAgentTaskStore({ loadControls: readCloudAgentTaskControls });
