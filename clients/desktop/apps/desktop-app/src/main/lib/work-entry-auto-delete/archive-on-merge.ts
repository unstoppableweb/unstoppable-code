import { lstat, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomically } from '../atomic-file';
import { getHeadCommitSha, runGitStatusCoalesced } from '../git';
import { logMainProcessWarn } from '../main-process-logging';
import { getArchiveOnMergeFilePath } from '../paths';
import { isErrnoException } from '../type-guards';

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

const fileSchema = z.object({
  version: z.literal(1),
  since: z.string().datetime(),
  handled: z.array(z.string()),
});

/** The merges "Archive on merge" has handled, and its cutoff. */
export type ArchiveOnMergeRecords = z.infer<typeof fileSchema>;

/**
 * A record key: `workspace/worktree/createdAt` names one worktree
 * incarnation, and the merged head is appended for one merge of it. IDs and
 * ISO times hold no slash.
 */
export const mergeKey = (...parts: string[]): string => parts.join('/');

/**
 * The merges "Archive on merge" has handled, and `since`: the first time this
 * build looked. Merges before `since` are never armed, so turning the build on
 * doesn't archive worktrees merged long ago. Kept apart from the arms file so
 * an older build rewriting that file can't drop a user's disarm. `undefined`
 * when there is no readable file: the next write starts it again with a later
 * cutoff, which never arms an older merge. A read error other than a missing
 * or malformed file throws.
 */
export async function readArchiveOnMerge(): Promise<
  ArchiveOnMergeRecords | undefined
> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(getArchiveOnMergeFilePath(), 'utf8'));
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
    if (!(error instanceof SyntaxError)) throw error;
  }
  const parsed = fileSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  logMainProcessWarn('Archive on merge records unreadable; restarting');
  return undefined;
}

export async function writeArchiveOnMerge(
  since: string,
  handled: readonly string[],
): Promise<void> {
  const path = getArchiveOnMergeFilePath();
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomically(
    path,
    `${JSON.stringify({ version: 1, since, handled })}\n`,
  );
}
