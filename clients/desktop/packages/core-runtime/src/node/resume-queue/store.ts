import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '../../storage';
import {
  worktreeIdForSavedReference,
  worktreeSavedReferences,
} from '../w5/worktree-storage-keys';

/*
 * The durable resume queue store (CAN-9909, CAN-4708, CAN-9908), moved from
 * Electron main's services/resume-queue-storage.ts. Core-daemon composes it
 * over its data root and is the single writer of `<data>/resume-queue.json`
 * (`resume_queue`) on macOS, Linux and Windows. Every write checks its
 * storage row as the daemon first, so a host whose compiled rows do not name
 * the daemon refuses with nothing written. Corrupt or unsupported state is
 * never discarded.
 */

export const RESUME_QUEUE_FILE = 'resume-queue.json';
const MAX_RESUME_QUEUE_ENTRIES = 2000;

export type StoredResumeQueueProvider =
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'cursor';

export type StoredResumeQueueEntryStatus =
  | 'waiting'
  | 'resuming'
  | 'resumed'
  | 'skipped'
  | 'failed'
  | 'stopped';

export type StoredResumeQueueTarget =
  | {
      kind: 'chat';
      projectId: string;
      worktreeId: string;
      chatId: string;
    }
  | {
      kind: 'pipeline';
      executionId: string;
      statusReasonIds: string[];
    };

export interface StoredResumeQueueItem {
  target: StoredResumeQueueTarget;
  interruptionId: string;
  accountProxyConnectionId?: string;
  accountProxyDetectedAt?: number;
  title: string;
  workspaceName: string;
  providers?: StoredResumeQueueProvider[];
}

export interface StoredResumeQueueEntry extends StoredResumeQueueItem {
  id: string;
  createdAt: number;
  status: StoredResumeQueueEntryStatus;
  error?: string;
}

export interface StoredResumeQueueSuppressedAutomaticResume {
  targetKey: string;
  interruptionId: string;
}

export interface StoredResumeQueueSnapshot {
  version: 1;
  revision: number;
  paused: boolean;
  error?: string;
  suppressedAutomaticResumes?: StoredResumeQueueSuppressedAutomaticResume[];
  entries: StoredResumeQueueEntry[];
}

export interface ResumeQueueEnqueueRequest {
  readonly items: readonly StoredResumeQueueItem[];
  readonly automatic?: boolean;
  readonly admissionBlocked?: boolean;
  readonly dispatchingId?: string;
}

export interface ResumeQueueEnqueueResult {
  readonly snapshot: StoredResumeQueueSnapshot;
  readonly changed: boolean;
}

export class ResumeQueueCorruptError extends Error {
  constructor(cause?: unknown) {
    super('Resume queue state is unsupported or corrupt.');
    this.name = 'ResumeQueueCorruptError';
    if (cause !== undefined) Object.assign(this, { cause });
  }
}

export class ResumeQueueFullError extends Error {
  constructor() {
    super('The resume queue is full. Finish or stop the current queue first.');
    this.name = 'ResumeQueueFullError';
  }
}

export interface ResumeQueueStoreOptions {
  readonly dataRoot: string;
  /** Decides a row scoped by platform, and Windows rename retries. */
  readonly platform: StorageHostPlatform;
  /** Tests only: the compiled storage rows otherwise. */
  readonly rows?: readonly StorageOwnershipRow[];
  /** Tests only: wall clock for newly enqueued entries. */
  readonly now?: () => number;
}

export interface ResumeQueueStore {
  load(): Promise<StoredResumeQueueSnapshot | null>;
  save(snapshot: StoredResumeQueueSnapshot): Promise<void>;
  get(): Promise<StoredResumeQueueSnapshot>;
  enqueue(
    request: ResumeQueueEnqueueRequest,
  ): Promise<ResumeQueueEnqueueResult>;
}

const NON_WORKTREE_CHAT_PROJECT_IDS = new Set<string>([
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
]);

