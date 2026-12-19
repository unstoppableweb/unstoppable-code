import { constants as fsConstants } from 'node:fs';
import { type FileHandle, open as openFile } from 'node:fs/promises';
import type { SqliteStoreError } from './errors';
import { hasTrustedFileFacts } from './store-root';

/** Checked device and inode identity of a regular file. */
export interface CheckedSource {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Checked file identity together with observed size and mtime in nanoseconds. */
export interface CheckedState extends CheckedSource {
  readonly size: bigint;
  readonly mtimeNs: bigint;
}

/**
 * Every checked read open of a store or copy file: read-only, never following
 * a symbolic link, and nonblocking where the platform exposes the flag so a
 * non-regular entry returns immediately and is rejected by handle stat.
 */
const NO_FOLLOW: unknown = Reflect.get(fsConstants, 'O_NOFOLLOW');
const NON_BLOCK: unknown = Reflect.get(fsConstants, 'O_NONBLOCK');
export const READ_CHECKED_FLAGS =
  fsConstants.O_RDONLY |
  (typeof NO_FOLLOW === 'number' ? NO_FOLLOW : 0) |
  (typeof NON_BLOCK === 'number' ? NON_BLOCK : 0);

const NOT_THE_CHECKED_FILE: ReadonlySet<string> = new Set([
  'ELOOP',
  'ENOENT',
  'ENOTDIR',
]);

function fsErrorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

/**
 * Opens a file for read with checked flags and verifies through the opened
 * handle that it is a single-link regular file passing the trusted-file rule
 * and (when provided) matching `checked.dev` and `checked.ino`.
 */
export async function openRegularForRead(
  path: string,
  checked: CheckedSource | undefined,
  refuse: () => SqliteStoreError,
): Promise<FileHandle> {
  const handle = await openFile(path, READ_CHECKED_FLAGS).catch(
    (error: unknown): never => {
      const code = fsErrorCode(error);
      if (typeof code === 'string' && NOT_THE_CHECKED_FILE.has(code)) {
        throw refuse();
      }
      throw error;
    },
  );
  try {
    const held = await handle.stat({ bigint: true });
    if (
      !held.isFile() ||
      held.nlink !== 1n ||
      !hasTrustedFileFacts(held.uid, held.mode) ||
      (checked !== undefined &&
        (held.dev !== checked.dev || held.ino !== checked.ino))
    ) {
      throw refuse();
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
