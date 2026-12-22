import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '../../storage';

/*
 * The durable resume queue store (CAN-9909, CAN-4708), moved from Electron
 * main's services/resume-queue-storage.ts. Core-daemon composes it over its
 * data root and is the single writer of `<data>/resume-queue.json`
 * (`resume_queue`) on macOS, Linux and Windows. Every write checks its
 * storage row as the daemon first, so a host whose compiled rows do not name
 * the daemon refuses with nothing written. Corrupt or unsupported state is
 * never discarded.
 */

export const RESUME_QUEUE_FILE = 'resume-queue.json';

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

export interface StoredResumeQueueEntry {
  id: string;
  target: StoredResumeQueueTarget;
  interruptionId: string;
  accountProxyConnectionId?: string;
  accountProxyDetectedAt?: number;
  title: string;
  workspaceName: string;
  providers?: StoredResumeQueueProvider[];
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

export class ResumeQueueCorruptError extends Error {
  constructor(cause?: unknown) {
    super('Resume queue state is unsupported or corrupt.');
    this.name = 'ResumeQueueCorruptError';
    if (cause !== undefined) Object.assign(this, { cause });
  }
}

export interface ResumeQueueStoreOptions {
  readonly dataRoot: string;
  /** Decides a row scoped by platform, and Windows rename retries. */
  readonly platform: StorageHostPlatform;
  /** Tests only: the compiled storage rows otherwise. */
  readonly rows?: readonly StorageOwnershipRow[];
}

export interface ResumeQueueStore {
  load(): Promise<StoredResumeQueueSnapshot | null>;
  save(snapshot: StoredResumeQueueSnapshot): Promise<void>;
}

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

function parseEntry(value: unknown): StoredResumeQueueEntry {
  if (!isRecord(value)) throw new Error('Invalid resume queue entry.');
  let providers: StoredResumeQueueProvider[] | undefined;
  if (value.providers !== undefined) {
    if (!Array.isArray(value.providers) || value.providers.length > 4)
      throw new Error('Invalid resume queue providers.');
    providers = value.providers.map(parseProvider);
  }
  if (value.error !== undefined && typeof value.error !== 'string')
    throw new Error('Invalid resume queue entry error.');
  return {
    id: parseId(value.id),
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
  if (!Array.isArray(value.entries) || value.entries.length > 2000)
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
  const queueLane = lane();

  return {
    load(): Promise<StoredResumeQueueSnapshot | null> {
      return queueLane(async () => {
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
      });
    },

    save(snapshot: StoredResumeQueueSnapshot): Promise<void> {
      return queueLane(async () => {
        const data = JSON.stringify(parseSnapshot(snapshot));
        assertStorageWriteAllowed(
          'resume_queue',
          'daemon',
          rows,
          options.platform,
        );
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
      });
    },
  };
}