const VALID_PROVIDERS = new Set<string>([
  'claude',
  'codex',
  'ollama',
  'cursor',
]);
const VALID_STATUSES = new Set<string>([
  'waiting',
  'resuming',
  'resumed',
  'skipped',
  'failed',
  'stopped',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function emptyResumeQueueSnapshot(): StoredResumeQueueSnapshot {
  return {
    version: 1,
    revision: 0,
    paused: false,
    entries: [],
  };
}

function hasWorktreeChatIdentity(
  target: Extract<StoredResumeQueueTarget, { kind: 'chat' }>,
): boolean {
  return (
    !NON_WORKTREE_CHAT_PROJECT_IDS.has(target.projectId) &&
    target.worktreeId !== COWORK_HOME_WORKTREE_ID
  );
}

function currentTarget(
  target: StoredResumeQueueTarget,
): StoredResumeQueueTarget {
  if (target.kind !== 'chat' || !hasWorktreeChatIdentity(target)) return target;
  return {
    ...target,
    worktreeId: worktreeIdForSavedReference(
      target.projectId,
      target.worktreeId,
    ),
  };
}

function rawResumeTargetKey(target: StoredResumeQueueTarget): string {
  return target.kind === 'chat'
    ? `chat:${target.projectId}/${target.worktreeId}/${target.chatId}`
    : `pipeline:${target.executionId}`;
}

function resumeTargetKeyReferences(target: StoredResumeQueueTarget): string[] {
  const current = currentTarget(target);
  if (current.kind !== 'chat' || !hasWorktreeChatIdentity(current))
    return [rawResumeTargetKey(current)];
  return worktreeSavedReferences(current.projectId, current.worktreeId).map(
    (worktreeId) => rawResumeTargetKey({ ...current, worktreeId }),
  );
}

function sameResumeTarget(
  left: StoredResumeQueueTarget,
  right: StoredResumeQueueTarget,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'pipeline' && right.kind === 'pipeline')
    return left.executionId === right.executionId;
  if (left.kind !== 'chat' || right.kind !== 'chat') return false;
  const currentLeft = currentTarget(left);
  const currentRight = currentTarget(right);
  return (
    left.projectId === right.projectId &&
    left.chatId === right.chatId &&
    currentLeft.kind === 'chat' &&
    currentRight.kind === 'chat' &&
    currentLeft.worktreeId === currentRight.worktreeId
  );
}

function isPendingEntry(entry: StoredResumeQueueEntry): boolean {
  return entry.status === 'waiting' || entry.status === 'resuming';
}

function parseId(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512)
    throw new Error('Invalid resume queue identifier.');
  return value;
}

function parseBoundedString(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max)
    throw new Error('Invalid resume queue string.');
  return value;
}

function parseFiniteNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new Error('Invalid resume queue number.');
  return value;
}

function parseTarget(value: unknown): StoredResumeQueueTarget {
  if (!isRecord(value)) throw new Error('Invalid resume queue target.');
  if (value.kind === 'chat') {
    return {
      kind: 'chat',
      projectId: parseId(value.projectId),
      worktreeId: parseId(value.worktreeId),
      chatId: parseId(value.chatId),
    };
  }
  if (value.kind === 'pipeline') {
    if (
      !Array.isArray(value.statusReasonIds) ||
      value.statusReasonIds.length < 1 ||
      value.statusReasonIds.length > 1000
    ) {
      throw new Error('Invalid pipeline resume target.');
    }
    return {
      kind: 'pipeline',
      executionId: parseId(value.executionId),
      statusReasonIds: value.statusReasonIds.map(parseId),
    };
  }
  throw new Error('Unsupported resume queue target kind.');
}

function parseProvider(value: unknown): StoredResumeQueueProvider {
  if (typeof value !== 'string' || !VALID_PROVIDERS.has(value))
    throw new Error('Invalid resume queue provider.');
  switch (value) {
    case 'claude':
    case 'codex':
    case 'ollama':
    case 'cursor':
      return value;
    default:
      throw new Error('Invalid resume queue provider.');
  }
}

function parseStatus(value: unknown): StoredResumeQueueEntryStatus {
  if (typeof value !== 'string' || !VALID_STATUSES.has(value))
    throw new Error('Invalid resume queue status.');
  switch (value) {
    case 'waiting':
    case 'resuming':
    case 'resumed':
    case 'skipped':
    case 'failed':
    case 'stopped':
      return value;
    default:
      throw new Error('Invalid resume queue status.');
  }
}

