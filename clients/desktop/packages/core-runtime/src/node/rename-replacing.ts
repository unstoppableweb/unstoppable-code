import { rename as fsRename } from 'node:fs/promises';
import { isErrnoException } from './type-guards';

export const WINDOWS_RENAME_MAX_ATTEMPTS = 10;
export const WINDOWS_RENAME_BACKOFF_STEP_MS = 50;

export interface RenameReplacingOptions {
  /** Only a Windows host retries sharing violations. A null host never retries. */
  readonly platform: string | null;
  /** Underlying rename implementation. Defaults to `node:fs/promises` `rename`. */
  readonly rename?: (from: string, to: string) => Promise<void>;
  /** Backoff delay implementation. Defaults to `setTimeout`. */
  readonly sleep?: (ms: number) => Promise<void>;
}

// Tracks errors already exhausted by an inner `renameReplacing` call so a
// layered caller (e.g. hook-state -> pr-state-store) does not multiply retries.
let exhaustedRenameSeq = 0;
const exhaustedRenameErrors = new WeakMap<object, number>();

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientWindowsRenameError(error: unknown): boolean {
  if (!isErrnoException(error)) return false;
  return (
    error.code === 'EPERM' || error.code === 'EBUSY' || error.code === 'EACCES'
  );
}

/** Snapshot token for detecting whether an inner `renameReplacing` exhausted retries. */
export function currentRenameRetryExhaustedSeq(): number {
  return exhaustedRenameSeq;
}

/**
 * Waits for the next Windows transient-rename backoff slot and returns `true`,
 * or returns `false` when the error must surface immediately (non-win32,
 * non-transient code, attempts exhausted, or already exhausted by an inner
 * `renameReplacing` call after `beforeSeq`).
 */
export async function waitForWindowsRenameRetry(
  error: unknown,
  attempt: number,
  options: Pick<RenameReplacingOptions, 'platform' | 'sleep'>,
  beforeSeq?: number,
): Promise<boolean> {
  if (options.platform !== 'win32' || !isTransientWindowsRenameError(error)) {
    return false;
  }
  if (
    beforeSeq !== undefined &&
    typeof error === 'object' &&
    error !== null &&
    (exhaustedRenameErrors.get(error) ?? 0) > beforeSeq
  ) {
    return false;
  }
  if (attempt >= WINDOWS_RENAME_MAX_ATTEMPTS) {
    if (typeof error === 'object' && error !== null) {
      exhaustedRenameSeq += 1;
      exhaustedRenameErrors.set(error, exhaustedRenameSeq);
    }
    return false;
  }
  const sleep = options.sleep ?? defaultSleep;
  await sleep(WINDOWS_RENAME_BACKOFF_STEP_MS * attempt);
  return true;
}

/**
 * A replacing rename on Windows fails with EPERM/EBUSY/EACCES while an
 * antivirus scanner, an indexer or another reader briefly holds the file;
 * retry with a bounded linear backoff (10 attempts, 50*attempt ms = 2.25 s).
 */
export async function renameReplacing(
  from: string,
  to: string,
  options: RenameReplacingOptions,
): Promise<void> {
  const renameFn = options.rename ?? fsRename;
  for (let attempt = 1; ; attempt += 1) {
    const beforeSeq = currentRenameRetryExhaustedSeq();
    try {
      await renameFn(from, to);
      return;
    } catch (error) {
      if (
        !(await waitForWindowsRenameRetry(error, attempt, options, beforeSeq))
      ) {
        throw error;
      }
    }
  }
}
