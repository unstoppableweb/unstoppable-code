import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import type {
  CanopyCallerDescriptor,
  WorkerGitCheckoutScope,
} from '@canopy/protocol/canopy-core';
import {
  GitRepositoryWriteError,
  gitWriteDetailsOf,
  gitWriteExitError,
  type GitRepositoryWrite,
  type GitRepositoryWriteOutput,
  type GitRepositoryWritePort,
} from './repository-writes';
import type {
  GitCommitPushPort,
  WorkerGitCommitPushHost,
} from './worker-git-commit-push';

function mayReceiveCommitOutput(
  caller: CanopyCallerDescriptor,
  authorityId: string,
): boolean {
  return (
    caller.authorityId === authorityId &&
    caller.interfaceKind === 'daemon' &&
    caller.principalId === 'core'
  );
}

export function createRecordedWorkerGitCommitPushHost<
  Checkout extends { readonly path: string },
>(options: {
  readonly authorityId: string;
  readonly resolveCheckout: (
    scope: WorkerGitCheckoutScope,
    context: CanopyHandlerContext,
  ) => Promise<Checkout>;
  readonly writes: GitRepositoryWritePort;
}): WorkerGitCommitPushHost<Checkout> {
  return {
    authorityId: options.authorityId,
    resolveCheckout: options.resolveCheckout,
    port: (checkout, context): GitCommitPushPort => {
      const run = (
        write: GitRepositoryWrite,
      ): Promise<GitRepositoryWriteOutput> =>
        options.writes.run(
          write,
          checkout.path,
          context.execution?.childEnvironment,
        );
      const succeeded = async (write: GitRepositoryWrite): Promise<string> => {
        const result = await run(write);
        if (result.exitCode !== 0) {
          if (
            write.kind === 'commit-message' &&
            /nothing to commit/i.test(result.stdout)
          )
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'worker.git.commit.nothingToCommit',
              message: 'There are no changes to commit.',
              retry: { kind: 'never' },
            });
          const outputForError =
            write.kind === 'commit-message' &&
            mayReceiveCommitOutput(context.caller, options.authorityId)
              ? result
              : {
                  exitCode: result.exitCode,
                  stdout: result.stdout,
                  ...(result.failure !== undefined && {
                    failure: result.failure,
                  }),
                };
          const failure = gitWriteExitError(outputForError);
          if (write.kind === 'push-head')
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'worker.git.push.rejected',
              message: 'The remote rejected the push; the commits are kept.',
              ...gitWriteDetailsOf(failure),
              retry: { kind: 'never' },
            });
          throw failure;
        }
        return result.stdout.trim();
      };
      const sha = async (write: GitRepositoryWrite): Promise<string | null> => {
        const result = await run(write);
        if (result.exitCode === 0) return result.stdout.trim();
        if (result.exitCode === 128 || result.exitCode === 1) return null;
        throw new GitRepositoryWriteError('exit_status');
      };
      const tagPhase = async <T>(
        phase: 'precondition' | 'stage' | 'commit',
        runPhase: () => Promise<T>,
      ): Promise<T> => {
        try {
          return await runPhase();
        } catch (error) {
          if (error instanceof GitRepositoryWriteError) {
            throw new GitRepositoryWriteError(
              error.code,
              {
                ...error.details,
                phase,
              },
              error,
            );
          }
          throw error;
        }
      };
      return {
        currentBranch: () =>
          tagPhase('precondition', () => succeeded({ kind: 'current-branch' })),
        head: () => tagPhase('precondition', () => sha({ kind: 'head-sha' })),
        trackingHead: (branch) => sha({ kind: 'tracking-head-sha', branch }),
        stageAll: () =>
          tagPhase('stage', async () => {
            await succeeded({ kind: 'stage-all' });
          }),
        commit: async (message) => {
          await tagPhase('commit', () =>
            succeeded({ kind: 'commit-message', message }),
          );
          try {
            return await succeeded({ kind: 'head-sha' });
          } catch (error) {
            throw new CanopyOperationError(
              {
                kind: 'unavailable',
                message:
                  'The commit completed, but its new commit hash could not be read. Check the repository before trying again.',
                details: { outcomeUnknown: true },
                retry: { kind: 'never' },
              },
              error,
            );
          }
        },
        push: async ({ branch, headSha }) => {
          const key = context.metadata.idempotencyKey;
          if (!key) throw new GitRepositoryWriteError('invalid_request');
          await succeeded({ kind: 'push-head', key, branch, headSha });
          try {
            await run({ kind: 'set-upstream', branch });
          } catch {}
        },
      };
    },
  };
}
