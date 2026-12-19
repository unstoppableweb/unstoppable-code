import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/*
 * The v1 tracked-plans state file of one worktree (CAN-4165). Electron main
 * is its only writer: the host resolves the file's path with its canonical
 * helper, and every read-modify-write in the process runs under this
 * module's lock and replaces the file by atomic rename, so a crash mid-write
 * leaves the previous file whole. The core.plan engine takes these over
 * unchanged; daemon placement waits on the store's qualification (CAN-4478)
 * and CAN-5092.
 */

const writeLocks = new Map<string, Promise<void>>();

/**
 * Serializes read-modify-write cycles on one state file in this process.
 * Holders must not take the same path's lock again: it is not re-entrant.
 */
export async function withPlanStateLock<T>(
  statePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = writeLocks.get(statePath) ?? Promise.resolve();
  let release = (): void => undefined;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  writeLocks.set(statePath, next);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (writeLocks.get(statePath) === next) {
      writeLocks.delete(statePath);
    }
  }
}

function isMissingFile(error: unknown): boolean {
  // Not `instanceof Error`: fs errors can come from another realm.
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/** The raw state text, or null before the first write. */
export async function readPlanStateText(
  statePath: string,
): Promise<string | null> {
  try {
    return await readFile(statePath, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

/**
 * Only the trusted desktop creates this empty, single-use staging file.
 * The daemon can publish by renaming it, main can revoke by unlinking it.
 * Both operations consume the same name atomically, even across processes.
 */
export function planRefreshStage(dataRoot: string, token: string): string {
  return join(dataRoot, `.plan-refresh-${token}.tmp`);
}

/**
 * Replaces the state file atomically through a temporary file. A
 * reader sees the previous file or this one, never a part of either.
 */
export async function writePlanStateText(
  statePath: string,
  content: string,
  reservedStage?: string,
): Promise<void> {
  const directory = dirname(statePath);
  await mkdir(directory, { recursive: true });
  const tempPath =
    reservedStage ??
    join(directory, `.${basename(statePath)}.${randomUUID()}.tmp`);
  try {
    // Never re-create a revoked stage. Even a descriptor opened before
    // revocation cannot put its unlinked file back under this name.
    await writeFile(tempPath, content, {
      encoding: 'utf8',
      flag: reservedStage ? 'r+' : 'w',
    });
    await rename(tempPath, statePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/** Removes the state file; a missing file is already removed. */
export async function removePlanState(statePath: string): Promise<void> {
  await rm(statePath, { force: true });
}
