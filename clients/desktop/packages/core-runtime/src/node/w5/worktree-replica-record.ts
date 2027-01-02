import { randomUUID } from 'node:crypto';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import type { WorktreeReplicaState } from '@canopy/protocol/worktree-replica';
import {
  observeReplicaBranch,
  parseWorktreeReplica,
} from './worktree-replica-codec';

export interface LocalReplicaContext {
  authorityId: string;
  targetId: string;
  repoIds: readonly string[];
}

export interface LocalReplicaWorktree {
  uuid: string;
  branchName: string;
  restoredFromFilesOnlyArchiveId?: string;
  includedRepoIds?: readonly string[];
}

export function recordLocalWorktreeReplica(
  workspaceId: string,
  worktree: LocalReplicaWorktree,
  context: LocalReplicaContext,
): WorktreeReplicaState {
  const included = worktree.includedRepoIds;
  const repoIds = [
    WORKSPACE_ROOT_REPO_ID,
    ...context.repoIds.filter(
      (repoId) =>
        repoId !== WORKSPACE_ROOT_REPO_ID &&
        (included === undefined || included.includes(repoId)),
    ),
  ];
  const replica: WorktreeReplicaState = {
    state: 'recorded',
    primarySnapshotRevision: { state: 'unknown' },
    repositories: Array.from(new Set(repoIds)).map((repoId) => ({
      authorityId: context.authorityId,
      workspaceId,
      worktreeId: worktree.uuid,
      repoId,
      targetId: {
        primaryAuthorityId: context.authorityId,
        targetId: context.targetId,
      },
      replicaId: randomUUID(),
      remoteIdentity: { state: 'unknown' },
      branchName:
        repoId === WORKSPACE_ROOT_REPO_ID &&
        !worktree.restoredFromFilesOnlyArchiveId
          ? observeReplicaBranch(worktree.branchName)
          : { state: 'unknown' },
      baseOid: { state: 'unknown' },
      localHeadOid: { state: 'unknown' },
      observedRemoteHeadOid: { state: 'unknown' },
      expectedRemoteHeadOid: { state: 'unknown' },
      syncMode: { state: 'unconfigured' },
      syncState: 'not-yet-observed',
    })),
  };
  return parseWorktreeReplica(replica, workspaceId, worktree.uuid).state ===
    'recorded'
    ? replica
    : { state: 'never-recorded' };
}
