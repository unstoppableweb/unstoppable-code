import { rename as fsRename } from 'node:fs/promises';
import { isErrnoException } from './type-guards';

export const WINDOWS_RENAME_MAX_ATTEMPTS = 10;
export const WINDOWS_RENAME_BACKOFF_STEP_MS = 50;

export interface RenameReplacingOptions {
  readonly platform: string | null;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
}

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

export function currentRenameRetryExhaustedSeq(): number {
  return exhaustedRenameSeq;
}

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
