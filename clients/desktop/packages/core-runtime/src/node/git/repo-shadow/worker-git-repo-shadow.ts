import {
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CORE_REPO_SHADOW_PIN_INSTRUCTION_DEFINITIONS,
  type CoreRepoShadowPinErrorCode,
  type WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
  type WorkerGitRecordedRepositoryScope,
  type WorkerGitRepoShadowEnsureResult,
  type WorkerGitRepoShadowErrorCode,
  type WorkerGitRepoShadowPurpose,
} from '@canopy/protocol/canopy-core';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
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
  RepoShadowPinNotFoundError,
  RepoShadowPinTimeoutError,
  type RepoShadowGit,
  type RepoShadowManager,
  type RepoShadowPinHolder,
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

/**
 * The daemon host for the repository shadow single writer (CAN-9912). It
 * maps a recorded repository scope to its canonical root from trusted
 * workspace records only, and supplies this request's non-interactive Git.
 */
export interface WorkerGitRepoShadowHost extends WorkerGitServedSelection {
  /** Absent where the host does not compose the shadow writer. */
  readonly manager: RepoShadowManager | undefined;
  /**
   * Refuses an unrecorded workspace or repository before any Git runs.
   * `source` names the workspace's recorded source repository, as the
   * reference-repository health check reads it, whatever the workspace type.
   */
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

export type CoreRepoShadowPinHandlers = CanopyDispatcherInstructionHandlerMap<
  typeof CORE_REPO_SHADOW_PIN_INSTRUCTION_DEFINITIONS
>;

function refusal(
  kind:
    | 'invalid_argument'
    | 'failed_precondition'
    | 'permission_denied'
    | 'not_found'
    | 'deadline_exceeded',
  code: WorkerGitRepoShadowErrorCode | CoreRepoShadowPinErrorCode,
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

function mapError(error: unknown, plane: 'worker' | 'core'): never {
  if (error instanceof CanopyOperationError) throw error;
  if (error instanceof RepoShadowCancelledError) throw canopyCancelledError();
  const code = (
    name: 'invalidScope' | 'scopeUnsupported' | 'noDefaultBranch',
  ): WorkerGitRepoShadowErrorCode | CoreRepoShadowPinErrorCode =>
    plane === 'core'
      ? `core.repoShadow.${name}`
      : `worker.git.repoShadow.${name}`;
  if (error instanceof WorkerGitScopeError)
    throw refusal(
      error.reason === 'invalid' ? 'invalid_argument' : 'failed_precondition',
      code(error.reason === 'invalid' ? 'invalidScope' : 'scopeUnsupported'),
      error.message.slice(0, 4096),
      error.hostCause ?? error,
    );
  if (error instanceof RepoShadowFetchError && plane === 'worker')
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
      code('noDefaultBranch'),
      error.message,
      error,
    );
  if (error instanceof RepoShadowContainmentError)
    throw refusal(
      'failed_precondition',
      code('scopeUnsupported'),
      error.message,
      error,
    );
  if (error instanceof RepoShadowPinNotFoundError)
    throw refusal('not_found', 'core.repoShadow.pinNotFound', error.message);
  if (error instanceof RepoShadowPinTimeoutError)
    throw refusal(
      'deadline_exceeded',
      error.stage === 'queue'
        ? 'core.repoShadow.queueTimeout'
        : 'core.repoShadow.prepareTimeout',
      error.message,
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
    // A cached best-effort miss is not evidence that the remote has no HEAD:
    // ask the remote once, and retry past the cache only when it answers.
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
      mapError(error, 'worker');
    }
  }

  return {
    'worker.git.checkout.repoShadow.ensure': (params, context) =>
      scoped(
        params.scope,
        context,
        (repoRoot) => ensureFor(host, repoRoot, params.purpose, context),
        // Health reads the workspace's recorded source repository.
        params.purpose === 'health',
      ),
    'worker.git.checkout.repoShadow.reconcile': async (params, context) => {
      assertCaller(context);
      // An ended call starts no refresh or reap. A reap already under way
      // runs to its bound; each removal is whole and changes no referenced
      // shadow.
      if (context.signal.aborted) throw canopyCancelledError();
      if (params.reason === 'baselineRead') {
        managerOf(host).refreshSources();
        return { reapedShadowKeys: [] };
      }
      try {
        return { reapedShadowKeys: await managerOf(host).reapUnreferenced() };
      } catch (error) {
        mapError(error, 'worker');
      }
    },
  };
}

/**
 * The owner-only pin (CAN-9912): only the daemon's proven owner connection,
 * on a live transport lease, may hold a repository shadow for a Code Graph
 * build. Each pin is bound to that client instance and transport lease.
 */
export function createCoreRepoShadowPinHandlers(
  host: WorkerGitRepoShadowHost,
  /** Whether the trusted caller is the daemon's proven owner. */
  isOwner: (context: CanopyHandlerContext) => boolean,
): CoreRepoShadowPinHandlers {
  function holderOf(context: CanopyHandlerContext): RepoShadowPinHolder {
    if (!isOwner(context) || context.lease === undefined)
      throw refusal(
        'permission_denied',
        'core.repoShadow.callerRefused',
        "Only this app's background service owner may pin a repository shadow.",
      );
    return {
      clientInstanceId: context.caller.clientInstanceId,
      transportLeaseId: context.lease.leaseId,
    };
  }
  return {
    'core.repoShadow.pin.acquire': async (params, context) => {
      const holder = holderOf(context);
      if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(params.workspaceId))
        throw refusal(
          'failed_precondition',
          'core.repoShadow.scopeUnsupported',
          'This workspace has no repository shadow.',
        );
      try {
        const repoRoot = await host.resolveRepository(
          params.repoId === WORKSPACE_ROOT_REPO_ID
            ? { workspaceId: params.workspaceId }
            : { workspaceId: params.workspaceId, repoId: params.repoId },
          context,
          false,
        );
        if (context.signal.aborted) throw canopyCancelledError();
        const grant = await managerOf(host).acquirePin(
          repoRoot,
          host.git(context),
          {
            holder,
            force: params.mode === 'force',
            signal: context.signal,
          },
        );
        const relative = grant.checkoutPath.split(/[\\/]/).slice(-3).join('/');
        return {
          leaseId: grant.leaseId,
          path: relative,
          headSha: grant.headSha,
          expiresAt: grant.expiresAt,
        };
      } catch (error) {
        mapError(error, 'core');
      }
    },
    'core.repoShadow.pin.renew': (params, context) => {
      const holder = holderOf(context);
      try {
        return Promise.resolve(
          managerOf(host).renewPin(params.leaseId, holder),
        );
      } catch (error) {
        mapError(error, 'core');
      }
    },
    'core.repoShadow.pin.release': (params, context) =>
      Promise.resolve({
        released: managerOf(host).releasePin(params.leaseId, holderOf(context)),
      }),
  };
}
