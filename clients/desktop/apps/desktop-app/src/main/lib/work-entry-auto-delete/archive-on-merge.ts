import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES,
  type CoreWorkEntryAutoDeleteArchiveOnMergeRecords,
} from '@canopy/protocol/canopy-core';
import {
  readArchiveOnMergeInDaemon,
  recordMergeAndArmInDaemon,
  writeArchiveOnMergeInDaemon,
} from '../daemon-work-entry-auto-delete-route';
import { runGitStatusCoalesced } from '../git';
import { isErrnoException } from '../type-guards';

/** A full SHA-1 or SHA-256 commit ID, as GitHub reports a pull request head. */
export const MERGED_HEAD_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Whether the checkout still sits at the merged pull request's head with no
 * uncommitted or untracked changes. A Git read that fails is `unknown`, never
 * a mismatch, so it decides nothing (CAN-10420). The checkout's own `.git`
 * must exist, so Git never answers for an enclosing repository; a missing one
 * is a mismatch.
 */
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

/** The merges "Archive on merge" has handled, and its cutoff. */
export type ArchiveOnMergeRecords =
  CoreWorkEntryAutoDeleteArchiveOnMergeRecords;

/**
 * A record key: `workspace/worktree/createdAt` names one worktree
 * incarnation, and the merged head is appended for one merge of it. IDs and
 * ISO times hold no slash.
 */
export const mergeKey = (...parts: string[]): string => parts.join('/');

/**
 * The merges "Archive on merge" has handled, and `since`, read through
 * core-daemon (its sole writer). `undefined` when there is no readable file:
 * the next write starts it again with a later cutoff, which never arms an
 * older merge.
 */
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

/**
 * Records one handled merge and, with `arm`, arms its worktree in a single
 * daemon mutation that is idempotent by `mergeKey`.
 */
export const recordMergeAndArm = recordMergeAndArmInDaemon;

/** Whether the daemon refused the record because the handled list is full. */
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
