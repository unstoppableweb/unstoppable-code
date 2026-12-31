import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CanopyCallerDescriptor,
  CoreWorktreeRepoAddParams,
  CoreWorktreeRepoAddResult,
  CoreWorktreeRepoRemoveParams,
  CoreWorktreeRepoRemoveResult,
} from '@canopy/protocol/canopy-core';
import {
  deletePrTrackingState,
  getWorkspaceRepoStorageKey,
} from '../lib/github-pr-hook-state';
import {
  createDaemonWorktreeRepoMembershipRoute,
  registerDaemonWorktreeRepoMembershipRoute,
  routeWorktreeRepoAdd,
  routeWorktreeRepoRemove,
} from '../lib/daemon-worktree-repo-membership-route';
import { stopHooksForRepoTarget } from '../lib/hook-runner';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getWorkspaceWorktreeRepoDir } from '../lib/paths';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
} from './electron-daemon-workspace-metadata-access';
import { markDesktopW5ReadCacheDirty } from './w5-read-cache-server';

export function registerDesktopDaemonWorktreeRepoMembershipRoute(
  track: (pending: Promise<unknown>) => void,
): () => void {
  return registerDaemonWorktreeRepoMembershipRoute(
    createDaemonWorktreeRepoMembershipRoute(
      workspaceMainRouteOptions(
        workspaceMainSession('electron-main:worktree-repo-membership', [
          'core.worktree.write',
        ]),
        track,
      ),
    ),
  );
}

export async function addRepoToWorktreeOnDaemon(
  params: CoreWorktreeRepoAddParams,
  caller: CanopyCallerDescriptor,
): Promise<CoreWorktreeRepoAddResult> {
  try {
    const result = await routeWorktreeRepoAdd(params, caller);
    if (result === null)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'Worktree repository addition is unavailable.',
        retry: { kind: 'never' },
      });
    return result;
  } finally {
    markDesktopW5ReadCacheDirty([
      { kind: 'worktrees', workspaceId: params.workspaceId },
    ]);
  }
}

export async function removeRepoFromWorktreeOnDaemon(
  params: CoreWorktreeRepoRemoveParams,
  caller: CanopyCallerDescriptor | undefined,
): Promise<CoreWorktreeRepoRemoveResult | null> {
  const result = await routeWorktreeRepoRemove(params, caller);
  if (result === null) return null;

  await stopHooksForRepoTarget({
    projectId: params.workspaceId,
    worktreeId: params.worktreeId,
    repoId: params.repoId,
  }).catch(() => {});
  await deletePrTrackingState({
    projectId: params.workspaceId,
    worktreeId: params.worktreeId,
    repoStorageKey: getWorkspaceRepoStorageKey(params.repoId),
  }).catch(() => {});

  if (!result.folderRemoved && result.keptReason) {
    const repoWorktreePath = getWorkspaceWorktreeRepoDir(
      params.workspaceId,
      params.worktreeId,
      params.repoId,
    );
    logMainProcessWarn(
      `[workspaces] Kept ${repoWorktreePath}: ${result.keptReason}, so a remaining member may still use it.`,
    );
  }
  return result;
}
