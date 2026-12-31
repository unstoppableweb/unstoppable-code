import { isAbsolute, resolve } from 'node:path';
import type { WorkerGitCheckoutScope } from '@canopy/protocol/canopy-core';
import type { CanopyHandlerContext } from '../../runtime/types';
import { GitBranchWriteInterrupted } from './branch-writes';
import type { GitChildEnvironment } from './repository-reads';
import {
  GitRepositoryWriteError,
  gitWriteExitError,
  type GitRepositoryWrite,
  type GitRepositoryWriteFailureCode,
  type GitRepositoryWriteOutput,
  type GitRepositoryWritePort,
} from './repository-writes';
import type { GitSyncWritePort } from './sync-writes';
import type { WorkerGitSyncWriteHost } from './worker-git-sync-writes';

export interface RecordedGitSyncCheckout {
  readonly path: string;
}

export interface RecordedWorkerGitSyncHostOptions<
  Checkout extends RecordedGitSyncCheckout,
> {
  readonly authorityId: string;
  readonly resolveCheckout: (
    scope: WorkerGitCheckoutScope,
    context: CanopyHandlerContext,
  ) => Promise<Checkout>;
  readonly writes: GitRepositoryWritePort;
  readonly stat: (absolutePath: string) => Promise<unknown>;
}

const CANCELLED_MESSAGE = 'The operation was cancelled.';

const UNAVAILABLE_WRITE_CODES: ReadonlySet<GitRepositoryWriteFailureCode> =
  new Set(['stopped', 'git_unavailable']);

const AUTOSTASH_UNMERGED = /^(U[UADM]|[ADM]U|DD|AA)/;

export function createRecordedWorkerGitSyncHost<
  Checkout extends RecordedGitSyncCheckout,
>(
  options: RecordedWorkerGitSyncHostOptions<Checkout>,
): WorkerGitSyncWriteHost<Checkout> {
  const { writes, stat } = options;

  function syncPort(
    checkout: Checkout,
    signal: AbortSignal,
    environment: GitChildEnvironment | undefined,
  ): GitSyncWritePort {
    const run = async (
      write: GitRepositoryWrite,
      cancellable = false,
    ): Promise<GitRepositoryWriteOutput> => {
      try {
        return await writes.run(
          write,
          checkout.path,
          environment,
          cancellable ? signal : undefined,
        );
      } catch (error) {
        if (
          error instanceof GitRepositoryWriteError &&
          error.code === 'cancelled'
        )
          throw new GitBranchWriteInterrupted(
            'cancelled',
            CANCELLED_MESSAGE,
            error,
          );
        if (
          error instanceof GitRepositoryWriteError &&
          UNAVAILABLE_WRITE_CODES.has(error.code)
        )
          throw new GitBranchWriteInterrupted(
            'unavailable',
            error.message,
            error,
          );
        throw error;
      }
    };
    const succeeded = async (
      write: GitRepositoryWrite,
      cancellable = false,
    ): Promise<string> => {
      const output = await run(write, cancellable);
      if (output.exitCode !== 0) throw gitWriteExitError(output);
      return output.stdout;
    };
    const unlessCancelled = async (
      write: GitRepositoryWrite,
    ): Promise<void> => {
      if (signal.aborted)
        throw new GitBranchWriteInterrupted('cancelled', CANCELLED_MESSAGE);
      await succeeded(write, true);
    };
    const lines = async (write: GitRepositoryWrite): Promise<string[]> => {
      try {
        return (await succeeded(write)).trim().split('\n');
      } catch (error) {
        if (error instanceof GitBranchWriteInterrupted) throw error;
        return [];
      }
    };
    const exists = async (
      name: 'rebase-merge' | 'rebase-apply',
    ): Promise<boolean> => {
      const gitPath = (
        await succeeded({ kind: 'rebase-state-path', name })
      ).trim();
      return stat(
        isAbsolute(gitPath) ? gitPath : resolve(checkout.path, gitPath),
      ).then(
        () => true,
        () => false,
      );
    };
    return {
      fetchOrigin: ({ prune }) =>
        unlessCancelled({ kind: 'fetch-origin', prune }),
      currentBranch: async () =>
        (await succeeded({ kind: 'current-branch' })).trim(),
      head: async () => (await succeeded({ kind: 'head-sha' })).trim(),
      pullFastForward: (branch) =>
        unlessCancelled({ kind: 'pull-fast-forward', branch }),
      pullRebase: (branch) => unlessCancelled({ kind: 'pull-rebase', branch }),
      isRebaseInProgress: async () => {
        const [merge, apply] = await Promise.all([
          exists('rebase-merge'),
          exists('rebase-apply'),
        ]);
        return merge || apply;
      },
      hasAutostashEntry: async () =>
        (await lines({ kind: 'stash-list' })).some((line) =>
          line.includes('autostash'),
        ),
      hasUnmergedPaths: async () =>
        (await lines({ kind: 'porcelain-status' })).some((line) =>
          AUTOSTASH_UNMERGED.test(line),
        ),
    };
  }

  return {
    authorityId: options.authorityId,
    resolveCheckout: options.resolveCheckout,
    port: (checkout, { signal, execution }) =>
      syncPort(checkout, signal, execution?.childEnvironment),
  };
}
