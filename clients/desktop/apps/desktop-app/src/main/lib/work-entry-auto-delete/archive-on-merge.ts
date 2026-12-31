import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES,
  type CoreWorkEntryAutoDeleteArchiveOnMergeRecords,
} from '@canopy/protocol/canopy-core';
import {
  armArchiveOnMergeInDaemon,
  listArmedOnMergeInDaemon,
  readArchiveOnMergeInDaemon,
  recordMergeAndArmInDaemon,
  writeArchiveOnMergeInDaemon,
} from '../daemon-work-entry-auto-delete-route';
import { runGitStatusCoalesced } from '../git';
import { isErrnoException } from '../type-guards';

export const MERGED_HEAD_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export async function mergedCheckoutState(
  checkoutPath: string,
  mergedHead: string,
): Promise<'match' | 'mismatch' | 'unknown'> {
  if (!MERGED_HEAD_PATTERN.test(mergedHead)) return 'mismatch';
  try {
    await lstat(join(checkoutPath, '.git'));
  } catch (error) {
    return isErrnoException(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
      ? 'mismatch'
      : 'unknown';
  }
  const read = (args: string[]): Promise<string> =>
    runGitStatusCoalesced(args, checkoutPath, { ttlMs: 0, fresh: true });
  try {
    if ((await read(['rev-parse', '--verify', 'HEAD'])) !== mergedHead)
      return 'mismatch';
    const status = await read([
      'status',
      '--porcelain',
      '--untracked-files=normal',
    ]);
    return status.trim().length === 0 ? 'match' : 'mismatch';
  } catch {
    return 'unknown';
  }
}

export type ArchiveOnMergeRecords =
  CoreWorkEntryAutoDeleteArchiveOnMergeRecords;

export const mergeKey = (...parts: string[]): string => parts.join('/');

export async function readArchiveOnMerge(): Promise<
  ArchiveOnMergeRecords | undefined
> {
  return (await readArchiveOnMergeInDaemon()) ?? undefined;
}

export async function writeArchiveOnMerge(
  since: string,
  handled: readonly string[],
): Promise<void> {
  await writeArchiveOnMergeInDaemon(since, handled);
}

export const recordMergeAndArm = recordMergeAndArmInDaemon;

export const armMergeInDaemon = armArchiveOnMergeInDaemon;

export const listArmedMerges = listArmedOnMergeInDaemon;

export function isHandledMergeLimitError(error: unknown): boolean {
  const candidates =
    error instanceof CanopyOperationError
      ? [error, error.runtimeCause]
      : [error];
  return candidates.some(
    (candidate) =>
      (candidate instanceof CanopyClientError ||
        candidate instanceof CanopyOperationError) &&
      candidate.payload.code ===
        CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.handledMergeLimit,
  );
}
