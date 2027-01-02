import {
  type WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
  type WorkerGitRecordedRepositoryScope,
  type WorkerGitRepoShadowEnsureResult,
  type WorkerGitRepoShadowErrorCode,
  type WorkerGitRepoShadowPurpose,
} from '@canopy/protocol/canopy-core';
import {
  canopyCancelledError,
  CanopyOperationError,
} from '../../../runtime/errors';
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyHandlerContext,
} from '../../../runtime/types';
import {
  RepoShadowCancelledError,
  RepoShadowContainmentError,
  RepoShadowFetchError,
  RepoShadowNoDefaultBranchError,
  type RepoShadowGit,
  type RepoShadowManager,
} from './repo-shadow-manager';
import { GitBranchWriteInterrupted } from '../branch-writes';
import {
  GitRepositoryWriteError,
  gitWriteOperationError,
} from '../repository-writes';
import { WorkerGitScopeError } from '../worker-git-branch-list';
import { isWorkerGitWriteCaller } from '../worker-git-branch-writes';
import {
  assertWorkerGitServedSelection,
  type WorkerGitServedSelection,
} from '../worker-git-selection';

export interface WorkerGitRepoShadowHost extends WorkerGitServedSelection {
  readonly manager: RepoShadowManager | undefined;
  resolveRepository(
    scope: WorkerGitRecordedRepositoryScope,
    context: CanopyHandlerContext,
    source: boolean,
  ): Promise<string>;
  git(context: CanopyHandlerContext): RepoShadowGit;
}

export type WorkerGitRepoShadowHandlers = CanopyDispatcherInstructionHandlerMap<
  typeof WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS
>;

function refusal(
  kind: 'invalid_argument' | 'failed_precondition' | 'permission_denied',
  code: WorkerGitRepoShadowErrorCode,
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    { kind, code, message, retry: { kind: 'never' } },
    cause,
  );
}

function assertCaller(context: CanopyHandlerContext): void {
  if (!isWorkerGitWriteCaller(context.caller))
    throw refusal(
      'permission_denied',
      'worker.git.repoShadow.callerRefused',
      'Repository shadows are available only to the desktop app on this machine.',
    );
}

function mapError(error: unknown): never {
  if (error instanceof CanopyOperationError) throw error;
  if (error instanceof RepoShadowCancelledError) throw canopyCancelledError();
  if (error instanceof WorkerGitScopeError)
    throw refusal(
      error.reason === 'invalid' ? 'invalid_argument' : 'failed_precondition',
      error.reason === 'invalid'
        ? 'worker.git.repoShadow.invalidScope'
        : 'worker.git.repoShadow.scopeUnsupported',
      error.message.slice(0, 4096),
      error.hostCause ?? error,
    );
  if (error instanceof RepoShadowFetchError)
    throw new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'worker.git.repoShadow.fetchFailed',
        message: error.message,
        details: error.stale,
        retry: { kind: 'never' },
      },
      error,
    );
  if (error instanceof RepoShadowNoDefaultBranchError)
    throw refusal(
      'failed_precondition',
      'worker.git.repoShadow.noDefaultBranch',
      error.message,
      error,
    );
  if (error instanceof RepoShadowContainmentError)
    throw refusal(
      'failed_precondition',
      'worker.git.repoShadow.scopeUnsupported',
      error.message,
      error,
    );
  if (
    error instanceof GitBranchWriteInterrupted ||
    (error instanceof GitRepositoryWriteError &&
      (error.code === 'stopped' || error.code === 'git_unavailable'))
  )
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message: error.message.slice(0, 4096),
        retry: { kind: 'same_request' },
      },
      error,
    );
  throw gitWriteOperationError(error);
}

function managerOf(host: WorkerGitRepoShadowHost): RepoShadowManager {
  if (host.manager === undefined)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This host does not keep repository shadows.',
      retry: { kind: 'never' },
    });
  return host.manager;
}

async function ensureFor(
  host: WorkerGitRepoShadowHost,
  repoRoot: string,
  purpose: WorkerGitRepoShadowPurpose,
  context: CanopyHandlerContext,
): Promise<WorkerGitRepoShadowEnsureResult> {
  const git = host.git(context);
  const ensure = async (
    bypassFailureCache: boolean,
  ): Promise<WorkerGitRepoShadowEnsureResult> => {
    const info = await managerOf(host).ensure(repoRoot, git, {
      bypassFailureCache,
      signal: context.signal,
    });
    return {
      outcome: 'ready',
      checkoutPath: info.checkoutPath,
      defaultBranch: info.defaultBranch,
      lastSyncAt: info.lastSyncAt,
      ...(info.stale && { stale: info.stale }),
    };
  };
  if (purpose === 'health') return ensure(true);
  if (purpose === 'index') return ensure(false);
  try {
    return await ensure(false);
  } catch (error) {
    if (!(error instanceof RepoShadowNoDefaultBranchError)) throw error;
    if ((await git.remoteHead(repoRoot)) === null)
      return { outcome: 'noDefaultBranch' };
    return ensure(true);
  }
}

export function createWorkerGitRepoShadowHandlers(
  host: WorkerGitRepoShadowHost,
): WorkerGitRepoShadowHandlers {
  async function scoped<Result>(
    scope: WorkerGitRecordedRepositoryScope,
    context: CanopyHandlerContext,
    run: (repoRoot: string) => Promise<Result>,
    source = false,
  ): Promise<Result> {
    assertCaller(context);
    assertWorkerGitServedSelection(scope, host);
    if (context.signal.aborted) throw canopyCancelledError();
    try {
      const repoRoot = await host.resolveRepository(scope, context, source);
      if (context.signal.aborted) throw canopyCancelledError();
      return await run(repoRoot);
    } catch (error) {
      mapError(error);
    }
  }

  return {
    'worker.git.checkout.repoShadow.ensure': (params, context) =>
      scoped(
        params.scope,
        context,
        (repoRoot) => ensureFor(host, repoRoot, params.purpose, context),
        params.purpose === 'health',
      ),
    'worker.git.checkout.repoShadow.reconcile': async (params, context) => {
      assertCaller(context);
      if (context.signal.aborted) throw canopyCancelledError();
      if (params.reason === 'baselineRead') {
        managerOf(host).refreshSources();
        return { reapedShadowKeys: [] };
      }
      try {
        return { reapedShadowKeys: await managerOf(host).reapUnreferenced() };
      } catch (error) {
        mapError(error);
      }
    },
  };
}
