import { isNativeError } from 'node:util/types';
import type { CanopyRetryDirective } from '@canopy/protocol/canopy-core';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { W5Resource } from './commit-log';
import type { W5CaptureFile } from './commit-log/capture-contract';
import type { W5StorageTarget } from './storage-target';

export interface W5FileReplacement {
  operation: string;
  advance: readonly W5Resource[];
  previousRaw: string | null;
  backup?: { path: string; contents: string; previousRaw: string | null };
}

export type W5FileRemoval = Pick<
  W5FileReplacement,
  'operation' | 'advance' | 'previousRaw'
>;

export type W5FileRead =
  | { state: 'absent' }
  | { state: 'present'; raw: string }
  | { state: 'unreadable'; error?: Error };

export type W5RecordUnservedReason = 'unsupported-id' | 'limit-exceeded';

const UNSERVED_SUBJECTS: Readonly<Record<W5CaptureFile['kind'], string>> = {
  index: 'the project list',
  'index-backup': 'the project list',
  manifest: "this project's settings",
  worktrees: "this project's worktree list",
};

const UNSERVED_REASONS: Readonly<Record<W5RecordUnservedReason, string>> = {
  'unsupported-id': "The project's ID isn't supported.",
  'limit-exceeded': "It's too large to read.",
};

export class W5RecordUnservedError extends Error {
  declare readonly cause?: unknown;
  constructor(
    readonly reason: W5RecordUnservedReason,
    kind: W5CaptureFile['kind'],
    cause?: unknown,
  ) {
    super(
      `Couldn't read ${UNSERVED_SUBJECTS[kind]}. ${UNSERVED_REASONS[reason]}`,
    );
    this.name = 'W5RecordUnservedError';
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', {
        value: cause,
        writable: true,
        configurable: true,
      });
  }
}

export class W5RecordOverloadedError extends Error {
  declare readonly cause?: unknown;
  constructor(
    readonly kind: 'resource_exhausted' | 'unavailable',
    readonly retry: CanopyRetryDirective,
    cause?: unknown,
  ) {
    super('Project records are busy. Try again shortly.');
    this.name = 'W5RecordOverloadedError';
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', {
        value: cause,
        configurable: true,
      });
  }
}

export type W5AuthorityUnreachableCertainty = 'refused' | 'outcome-unknown';

export type W5AuthorityUnreachableReason =
  | 'connect'
  | 'lost'
  | 'held'
  | 'w5_host_unavailable';

const UNREACHABLE_MESSAGES: Readonly<
  Record<W5AuthorityUnreachableCertainty, string>
> = {
  refused:
    "Couldn't save this change because the background service isn't running. Reconnect from the notice, then try again.",
  'outcome-unknown':
    'This change may not have saved. The background service stopped before it confirmed. Reconnect, check the project, then try again.',
};

export const W5_UNREACHABLE_READ_MESSAGE =
  "Couldn't load this because the background service isn't running. Reconnect from the notice, then try again.";

const HOSTLESS_SAVE_MESSAGE =
  "Couldn't save this change because the background service can't save projects. Restart the app, then try again.";
export const W5_HOSTLESS_READ_MESSAGE =
  "Couldn't load this because the background service can't load projects. Restart the app, then try again.";

export function w5UnreachableReadMessage(
  error: W5AuthorityUnreachableError,
): string {
  return error.reason === 'w5_host_unavailable' && error.certainty === 'refused'
    ? W5_HOSTLESS_READ_MESSAGE
    : W5_UNREACHABLE_READ_MESSAGE;
}

export class W5AuthorityUnreachableError extends Error {
  declare readonly cause?: unknown;
  constructor(
    readonly certainty: W5AuthorityUnreachableCertainty,
    readonly reason: W5AuthorityUnreachableReason,
    cause?: unknown,
  ) {
    super(
      certainty === 'refused' && reason === 'w5_host_unavailable'
        ? HOSTLESS_SAVE_MESSAGE
        : UNREACHABLE_MESSAGES[certainty],
    );
    this.name = 'W5AuthorityUnreachableError';
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', {
        value: cause,
        writable: true,
        configurable: true,
      });
  }
}

export type W5UnreadableUse = 'write' | 'read';

