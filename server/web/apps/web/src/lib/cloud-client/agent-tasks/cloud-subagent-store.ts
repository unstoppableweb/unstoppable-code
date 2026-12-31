import { isAgentTaskTerminalStatus } from '@canopy/protocol/cloud-session';
import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';
import {
  agentTaskRowParts,
  agentTaskTranscriptPart,
  agentTaskTranscriptTaskIds,
} from '@/lib/cloud/agent-task-tree-rows';
import type {
  CloudAgentTask,
  CloudAgentTaskError,
  CloudCoreMessage,
  CloudCoreToolActivity,
} from '@/lib/cloud/core-wire';
import type { RemoteControlSubagentTaskRows } from '@/lib/remote-control/subagent-tree-projection';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  readCloudChatSubagentTasks,
  readCloudSubagentRoots,
  readCloudTaskTranscriptPage,
  type CloudTaskTranscriptPage,
  type CloudSubagentRootRow,
} from './cloud-subagent-reads';
import { preferredMessage } from './transcript-message-precedence';

export type CloudReadStatus = 'loading' | 'ready' | 'unavailable' | 'error';

export interface CloudSubagentRootsEntry {
  readonly status: CloudReadStatus;
  readonly roots: readonly CloudSubagentRootRow[];
}

export interface CloudChatTaskRowsEntry {
  readonly status: CloudReadStatus;
  readonly tasks: readonly CloudAgentTask[];
  readonly taskRows?: RemoteControlSubagentTaskRows;
}

interface TaskPages {
  readonly messages: ReadonlyMap<string, CloudCoreMessage>;
  readonly toolActivity: ReadonlyMap<string, CloudCoreToolActivity>;
  readonly taskErrors: ReadonlyMap<string, CloudAgentTaskError>;
  readonly messageRowIds: ReadonlySet<string>;
  readonly eventSeqs: ReadonlySet<string>;
  readonly before: string | null;
  readonly generation: number;
}

export interface CloudTaskTranscriptEntry {
  readonly status: CloudReadStatus;
  readonly loadingOlder: boolean;
  readonly pages: ReadonlyMap<string, TaskPages>;
  readonly part?: RemoteControlChatPart;
  readonly hasOlder: boolean;
  readonly refreshFailed?: true;
}

