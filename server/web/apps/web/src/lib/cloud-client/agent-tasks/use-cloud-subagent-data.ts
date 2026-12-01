'use client';

/**
 * React access to the cloud Subagents store (CAN-5206). Reads start only
 * while a panel is visible; a row's roots and a root's task rows are read
 * again every 15 s while it stays visible, so a task that starts after the
 * last read appears without reopening the panel.
 */
import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import { agentTaskTranscriptTaskIds } from '@/lib/cloud/agent-task-tree-rows';
import type { CloudAgentTask } from '@/lib/cloud/core-wire';
import {
  cloudChatTaskRows,
  cloudSubagentRoots,
  cloudSubagentStoreEpoch,
  cloudTaskTranscript,
  hasLiveAgentTask,
  readCloudTaskTranscript,
  refreshCloudChatTaskRows,
  resetCloudSubagentStore,
  refreshCloudSubagentRoots,
  subscribeCloudSubagentStore,
  type CloudChatTaskRowsEntry,
  type CloudSubagentRootsEntry,
  type CloudTaskTranscriptEntry,
} from './cloud-subagent-store';

export const CLOUD_SUBAGENT_REFRESH_MS = 15_000;
/** First retry of a failed transcript read; it doubles up to the max. */
export const CLOUD_TRANSCRIPT_RETRY_MS = 2_000;
const CLOUD_TRANSCRIPT_RETRY_MAX_MS = 60_000;

function useStoreValue<T>(read: () => T): T {
  return useSyncExternalStore(subscribeCloudSubagentStore, read, read);
}

/** Reads now and every 15 s; a store reset starts the reads again. */
function useInterval(enabled: boolean, run: () => void, repeat: boolean): void {
  const epoch = useStoreValue(cloudSubagentStoreEpoch);
  useEffect(() => {
    if (!enabled) return undefined;
    run();
    if (!repeat) return undefined;
    const timer = setInterval(run, CLOUD_SUBAGENT_REFRESH_MS);
    return () => clearInterval(timer);
  }, [enabled, epoch, repeat, run]);
}

/**
 * Scope the store to one account and auth generation: when either changes,
 * or the owner unmounts, every read is forgotten and reads still in flight
 * for the old account drop their results.
 */
export function useCloudSubagentStoreAccountScope(
  accountKey: string | undefined,
  authGeneration: string | undefined,
): void {
  useEffect(() => resetCloudSubagentStore, [accountKey, authGeneration]);
}

function ignore(promise: Promise<void>): void {
  promise.catch(() => undefined);
}

/** A sidebar row's roots; read while `enabled`, then every 15 s. */
export function useCloudSubagentRoots(input: {
  readonly worktreeExternalId: string | undefined;
  readonly enabled: boolean;
}): CloudSubagentRootsEntry | undefined {
  const id = input.worktreeExternalId;
  const entry = useStoreValue(() =>
    id === undefined ? undefined : cloudSubagentRoots(id),
  );
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const run = useCallback(() => {
    if (id !== undefined) ignore(refreshCloudSubagentRoots(id, webCore));
  }, [id, webCore]);
  useInterval(input.enabled && id !== undefined, run, true);
  return entry;
}

/** A root chat's task rows; read while `enabled`, then every 15 s. */
export function useCloudChatTaskRows(input: {
  readonly chatExternalId: string | undefined;
  readonly enabled: boolean;
}): CloudChatTaskRowsEntry | undefined {
  const id = input.chatExternalId;
  const entry = useStoreValue(() =>
    id === undefined ? undefined : cloudChatTaskRows(id),
  );
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const run = useCallback(() => {
    if (id !== undefined) ignore(refreshCloudChatTaskRows(id, webCore));
  }, [id, webCore]);
  useInterval(input.enabled && id !== undefined, run, true);
  return entry;
}

export interface CloudTaskTranscript {
  readonly entry: CloudTaskTranscriptEntry | undefined;
  readonly loadOlder: () => void;
}