export function w5UnreadableMessage(
  fallback: string,
  cause: unknown,
  use: W5UnreadableUse = 'write',
): string {
  if (use === 'read' && cause instanceof W5AuthorityUnreachableError)
    return w5UnreachableReadMessage(cause);
  return w5NamedUnreadable(cause)?.message ?? fallback;
}

export type W5NamedUnreadableError =
  | W5RecordUnservedError
  | W5RecordOverloadedError
  | W5AuthorityUnreachableError;

export function w5NamedUnreadable(
  error: unknown,
): W5NamedUnreadableError | undefined {
  return error instanceof W5RecordUnservedError ||
    error instanceof W5RecordOverloadedError ||
    error instanceof W5AuthorityUnreachableError
    ? error
    : undefined;
}

export function w5ReadUnreachable(
  read: W5FileRead,
): W5AuthorityUnreachableError | undefined {
  return read.state === 'unreadable' &&
    read.error instanceof W5AuthorityUnreachableError
    ? read.error
    : undefined;
}

export type PersistedFileAuthority = 'ok' | 'absent' | 'unreadable';

export interface W5FileStore {
  read(filePath: string, signal?: AbortSignal): Promise<W5FileRead>;
  remove(
    filePath: string,
    storage: W5StorageTarget,
    removal: W5FileRemoval,
  ): Promise<void>;
  replace(
    filePath: string,
    contents: string,
    storage: W5StorageTarget,
    replacement: W5FileReplacement,
  ): Promise<void>;
}

export type W5AtomicFileWriter = (
  filePath: string,
  contents: string,
  options: { encoding: 'utf8'; storage: W5StorageTarget },
) => Promise<void>;

function errorCode(error: unknown): unknown {
  try {
    return typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  } catch {
    return undefined;
  }
}

export async function readNodeW5File(
  filePath: string,
  signal?: AbortSignal,
): Promise<W5FileRead> {
  signal?.throwIfAborted();
  try {
    return {
      state: 'present',
      raw: await readFile(filePath, {
        encoding: 'utf8',
        ...(signal ? { signal } : {}),
      }),
    };
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof Error && error.name === 'AbortError')
    ) {
      throw error;
    }
    if (errorCode(error) === 'ENOENT') return { state: 'absent' };
    const failure = isNativeError(error)
      ? error
      : new Error('The W5 file could not be read.');
    if (failure !== error)
      Object.defineProperty(failure, 'cause', {
        value: error,
        configurable: true,
        writable: true,
      });
    return { state: 'unreadable', error: failure };
  }
}

export function createNodeW5FileStore(
  writeFileAtomically: W5AtomicFileWriter,
): W5FileStore {
  return {
    read: (filePath: string, signal?: AbortSignal): Promise<W5FileRead> =>
      readNodeW5File(filePath, signal),
    async remove(filePath): Promise<void> {
      await rm(filePath, { force: true });
    },
    async replace(
      filePath: string,
      contents: string,
      storage: W5StorageTarget,
      replacement: W5FileReplacement,
    ): Promise<void> {
      await mkdir(dirname(filePath), { recursive: true });
      if (replacement.backup) {
        await writeFileAtomically(
          replacement.backup.path,
          replacement.backup.contents,
          {
            encoding: 'utf8',
            storage,
          },
        );
      }
      await writeFileAtomically(filePath, contents, {
        encoding: 'utf8',
        storage,
      });
    },
  };
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function withUnknownFields(
  next: object,
  previous: Record<string, unknown> | undefined,
  knownKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...next };
  if (previous === undefined) return merged;
  for (const [key, value] of Object.entries(previous)) {
    if (
      !knownKeys.has(key) &&
      !Object.prototype.hasOwnProperty.call(merged, key)
    ) {
      merged[key] = value;
    }
  }
  return merged;
}

export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task);
    tail = run.then(
      (): void => undefined,
      (): void => undefined,
    );
    return run;
  };
}

export class WorkspaceConfigUnreadableError extends Error {
  declare readonly cause?: unknown;
  constructor(cause?: unknown, use?: W5UnreadableUse) {
    super(
      w5UnreadableMessage(
        "This project's settings could not be read, so they were not changed. Try again.",
        cause,
        use,
      ),
    );
    this.name = 'WorkspaceConfigUnreadableError';
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', {
        value: cause,
        writable: true,
        configurable: true,
      });
  }
}