type Listener = () => void;
const listeners = new Set<Listener>();
const roots = new Map<string, CloudSubagentRootsEntry>();
const taskRows = new Map<string, CloudChatTaskRowsEntry>();
const transcripts = new Map<string, CloudTaskTranscriptEntry>();
const latestRows = new Map<string, ReadonlyMap<string, CloudAgentTask>>();
const inflight = new Map<string, Promise<void>>();
const queued = new Map<string, Promise<void>>();
let epoch = 0;
const ENTRY_LIMIT = 64;

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeCloudSubagentStore(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function bounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > ENTRY_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function once(key: string, run: () => Promise<void>): Promise<void> {
  const pending = inflight.get(key);
  if (pending) return pending;
  const started: Promise<void> = run().finally(() => {
    if (inflight.get(key) === started) inflight.delete(key);
  });
  inflight.set(key, started);
  return started;
}

function fresh(key: string, run: () => Promise<void>): Promise<void> {
  const pending = inflight.get(key);
  if (!pending) return once(key, run);
  const waiting = queued.get(key);
  if (waiting) return waiting;
  const queuedEpoch = epoch;
  const next = pending
    .catch(() => undefined)
    .then(() => {
      queued.delete(key);
      return epoch === queuedEpoch ? once(key, run) : undefined;
    });
  queued.set(key, next);
  return next;
}

function newerVersion(left: string, right: string): boolean {
  try {
    return BigInt(left) > BigInt(right);
  } catch {
    return left > right;
  }
}

function rememberRows(
  chatExternalId: string,
  tasks: readonly CloudAgentTask[],
): boolean {
  const previous = latestRows.get(chatExternalId);
  const next = new Map(previous);
  let changed = false;
  for (const task of tasks) {
    const seen = next.get(task.taskId);
    if (
      seen !== undefined &&
      !newerVersion(task.stateVersion, seen.stateVersion)
    )
      continue;
    if (seen === task) continue;
    next.set(task.taskId, task);
    changed = true;
  }
  if (changed || previous === undefined)
    bounded(latestRows, chatExternalId, next);
  return changed;
}

function currentRows(chatExternalId: string): readonly CloudAgentTask[] {
  return [...(latestRows.get(chatExternalId)?.values() ?? [])];
}

function reprojectChat(chatExternalId: string): void {
  const prefix = `${chatExternalId}\u0000`;
  const rows = currentRows(chatExternalId);
  let touched = false;
  for (const [key, entry] of transcripts) {
    if (!key.startsWith(prefix) || entry.pages.size === 0) continue;
    const taskId = key.slice(prefix.length);
    const part = projected(taskId, rows, entry.pages);
    if (part === undefined || part === entry.part) continue;
    transcripts.set(key, { ...entry, part });
    touched = true;
  }
  if (touched) emit();
}

export function cloudSubagentStoreEpoch(): number {
  return epoch;
}

export function cloudSubagentRoots(
  worktreeExternalId: string,
): CloudSubagentRootsEntry | undefined {
  return roots.get(worktreeExternalId);
}

export function cloudChatTaskRows(
  chatExternalId: string,
): CloudChatTaskRowsEntry | undefined {
  return taskRows.get(chatExternalId);
}

function transcriptKey(chatExternalId: string, taskId: string): string {
  return `${chatExternalId}\u0000${taskId}`;
}

export function cloudTaskTranscript(
  chatExternalId: string,
  taskId: string,
): CloudTaskTranscriptEntry | undefined {
  return transcripts.get(transcriptKey(chatExternalId, taskId));
}

function failedStatus(error: unknown): CloudReadStatus | undefined {
  if (error instanceof DOMException && error.name === 'AbortError')
    return undefined;
  return 'error';
}

export function refreshCloudSubagentRoots(
  worktreeExternalId: string,
  webCore: WebCoreConnection | null = null,
): Promise<void> {
  return once(`roots\u0000${worktreeExternalId}`, async () => {
    const startedEpoch = epoch;
    if (roots.get(worktreeExternalId) === undefined) {
      bounded(roots, worktreeExternalId, { status: 'loading', roots: [] });
      emit();
    }
    try {
      const read = await readCloudSubagentRoots(
        worktreeExternalId,
        undefined,
        webCore,
      );
      if (epoch !== startedEpoch) return;
      bounded(
        roots,
        worktreeExternalId,
        read.kind === 'ok'
          ? { status: 'ready', roots: read.value }
          : { status: 'unavailable', roots: [] },
      );
    } catch (error) {
      const status = failedStatus(error);
      if (status === undefined || epoch !== startedEpoch) return;
      const current = roots.get(worktreeExternalId);
      bounded(roots, worktreeExternalId, {
        status: current?.status === 'ready' ? 'ready' : status,
        roots: current?.roots ?? [],
      });
    }
    emit();
  });
}

export function refreshCloudChatTaskRows(
  chatExternalId: string,
  webCore: WebCoreConnection | null = null,
): Promise<void> {
  return once(`tasks\u0000${chatExternalId}`, async () => {
    const startedEpoch = epoch;
    if (taskRows.get(chatExternalId) === undefined) {
      bounded(taskRows, chatExternalId, { status: 'loading', tasks: [] });
      emit();
    }
    try {
      const read = await readCloudChatSubagentTasks(
        chatExternalId,
        undefined,
        webCore,
      );
      if (epoch !== startedEpoch) return;
      const rowsChanged =
        read.kind === 'ok' && rememberRows(chatExternalId, read.value.tasks);
      const newest = latestRows.get(chatExternalId);
      const rows =
        read.kind === 'ok'
          ? read.value.tasks.map((task) => newest?.get(task.taskId) ?? task)
          : [];
      bounded(
        taskRows,
        chatExternalId,
        read.kind === 'ok'
          ? {
              status: 'ready',
              tasks: rows,
              taskRows: {
                parts: agentTaskRowParts(rows),
                complete: read.value.complete,
              },
            }
          : { status: 'unavailable', tasks: [] },
      );
      if (rowsChanged) reprojectChat(chatExternalId);
    } catch (error) {
      const status = failedStatus(error);
      if (status === undefined || epoch !== startedEpoch) return;
      const current = taskRows.get(chatExternalId);
      bounded(
        taskRows,
        chatExternalId,
        current?.status === 'ready' ? current : { status, tasks: [] },
      );
    }
    emit();
  });
}

export function hasLiveAgentTask(tasks: readonly CloudAgentTask[]): boolean {
  return tasks.some(
    (task) =>
      task.status === 'unknown' || !isAgentTaskTerminalStatus(task.status),
  );
}

function overlaps(previous: TaskPages, page: CloudTaskTranscriptPage): boolean {
  if (page.before === null) return true;
  const joins = (ids: readonly string[], seen: ReadonlySet<string>) =>
    ids.length === 0 || ids.some((id) => seen.has(id));
  return (
    joins(page.messageRowIds, previous.messageRowIds) &&
    joins(page.eventSeqs, previous.eventSeqs)
  );
}

function mergedPages(
  previous: TaskPages | undefined,
  page: CloudTaskTranscriptPage,
  older: boolean,
): TaskPages {
  if (!older && previous !== undefined && !overlaps(previous, page))
    return {
      ...mergedPages(undefined, page, false),
      generation: previous.generation + 1,
    };
  const messages = new Map(previous?.messages);
  for (const message of page.messages)
    messages.set(
      message.id,
      preferredMessage(messages.get(message.id), message),
    );
  const toolActivity = new Map(previous?.toolActivity);
  for (const entry of page.toolActivity)
    toolActivity.set(entry.seq, entry.activity);
  const taskErrors = new Map(previous?.taskErrors);
  for (const entry of page.taskErrors) taskErrors.set(entry.seq, entry.error);
  return {
    messages,
    toolActivity,
    taskErrors,
    messageRowIds: new Set([
      ...(previous?.messageRowIds ?? []),
      ...page.messageRowIds,
    ]),
    eventSeqs: new Set([...(previous?.eventSeqs ?? []), ...page.eventSeqs]),
    before:
      older || previous === undefined || page.before === null
        ? page.before
        : previous.before,
    generation: previous?.generation ?? 0,
  };
}

function bySeq(left: string, right: string): number {
  const a = BigInt(left);
  const b = BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function projected(
  taskId: string,
  tasks: readonly CloudAgentTask[],
  pages: ReadonlyMap<string, TaskPages>,
): RemoteControlChatPart | undefined {
  const messages: CloudCoreMessage[] = [];
  const toolActivity: CloudCoreToolActivity[] = [];
  const taskErrors: CloudAgentTaskError[] = [];
  for (const read of pages.values()) {
    messages.push(...read.messages.values());
    taskErrors.push(
      ...[...read.taskErrors.entries()]
        .sort(([left], [right]) => bySeq(left, right))
        .map(([, error]) => error),
    );
    toolActivity.push(
      ...[...read.toolActivity.entries()]
        .sort(([left], [right]) => bySeq(left, right))
        .map(([, activity]) => activity),
    );
  }
  return agentTaskTranscriptPart({
    taskId,
    tasks,
    messages,
    toolActivity,
    taskErrors,
  });
}

export function readCloudTaskTranscript(
  chatExternalId: string,
  taskId: string,
  tasks: readonly CloudAgentTask[],
  options: {
    readonly older?: boolean;
    readonly fresh?: boolean;
    readonly webCore?: WebCoreConnection | null;
  } = {},
): Promise<void> {
  const key = transcriptKey(chatExternalId, taskId);
  const older = options.older === true;
  if (rememberRows(chatExternalId, tasks)) reprojectChat(chatExternalId);
  const dedupe = options.fresh === true && !older ? fresh : once;
  return dedupe(`transcript\u0000${key}\u0000${older}`, async () => {
    const startedEpoch = epoch;
    const started = transcripts.get(key);
    const before = started?.pages.get(taskId)?.before ?? null;
    const generation = started?.pages.get(taskId)?.generation ?? 0;
    if (older && before === null) return;
    bounded(transcripts, key, {
      status: started?.status ?? 'loading',
      loadingOlder: older || started?.loadingOlder === true,
      pages: started?.pages ?? new Map(),
      hasOlder: started?.hasOlder ?? false,
      ...(started?.part === undefined ? {} : { part: started.part }),
      ...(started?.refreshFailed === true ? { refreshFailed: true } : {}),
    });
    emit();
    const ids = older
      ? [taskId]
      : agentTaskTranscriptTaskIds(currentRows(chatExternalId), taskId);
    try {
      const reads = await Promise.all(
        ids.map(async (id) => ({
          id,
          read: await readCloudTaskTranscriptPage(
            chatExternalId,
            id,
            older ? before : null,
            undefined,
            options.webCore,
          ),
        })),
      );
      if (epoch !== startedEpoch) return;
      if (reads.some(({ read }) => read.kind === 'unavailable')) {
        bounded(transcripts, key, {
          status: 'unavailable',
          loadingOlder: false,
          pages: new Map(),
          hasOlder: false,
        });
        emit();
        return;
      }
      const current = transcripts.get(key);
      const pages = new Map(current?.pages);
      const opened = pages.get(taskId);
      const stale =
        older &&
        (current?.status !== 'ready' ||
          opened === undefined ||
          opened.generation !== generation);
      if (stale) {
        if (current !== undefined)
          bounded(transcripts, key, { ...current, loadingOlder: false });
        emit();
        return;
      }
      for (const { id, read } of reads)
        if (read.kind === 'ok')
          pages.set(id, mergedPages(pages.get(id), read.value, older));
      const part = projected(taskId, currentRows(chatExternalId), pages);
      const refreshFailed = older && current?.refreshFailed === true;
      bounded(transcripts, key, {
        status: 'ready',
        loadingOlder: !older && current?.loadingOlder === true,
        pages,
        hasOlder: (pages.get(taskId)?.before ?? null) !== null,
        ...(part === undefined ? {} : { part }),
        ...(refreshFailed ? { refreshFailed: true } : {}),
      });
    } catch (error) {
      if (epoch !== startedEpoch) return;
      const current = transcripts.get(key);
      const status = failedStatus(error) ?? current?.status ?? 'loading';
      bounded(transcripts, key, {
        status: current?.status === 'ready' ? 'ready' : status,
        loadingOlder: !older && current?.loadingOlder === true,
        pages: current?.pages ?? new Map(),
        hasOlder: current?.hasOlder ?? false,
        ...(current?.part === undefined ? {} : { part: current.part }),
        ...(!older || current?.refreshFailed === true
          ? { refreshFailed: true }
          : {}),
      });
    }
    emit();
  });
}

export function resetCloudSubagentStore(): void {
  epoch += 1;
  roots.clear();
  taskRows.clear();
  transcripts.clear();
  latestRows.clear();
  inflight.clear();
  queued.clear();
  emit();
}
