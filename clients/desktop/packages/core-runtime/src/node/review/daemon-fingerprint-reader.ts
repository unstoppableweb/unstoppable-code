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

const PATCH_UNAVAILABLE = new Set([
  'exit_status',
  'timeout',
  'deadline_exceeded',
]);

export function daemonReviewFingerprintReader(
  git: Pick<GitRepositoryReader, 'read'>,
  invocation: GitRepositoryReadInvocation,
): ReviewFingerprintReader {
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
    defaultBranch: async (repoPath) => {
      const originHead = await quietly({ kind: 'origin-head' }, repoPath);
      const local = originHead
        ?.replace(/\r?\n$/, '')
        .replace('refs/remotes/origin/', '');
      const localBranch = local
        ? parseRemoteDefaultBranch(local, 'origin-head')
        : null;
      if (localBranch) return localBranch;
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
