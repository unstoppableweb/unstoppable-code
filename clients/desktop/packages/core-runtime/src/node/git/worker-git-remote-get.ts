import {
  gitRemoteEndpoint,
  type CanopyQueryHandler,
  type WorkerGitRemoteGetParams,
  type WorkerGitRemoteGetResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  assertWorkerGitServedSelection,
  type WorkerGitServedSelection,
} from './worker-git-selection';
import { WorkerGitScopeError } from './worker-git-branch-list';

export interface WorkerGitRemoteReads {
  readOriginUrl(): Promise<string | null>;
  isRepository(): Promise<boolean>;
}

export interface WorkerGitRemoteHost<
  Repository,
> extends WorkerGitServedSelection {
  resolveRepository(
    params: WorkerGitRemoteGetParams,
    context: CanopyHandlerContext,
  ): Promise<Repository | null>;
  reads(
    repository: Repository,
    context: CanopyHandlerContext,
  ): WorkerGitRemoteReads;
}

export interface WorkerGitRemoteHandlers {
  'worker.git.remote.get': CanopyQueryHandler<
    'worker.git.remote.get',
    CanopyHandlerContext
  >;
}

function refused(
  kind: 'invalid_argument' | 'failed_precondition',
  code:
    | 'worker.git.remote.invalidScope'
    | 'worker.git.remote.repositoryUnavailable'
    | 'worker.git.remote.notRepository',
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    { kind, code, message: message.slice(0, 4_096), retry: { kind: 'never' } },
    cause,
  );
}

function assertScopeShape({
  scope,
  repository,
}: WorkerGitRemoteGetParams): void {
  if (!scope.workspaceId)
    throw refused(
      'invalid_argument',
      'worker.git.remote.invalidScope',
      'A workspace is required.',
    );
  if (scope.worktreeId !== undefined)
    throw refused(
      'invalid_argument',
      'worker.git.remote.invalidScope',
      'A workspace repository takes no worktree.',
    );
  if (repository.kind === 'source' && scope.repoId !== undefined)
    throw refused(
      'invalid_argument',
      'worker.git.remote.invalidScope',
      'The source repository takes no repository.',
    );
}

export function createWorkerGitRemoteHandlers<Repository>(
  host: WorkerGitRemoteHost<Repository>,
): WorkerGitRemoteHandlers {
  return {
    'worker.git.remote.get': async (
      params,
      context,
    ): Promise<WorkerGitRemoteGetResult> => {
      assertScopeShape(params);
      assertWorkerGitServedSelection(params.scope, host);
      let repository: Repository | null;
      try {
        repository = await host.resolveRepository(params, context);
      } catch (error) {
        if (error instanceof WorkerGitScopeError)
          throw refused(
            error.reason === 'invalid'
              ? 'invalid_argument'
              : 'failed_precondition',
            error.reason === 'invalid'
              ? 'worker.git.remote.invalidScope'
              : 'worker.git.remote.repositoryUnavailable',
            error.message,
            error.hostCause,
          );
        throw error;
      }
      if (repository === null)
        throw refused(
          'failed_precondition',
          'worker.git.remote.repositoryUnavailable',
          'The workspace records no such repository.',
        );
      const reads = host.reads(repository, context);
      const notRepository = (cause?: unknown): CanopyOperationError =>
        refused(
          'failed_precondition',
          'worker.git.remote.notRepository',
          'The selected location is not a Git repository.',
          cause,
        );
      let url: string | null;
      try {
        url = await reads.readOriginUrl();
      } catch (error) {
        if (!(await reads.isRepository())) throw notRepository(error);
        throw new CanopyOperationError(
          {
            kind: 'internal',
            message: 'Git could not read the remote configuration.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
      if (url !== null)
        return {
          origin: {
            state: 'configured',
            endpoint: gitRemoteEndpoint(url),
          },
        };
      if (!(await reads.isRepository())) throw notRepository();
      return { origin: { state: 'absent' } };
    },
  };
}