function parseItem(value: unknown): StoredResumeQueueItem {
  if (!isRecord(value)) throw new Error('Invalid resume queue item.');
  let providers: StoredResumeQueueProvider[] | undefined;
  if (value.providers !== undefined) {
    if (!Array.isArray(value.providers) || value.providers.length > 4)
      throw new Error('Invalid resume queue providers.');
    providers = value.providers.map(parseProvider);
  }
  return {
    target: parseTarget(value.target),
    interruptionId: parseBoundedString(value.interruptionId, 10_000),
    ...(value.accountProxyConnectionId !== undefined && {
      accountProxyConnectionId: parseId(value.accountProxyConnectionId),
    }),
    ...(value.accountProxyDetectedAt !== undefined && {
      accountProxyDetectedAt: parseFiniteNumber(value.accountProxyDetectedAt),
    }),
    title: parseBoundedString(value.title, 1000),
    workspaceName: parseBoundedString(value.workspaceName, 1000),
    ...(providers !== undefined && { providers }),
  };
}

function parseEntry(value: unknown): StoredResumeQueueEntry {
  if (!isRecord(value)) throw new Error('Invalid resume queue entry.');
  const item = parseItem(value);
  if (value.error !== undefined && typeof value.error !== 'string')
    throw new Error('Invalid resume queue entry error.');
  return {
    ...item,
    id: parseId(value.id),
    createdAt: parseFiniteNumber(value.createdAt),
    status: parseStatus(value.status),
    ...(value.error !== undefined && { error: value.error }),
  };
}

function parseSuppressed(
  value: unknown,
): StoredResumeQueueSuppressedAutomaticResume {
  if (!isRecord(value)) throw new Error('Invalid suppressed automatic resume.');
  return {
    targetKey: parseBoundedString(value.targetKey, 1600),
    interruptionId: parseBoundedString(value.interruptionId, 10_000),
  };
}

function parseSnapshot(value: unknown): StoredResumeQueueSnapshot {
  if (!isRecord(value)) throw new Error('Invalid resume queue snapshot.');
  if (value.version !== 1) throw new Error('Unsupported resume queue version.');
  if (
    typeof value.revision !== 'number' ||
    !Number.isInteger(value.revision) ||
    value.revision < 0
  ) {
    throw new Error('Invalid resume queue revision.');
  }
  if (typeof value.paused !== 'boolean')
    throw new Error('Invalid resume queue paused flag.');
  if (value.error !== undefined && typeof value.error !== 'string')
    throw new Error('Invalid resume queue error.');
  let suppressedAutomaticResumes:
    | StoredResumeQueueSuppressedAutomaticResume[]
    | undefined;
  if (value.suppressedAutomaticResumes !== undefined) {
    if (!Array.isArray(value.suppressedAutomaticResumes))
      throw new Error('Invalid suppressed automatic resumes.');
    suppressedAutomaticResumes =
      value.suppressedAutomaticResumes.map(parseSuppressed);
  }
  if (
    !Array.isArray(value.entries) ||
    value.entries.length > MAX_RESUME_QUEUE_ENTRIES
  )
    throw new Error('Invalid resume queue entries.');
  return {
    version: 1,
    revision: value.revision,
    paused: value.paused,
    ...(value.error !== undefined && { error: value.error }),
    ...(suppressedAutomaticResumes !== undefined && {
      suppressedAutomaticResumes,
    }),
    entries: value.entries.map(parseEntry),
  };
}

/** One serialized lane: a failed step never stops the next one. */
function lane(): <T>(operation: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(operation: () => Promise<T>): Promise<T> => {
    const pending = tail.then(operation, operation);
    tail = pending.catch(() => undefined);
    return pending;
  };
}

/**
 * One daemon writer, atomic 0600 publication, file sync and (off Windows)
 * directory sync. Never discards corrupt or unsupported state.
 */
