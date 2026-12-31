import { parseRemoteDefaultBranch } from '../git/ref-name';
import {
  GIT_CONVENTIONAL_DEFAULT_BRANCHES,
  GitRepositoryReadError,
  type GitRepositoryRead,
  type GitRepositoryReader,
  type GitRepositoryReadInvocation,
} from '../git/repository-reads';
import {
  ReviewFingerprintUnavailableError,
  type ReviewFingerprintReader,
} from './fingerprint';

/**
 * Failures of the patch read that mean its missing objects couldn't be
 * fetched, or the read couldn't finish: Git refused it, or it ran out of
 * time. A fingerprint is never made without the patch.
 */
const PATCH_UNAVAILABLE = new Set([
  'exit_status',
  'timeout',
  'deadline_exceeded',
]);

/**
 * The review fingerprint's reads through the daemon's read-only Git host
 * (CAN-8939), so it computes what Electron main's `gitReviewFingerprintReads`
 * does:
 *
 * - a read Git refuses, or one over the 8 MiB limit, answers null, as main's
 *   does; the patch over the limit hashes as empty;
 * - a patch Git couldn't produce, or that ran out of time, rejects with
 *   {@link ReviewFingerprintUnavailableError}, which `core.review.get`
 *   answers as `unavailable`;
 * - any other host failure (no usable Git, a stopped host) rejects as is,
 *   so `core.review.get` answers it as `internal` with no code, and the
 *   desktop surfaces that answer: it never retries the read in process.
 */
export function daemonReviewFingerprintReader(
  git: Pick<GitRepositoryReader, 'read'>,
  invocation: GitRepositoryReadInvocation,
): ReviewFingerprintReader {
  /** Stdout, or null when Git refused the read. Aborts reject as is. */
  const attempt = async (
    read: GitRepositoryRead,
    repoPath: string,
  ): Promise<string | null> => {
    try {
      return await git.read(read, repoPath, invocation);
    } catch (error) {
      invocation.signal.throwIfAborted();
      if (error instanceof GitRepositoryReadError) {
        if (error.code === 'output_limit') return null;
        if (read.kind === 'review-patch' && PATCH_UNAVAILABLE.has(error.code))
          throw new ReviewFingerprintUnavailableError(error);
        if (error.code === 'exit_status' && read.kind !== 'review-patch')
          return null;
      }
      throw error;
    }
  };
  /** Best effort, as desktop-shared's: any refusal is no answer. */
  const quietly = (
    read: GitRepositoryRead,
    repoPath: string,
  ): Promise<string | null> =>
    git.read(read, repoPath, invocation).catch(() => {
      invocation.signal.throwIfAborted();
      return null;
    });
  return {
    run: attempt,
    // desktop-shared `getRemoteDefaultBranch`'s order with no options: the
    // local origin/HEAD, then the remote's HEAD, then origin/{main,master,
    // develop}. Main caches its answer for five minutes; this reads afresh.
    defaultBranch: async (repoPath) => {
      const originHead = await quietly({ kind: 'origin-head' }, repoPath);
      const local = originHead
        ?.replace(/\r?\n$/, '')
        .replace('refs/remotes/origin/', '');
      const localBranch = local
        ? parseRemoteDefaultBranch(local, 'origin-head')
        : null;
      if (localBranch) return localBranch;
      // Silent, unlike main's lookup: a background read never runs an
      // askpass helper on any host (CAN-10349).
      const remoteHead = (
        await quietly({ kind: 'remote-head', silent: true }, repoPath)
      )?.match(/^ref: refs\/heads\/([^\t\r\n]+)\tHEAD\r?$/m)?.[1];
      const remoteBranch = remoteHead
        ? parseRemoteDefaultBranch(remoteHead, 'remote-head')
        : null;
      if (remoteBranch) return remoteBranch;
      for (const branch of GIT_CONVENTIONAL_DEFAULT_BRANCHES) {
        if (
          (await quietly({ kind: 'origin-branch', branch }, repoPath)) !== null
        )
          return branch;
      }
      return null;
    },
  };
}