/** The task and the nested tasks its chat reads and shows. */
function shownTasks(
  tasks: readonly CloudAgentTask[],
  taskId: string | undefined,
): readonly CloudAgentTask[] {
  if (taskId === undefined) return [];
  const ids = new Set(agentTaskTranscriptTaskIds(tasks, taskId));
  return tasks.filter((task) => ids.has(task.taskId));
}

/** The shown tasks' Core state versions; changes when any of them moves. */
function versionKey(shown: readonly CloudAgentTask[]): string {
  return shown
    .map((task) => `${task.taskId}@${task.stateVersion}`)
    .sort()
    .join('\u0000');
}

/**
 * A task's transcript pages; the newest page is read again every 15 s while
 * the task or a nested task it shows is live, and once more when the last
 * of them settles. A failed newest read, or an entry the store dropped, is
 * read again with a doubling delay, so a finished task recovers after a
 * network drop.
 */
export function useCloudTaskTranscript(input: {
  readonly chatExternalId: string | undefined;
  readonly taskId: string | undefined;
  readonly tasks: readonly CloudAgentTask[];
  readonly enabled: boolean;
}): CloudTaskTranscript {
  const { chatExternalId, taskId, tasks } = input;
  const entry = useStoreValue(() =>
    chatExternalId === undefined || taskId === undefined
      ? undefined
      : cloudTaskTranscript(chatExternalId, taskId),
  );
  // Task rows are stored anew on every refresh; reading them through a ref
  // keeps `run` stable, so only the live interval reads the newest page again.
  // Each read is fresh: one already in flight when the last task settles may
  // predate the settlement, so another read follows it.
  const tasksRef = useRef(tasks);
  useEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const run = useCallback(() => {
    if (chatExternalId !== undefined && taskId !== undefined)
      ignore(
        readCloudTaskTranscript(chatExternalId, taskId, tasksRef.current, {
          fresh: true,
          webCore,
        }),
      );
  }, [chatExternalId, taskId, webCore]);
  const shown = shownTasks(tasks, taskId);
  const live = hasLiveAgentTask(shown);
  const versions = versionKey(shown);
  const enabled =
    input.enabled && chatExternalId !== undefined && taskId !== undefined;
  useInterval(enabled, run, live);
  // A settled task can resume and settle again between two task-row reads:
  // its state version moves although it never shows as live, so its newest
  // page is read again. While live the interval reads it, and the live to
  // settled change already reads once more.
  const target = `${chatExternalId ?? ''}\u0000${taskId ?? ''}`;
  const seen = useRef({ target, versions, live });
  useEffect(() => {
    const previous = seen.current;
    seen.current = { target, versions, live };
    if (
      enabled &&
      !live &&
      !previous.live &&
      previous.target === target &&
      previous.versions !== '' &&
      previous.versions !== versions
    )
      run();
  }, [enabled, live, run, target, versions]);
  const retries = useRef(0);
  const behind =
    entry === undefined ||
    entry.status === 'error' ||
    entry.refreshFailed === true;
  useEffect(() => {
    if (!behind) {
      retries.current = 0;
      return undefined;
    }
    if (!enabled) return undefined;
    const delay = Math.min(
      CLOUD_TRANSCRIPT_RETRY_MS * 2 ** retries.current,
      CLOUD_TRANSCRIPT_RETRY_MAX_MS,
    );
    const timer = setTimeout(() => {
      retries.current += 1;
      run();
    }, delay);
    return () => clearTimeout(timer);
  }, [behind, enabled, entry, run]);
  const loadOlder = useCallback(() => {
    if (chatExternalId !== undefined && taskId !== undefined)
      ignore(
        readCloudTaskTranscript(chatExternalId, taskId, tasksRef.current, {
          older: true,
          webCore,
        }),
      );
  }, [chatExternalId, taskId, webCore]);
  return { entry, loadOlder };
}