export function createResumeQueueStore(
  options: ResumeQueueStoreOptions,
): ResumeQueueStore {
  const file = join(options.dataRoot, RESUME_QUEUE_FILE);
  const rows = options.rows ?? STORAGE_OWNERSHIP;
  const now = options.now ?? Date.now;
  const queueLane = lane();

  async function readStored(): Promise<StoredResumeQueueSnapshot | null> {
    let data: string;
    try {
      data = await readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    try {
      return parseSnapshot(JSON.parse(data));
    } catch (error) {
      throw new ResumeQueueCorruptError(error);
    }
  }

  async function writeStored(
    snapshot: StoredResumeQueueSnapshot,
  ): Promise<void> {
    const data = JSON.stringify(parseSnapshot(snapshot));
    assertStorageWriteAllowed('resume_queue', 'daemon', rows, options.platform);
    await mkdir(dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(data, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      for (let attempt = 0; ; attempt += 1) {
        try {
          await rename(temporary, file);
          break;
        } catch (error) {
          const code = isRecord(error) ? error.code : undefined;
          if (
            options.platform !== 'win32' ||
            attempt >= 5 ||
            (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')
          )
            throw error;
          await new Promise((resolve) =>
            setTimeout(resolve, 20 * 2 ** attempt),
          );
        }
      }
      // Windows does not support opening directories through this API.
      // The synced file and atomic rename still protect against crashes.
      if (options.platform !== 'win32') {
        const directory = await open(dirname(file), 'r');
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  return {
    load(): Promise<StoredResumeQueueSnapshot | null> {
      return queueLane(readStored);
    },

    save(snapshot: StoredResumeQueueSnapshot): Promise<void> {
      return queueLane(() => writeStored(snapshot));
    },

    get(): Promise<StoredResumeQueueSnapshot> {
      return queueLane(
        async () => (await readStored()) ?? emptyResumeQueueSnapshot(),
      );
    },

    enqueue(
      request: ResumeQueueEnqueueRequest,
    ): Promise<ResumeQueueEnqueueResult> {
      return queueLane(async () => {
        const current = (await readStored()) ?? emptyResumeQueueSnapshot();
        const next: StoredResumeQueueSnapshot = structuredClone(current);
        if (request.automatic && (request.admissionBlocked || next.paused)) {
          return { snapshot: next, changed: false };
        }
        const suppressed = request.automatic
          ? new Set([
              ...(next.suppressedAutomaticResumes ?? []).map(
                (entry) => `${entry.targetKey}:${entry.interruptionId}`,
              ),
              ...next.entries
                .filter((entry) => !isPendingEntry(entry))
                .flatMap((entry) => {
                  const keys = resumeTargetKeyReferences(entry.target);
                  return [
                    entry.interruptionId,
                    ...(entry.target.kind === 'pipeline'
                      ? entry.target.statusReasonIds
                      : []),
                  ].flatMap((id) => keys.map((key) => `${key}:${id}`));
                }),
            ])
          : undefined;
        const additions: StoredResumeQueueEntry[] = [];
        for (const rawItem of request.items) {
          const item = parseItem(rawItem);
          const normalizedItem: StoredResumeQueueItem = {
            ...item,
            target: currentTarget(item.target),
          };
          const referenceKeys = resumeTargetKeyReferences(
            normalizedItem.target,
          );
          const isSuppressed = (id: string): boolean =>
            referenceKeys.some((key) => suppressed?.has(`${key}:${id}`));
          if (
            suppressed &&
            [
              normalizedItem.interruptionId,
              ...(normalizedItem.target.kind === 'pipeline'
                ? normalizedItem.target.statusReasonIds
                : []),
            ].some(isSuppressed)
          ) {
            continue;
          }
          const matchingPending = [...next.entries, ...additions].filter(
            (entry) =>
              sameResumeTarget(entry.target, normalizedItem.target) &&
              isPendingEntry(entry),
          );
          if (
            matchingPending.some(
              (entry) => entry.interruptionId === normalizedItem.interruptionId,
            )
          ) {
            continue;
          }
          const queued = matchingPending.find(
            (entry) => entry.id !== request.dispatchingId,
          );
          if (queued) {
            next.entries = next.entries.filter(
              (entry) => entry.id !== queued.id,
            );
            const additionIndex = additions.findIndex(
              (entry) => entry.id === queued.id,
            );
            if (additionIndex >= 0) additions.splice(additionIndex, 1);
          }
          if (
            next.entries.some(
              (entry) =>
                sameResumeTarget(entry.target, normalizedItem.target) &&
                entry.interruptionId === normalizedItem.interruptionId &&
                entry.status === 'resumed',
            )
          ) {
            continue;
          }
          additions.push({
            ...normalizedItem,
            id: randomUUID(),
            status: 'waiting',
            createdAt: now(),
          });
        }
        if (!additions.length) return { snapshot: next, changed: false };
        if (next.entries.length + additions.length > MAX_RESUME_QUEUE_ENTRIES) {
          throw new ResumeQueueFullError();
        }
        next.entries.push(...additions);
        next.revision = current.revision + 1;
        await writeStored(next);
        return { snapshot: next, changed: true };
      });
    },
  };
}
