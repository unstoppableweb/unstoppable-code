import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { renameReplacing } from '../rename-replacing';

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

function errnoCodeOf(error: unknown): string | undefined {
  // Not `instanceof Error`: fs errors can come from another realm.
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

function isMissingFile(error: unknown): boolean {
  return errnoCodeOf(error) === 'ENOENT';
}

const READ_RETRY_DELAYS_MS = [25, 50, 100, 150, 200] as const;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function effectivePlatform(platform: string | null | undefined): string | null {
  if (platform !== undefined) return platform;
  // packages/core-runtime cannot read process.platform directly
  // (check:platform-boundary); infer win32 from node:path's host separator
  // for callers that omit an explicit platform so POSIX fails fast.
  return sep === '\\' ? 'win32' : null;
}

/** Options for tracked-plan state reads (primarily for testing). */
export interface PlanStateReadOptions {
  /** Host platform; defaults to `'win32'` on Windows hosts and `null` on POSIX. */
  readonly platform?: string | null;
  readonly readFile?: (
    path: string,
    encoding: BufferEncoding,
  ) => Promise<string>;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Options for durable tracked-plan state writes (primarily for testing). */
export interface PlanStateWriteOptions {
  /** Host platform; defaults to `'win32'` on Windows hosts and `null` on POSIX. */
  readonly platform?: string | null;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** The raw state text, or null before the first write. */
export async function readPlanStateText(
  statePath: string,
  options?: PlanStateReadOptions,
): Promise<string | null> {
  const isWin32 = effectivePlatform(options?.platform) === 'win32';
  const readText = options?.readFile ?? readFile;
  const sleep = options?.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readText(statePath, 'utf8');
    } catch (error) {
      if (isMissingFile(error)) return null;
      const code = errnoCodeOf(error);
      const wait = isWin32 ? READ_RETRY_DELAYS_MS[attempt] : undefined;
      // On Windows, reading a target while a concurrent replacing rename or
      // scanner holds it can transiently fail with EPERM (STATUS_DELETE_PENDING)
      // or EBUSY (ERROR_SHARING_VIOLATION). Never retry on POSIX or on EACCES.
      if (wait === undefined || (code !== 'EPERM' && code !== 'EBUSY')) {
        throw error;
      }
      await sleep(wait);
    }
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
 * Retries transient Windows sharing violations (`EPERM`/`EBUSY`/`EACCES`)
 * during the replacing rename via `renameReplacing`.
 */
export async function writePlanStateText(
  statePath: string,
  content: string,
  reservedStage?: string,
  options?: PlanStateWriteOptions,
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
    await renameReplacing(tempPath, statePath, {
      platform: effectivePlatform(options?.platform),
      ...(options?.rename ? { rename: options.rename } : {}),
      ...(options?.sleep ? { sleep: options.sleep } : {}),
    });
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/** Removes the state file; a missing file is already removed. */
export async function removePlanState(statePath: string): Promise<void> {
  await rm(statePath, { force: true });
}
