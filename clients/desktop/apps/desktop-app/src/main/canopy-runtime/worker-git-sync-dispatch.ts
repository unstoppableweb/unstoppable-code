import { randomUUID } from 'node:crypto';
import {
  formatGitActionDispatchId,
  parseGitBranchName,
} from '@canopy/core-runtime/node/git';
import {
  SINGLE_REPO_USAGE_REPO_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/desktop-shared/types';
import {
  WORKER_GIT_GRANTS,
  WorkerGitCheckoutScopeSchema,
  type CanopyCallerDescriptor,
  type WorkerGitCheckoutScope,
  type WorkerGitPullStrategy,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  mergeBranchIntoLocalBase,
  fetchOrigin,
  pullBranchFastForward,
  pullBranchRebase,
} from '../lib/git';
import {
  getWorkspaceWorktreeDir,
  getWorkspaceWorktreeRepoDir,
} from '../lib/paths';
import {
  resolveRegisteredChatWorktree,
  type WorktreeTargetIds,
} from '../lib/resolve-worktree';
import { validateId } from '../lib/validation';
import {
  pullForLegacyIpc,
  type WorkerGitSyncDispatcher,
} from './worker-git-sync-adapter';

import {
  mergeForLegacyIpc,
  type WorkerGitMergeDispatcher,
} from './worker-git-merge-adapter';

export interface GitSyncRepository {
  readonly repoPath: string;
  readonly repoId?: string;
}

function gitWriteCaller(
  caller: CanopyCallerDescriptor,
): CanopyCallerDescriptor {
  return { ...caller, grants: [WORKER_GIT_GRANTS.write] };
}

function hostError(error: unknown): unknown {
  return error instanceof CanopyOperationError &&
    error.runtimeCause !== undefined
    ? error.runtimeCause
    : error;
}

function isSafeId(value: string): boolean {
  try {
    validateId(value, 'id');
    return true;
  } catch {
    return false;
  }
}

function borrowedWorktree(request: {
  readonly projectId: string;
  readonly worktreeId: string;
}): WorktreeTargetIds | null {
  try {
    return resolveRegisteredChatWorktree(request.projectId, request.worktreeId);
  } catch {
    return null;
  }
}

export function syncScope(
  request: { readonly projectId: string; readonly worktreeId: string },
  entry: GitSyncRepository,
): WorkerGitCheckoutScope | null {
  const target = borrowedWorktree(request);
  if (target === null) return null;
  const repoId =
    entry.repoId === undefined ||
    entry.repoId === SINGLE_REPO_USAGE_REPO_ID ||
    entry.repoId === WORKSPACE_ROOT_REPO_ID
      ? undefined
      : entry.repoId;
  if (
    !isSafeId(target.projectId) ||
    !isSafeId(target.worktreeId) ||
    (repoId !== undefined && !isSafeId(repoId))
  )
    return null;
  const parsed = WorkerGitCheckoutScopeSchema.safeParse({
    workspaceId: target.projectId,
    worktreeId: target.worktreeId,
    ...(repoId === undefined ? {} : { repoId }),
  });
  if (!parsed.success) return null;
  const checkoutPath =
    repoId === undefined
      ? getWorkspaceWorktreeDir(target.projectId, target.worktreeId)
      : getWorkspaceWorktreeRepoDir(
          target.projectId,
          target.worktreeId,
          repoId,
        );
  return checkoutPath === entry.repoPath ? parsed.data : null;
}

export interface GitWriteCancellation {
  readonly operationId: string;
}

function writeInstructionOptions(
  caller: CanopyCallerDescriptor,
  cancellation: GitWriteCancellation,
): {
  caller: CanopyCallerDescriptor;
  metadata: { dispatchId: string };
} {
  return {
    caller: gitWriteCaller(caller),
    metadata: {
      dispatchId: formatGitActionDispatchId(
        cancellation.operationId,
        randomUUID(),
      ),
    },
  };
}

export async function fetchWorktreeRepository(
  dispatcher: WorkerGitSyncDispatcher,
  caller: CanopyCallerDescriptor,
  request: { readonly projectId: string; readonly worktreeId: string },
  entry: GitSyncRepository,
  options: { readonly prune: boolean },
  cancellation: GitWriteCancellation,
): Promise<void> {
  const scope = syncScope(request, entry);
  if (scope === null) {
    await fetchOrigin(entry.repoPath, {
      prune: options.prune,
      signal: new AbortController().signal,
    });
    return;
  }
  try {
    await dispatcher.instruction(
      'worker.git.fetch',
      { scope, prune: options.prune },
      writeInstructionOptions(caller, cancellation),
    );
  } catch (error) {
    throw hostError(error);
  }
}

export async function pullWorktreeRepository(
  dispatcher: WorkerGitSyncDispatcher,
  caller: CanopyCallerDescriptor,
  request: { readonly projectId: string; readonly worktreeId: string },
  entry: GitSyncRepository,
  pull: { readonly branch: string; readonly strategy: WorkerGitPullStrategy },
  cancellation: GitWriteCancellation,
): Promise<void> {
  const scope = syncScope(request, entry);
  if (scope === null) {
    const branch = parseGitBranchName(pull.branch);
    if (!branch) throw new Error('The branch name is not a valid branch name.');
    await (pull.strategy === 'rebase'
      ? pullBranchRebase(entry.repoPath, branch)
      : pullBranchFastForward(entry.repoPath, branch));
    return;
  }
  try {
    await pullForLegacyIpc(
      dispatcher,
      { scope, branch: pull.branch, strategy: pull.strategy },
      writeInstructionOptions(caller, cancellation),
    );
  } catch (error) {
    throw hostError(error);
  }
}

export async function mergeWorktreeRepository(
  dispatcher: WorkerGitMergeDispatcher,
  caller: CanopyCallerDescriptor,
  request: { readonly projectId: string; readonly worktreeId: string },
  entry: GitSyncRepository,
  merge: { readonly sourceBranch: string; readonly baseBranch: string },
  cancellation: GitWriteCancellation,
): Promise<string> {
  const scope = syncScope(request, entry);
  if (scope === null)
    return mergeBranchIntoLocalBase(
      entry.repoPath,
      merge.sourceBranch,
      merge.baseBranch,
    );
  try {
    return await mergeForLegacyIpc(
      dispatcher,
      { scope, ...merge },
      writeInstructionOptions(caller, cancellation),
    );
  } catch (error) {
    throw hostError(error);
  }
}
