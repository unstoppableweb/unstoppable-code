/**
 * One in-memory store of the cloud Subagents reads (CAN-5206), shared by the
 * Subagents panel and the subagent chat panels of a worktree: roots per
 * sidebar row, task rows per root chat, transcript pages per task. Reads are
 * deduplicated per key; entries are immutable, so React reads them through
 * `useSyncExternalStore`.
 */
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
  /** Cards from the rows, for the tree; undefined until rows are read. */
  readonly taskRows?: RemoteControlSubagentTaskRows;
}

interface TaskPages {
  readonly messages: ReadonlyMap<string, CloudCoreMessage>;
  readonly toolActivity: ReadonlyMap<string, CloudCoreToolActivity>;
  /** Task errors by event seq. */
  readonly taskErrors: ReadonlyMap<string, CloudAgentTaskError>;
  /** Identities of every message row and event read, per stream. */
  readonly messageRowIds: ReadonlySet<string>;
  readonly eventSeqs: ReadonlySet<string>;
  /** Next older page, or null at the task's start. */
  readonly before: string | null;
  /**
   * Bumped when a newest page that leaves a gap replaces the cache; an older
   * page read against an earlier generation is dropped when it lands.
   */
  readonly generation: number;
}

export interface CloudTaskTranscriptEntry {
  readonly status: CloudReadStatus;
  readonly loadingOlder: boolean;
  /** Pages per task: the opened task and its nested subagents. */
  readonly pages: ReadonlyMap<string, TaskPages>;
  /** The opened task's card, with every row read so far. */
  readonly part?: RemoteControlChatPart;
  readonly hasOlder: boolean;
  /** The last newest-page read failed; the cached pages may be behind. */
  readonly refreshFailed?: true;
}

type Listener = () => void;
const listeners = new Set<Listener>();
const roots = new Map<string, CloudSubagentRootsEntry>();
const taskRows = new Map<string, CloudChatTaskRowsEntry>();
const transcripts = new Map<string, CloudTaskTranscriptEntry>();
/**
 * The newest row seen for each task of a chat, by Core's per-task
 * stateVersion, from task-row reads and from every transcript read's caller.
 * Cards are always projected from these rows, never from the rows a read
 * started with, so a read that lands late cannot bring back an older state.
 */
const latestRows = new Map<string, ReadonlyMap<string, CloudAgentTask>>();
const inflight = new Map<string, Promise<void>>();
/** One read queued behind an in-flight read of the same key. */
const queued = new Map<string, Promise<void>>();
/**
 * Bumped by a reset (an account or auth generation change); a read started
 * before it drops its result instead of writing into the new account's store.
 */
let epoch = 0;
/** Bounds the chats and tasks the store remembers. */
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
  // A read from before a reset must not clear the key of a newer read.
  const started: Promise<void> = run().finally(() => {
    if (inflight.get(key) === started) inflight.delete(key);
  });
  inflight.set(key, started);
  return started;
}

/**
 * Like `once`, but a read already in flight may hold data from before the
 * caller's reason to read (a task that just settled), so one more read is
 * queued to start when it completes. Callers share the queued read.
 */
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

/** Remember rows newer than those seen; true when any task row changed. */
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

/** Project every loaded transcript card of a chat again from current rows. */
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

/** Changes on every reset, so hooks start their reads again. */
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

/** Read the row's roots again; an earlier answer stays shown meanwhile. */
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
      // Each row as the newest version seen, should a transcript caller have
      // passed a newer one while this read was in flight.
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

/** Whether any of the tasks is still doing work. */
export function hasLiveAgentTask(tasks: readonly CloudAgentTask[]): boolean {
  return tasks.some(
    (task) =>
      task.status === 'unknown' || !isAgentTaskTerminalStatus(task.status),
  );
}

/**
 * Whether a newest page joins the cached pages: it reaches the task's start,
 * or each of its two Core streams (message rows, events) that has rows
 * shares one with the same stream of the cache. Core pages the streams with
 * one cursor pair, so a stream that does not join leaves a gap behind the
 * page even when the other one joins.
 */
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
  // A newest page that does not join the cache leaves a gap between them;
  // start again from that page so its cursor reaches the gap.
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
    // A newest-page refresh that joins keeps the cursor of the oldest page
    // already read, unless the refreshed page itself reaches the start.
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

/**
 * Read a task's newest transcript page and the newest page of each nested
 * subagent; `older` reads the opened task's next older page instead. A
 * newest read and an older read of one task can overlap, so each merges its
 * pages into the entry current when it lands.
 */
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
      // An older page read before a gap reset belongs to the replaced cache:
      // its rows and cursor would skip the gap, so it is dropped.
      // So is one whose entry was dropped, reset or turned unavailable
      // meanwhile: there is no cache left for it to extend.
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

/**
 * Forget every read; a read in flight drops its result. Runs when the cloud
 * workspaces owner changes account or auth generation, or unmounts
 * (`useCloudSubagentStoreAccountScope`).
 */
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
