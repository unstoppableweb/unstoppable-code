import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { getHeadCommitSha, runGitStatusCoalesced } from '../git';

/** A full SHA-1 or SHA-256 commit ID, as GitHub reports a pull request head. */
export const MERGED_HEAD_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Whether the checkout still sits at the merged pull request's head with no
 * uncommitted or untracked changes. Anything unreadable answers false, so an
 * unknown state never archives. The checkout's own `.git` must exist, so Git
 * never answers for an enclosing repository.
 */
export async function mergedCheckoutMatches(
  checkoutPath: string,
  mergedHead: string,
): Promise<boolean> {
  if (!MERGED_HEAD_PATTERN.test(mergedHead)) return false;
  try {
    await lstat(join(checkoutPath, '.git'));
    if ((await getHeadCommitSha(checkoutPath)) !== mergedHead) return false;
    const status = await runGitStatusCoalesced(
      ['status', '--porcelain', '--untracked-files=normal'],
      checkoutPath,
      { ttlMs: 0, fresh: true },
    );
    return status.trim().length === 0;
  } catch {
    return false;
  }
}
