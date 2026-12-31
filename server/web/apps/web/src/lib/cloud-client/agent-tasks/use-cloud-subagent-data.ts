'use client';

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
export const CLOUD_TRANSCRIPT_RETRY_MS = 2_000;
const CLOUD_TRANSCRIPT_RETRY_MAX_MS = 60_000;

function useStoreValue<T>(read: () => T): T {
  return useSyncExternalStore(subscribeCloudSubagentStore, read, read);
}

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

export function useCloudSubagentStoreAccountScope(
  accountKey: string | undefined,
  authGeneration: string | undefined,
): void {
  useEffect(() => resetCloudSubagentStore, [accountKey, authGeneration]);
}

function ignore(promise: Promise<void>): void {
  promise.catch(() => undefined);
}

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

function shownTasks(
  tasks: readonly CloudAgentTask[],
  taskId: string | undefined,
): readonly CloudAgentTask[] {
  if (taskId === undefined) return [];
  const ids = new Set(agentTaskTranscriptTaskIds(tasks, taskId));
  return tasks.filter((task) => ids.has(task.taskId));
}

function versionKey(shown: readonly CloudAgentTask[]): string {
  return shown
    .map((task) => `${task.taskId}@${task.stateVersion}`)
    .sort()
    .join('\u0000');
}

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
