import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import type { WorktreePrStatus } from '@canopy/desktop-shared/types/github';
import { IdentifierValidationError, validateId } from './validation';
import {
  applyWorktreeListDecision,
  applyWorktreeRowDecision,
} from './worktree-record-decision-port';
import type {
  WorktreeBaseRetargetOutcome,
  WorktreeGitRowDecision,
  WorktreeMergedBaseRetargetDecision,
} from './worktree-record-decisions';
import {
  WorktreeRecordRefusedError,
  type WorktreeRecordOutcome,
} from './worktree-repair';

export { areEquivalentPrStatuses } from './worktree-record-decision-apply';
export type { WorktreeBaseRetargetOutcome } from './worktree-record-decisions';

export type WorktreeRowGitObservation = WorktreeRowTarget &
  (
    | {
        kind: 'branch';
        repoId?: string;
        branchName: string;
      }
    | { kind: 'pr-status'; status: WorktreePrStatus | null }
    | { kind: 'split-child-grouping' }
    | {
        kind: 'split-original-retarget';
        branchName: string;
        trackedBaseBranch: string;
      }
  );

export interface WorktreeBaseRetargetObservation {
  kind: 'merged-base-retarget';
  workspaceId: string;
  repoIds: ReadonlyArray<string | null>;
  mergedBranchName: string;
  mergedIntoBranchName: string;
  mergedWorktreeId?: string;
}

export type WorktreeGitObservation =
  | WorktreeRowGitObservation
  | WorktreeBaseRetargetObservation;

interface WorktreeRowTarget {
  workspaceId: string;
  worktreeId: string;
}

function refuseInvalid(message: string): never {
  throw new WorktreeRecordRefusedError('invalid-request', message);
}

function admitId(value: unknown, label: string): void {
  try {
    validateId(value, label);
  } catch (error) {
    if (error instanceof IdentifierValidationError) {
      refuseInvalid(error.message);
    }
    throw error;
  }
}

function admitRepoId(value: unknown, label: string): void {
  if (value !== WORKSPACE_ROOT_REPO_ID) admitId(value, label);
}

function admitBranchName(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    refuseInvalid(`A Git observation needs a ${label}`);
  }
  return value.trim();
}

function isPrStatus(value: unknown): value is WorktreePrStatus | null {
  if (value === null) return true;
  return (
    typeof value === 'object' && 'repos' in value && Array.isArray(value.repos)
  );
}

export async function observeWorktreeGit(
  observation: WorktreeRowGitObservation,
): Promise<WorktreeRecordOutcome>;
export async function observeWorktreeGit(
  observation: WorktreeBaseRetargetObservation,
): Promise<WorktreeBaseRetargetOutcome>;
export async function observeWorktreeGit(
  observation: WorktreeGitObservation,
): Promise<WorktreeRecordOutcome | WorktreeBaseRetargetOutcome> {
  if (observation.kind === 'merged-base-retarget') {
    return applyWorktreeListDecision(
      observation.workspaceId,
      admitBaseRetarget(observation),
    );
  }
  admitId(observation.workspaceId, 'workspaceId');
  admitId(observation.worktreeId, 'worktreeId');
  return applyWorktreeRowDecision(
    {
      workspaceId: observation.workspaceId,
      worktreeId: observation.worktreeId,
    },
    rowDecision(observation),
  );
}

function rowDecision(
  observation: WorktreeRowGitObservation,
): WorktreeGitRowDecision {
  switch (observation.kind) {
    case 'branch': {
      const branchName = admitBranchName(observation.branchName, 'branch name');
      if (observation.repoId !== undefined) {
        admitRepoId(observation.repoId, 'repoId');
      }
      return {
        kind: 'git.branch',
        branchName,
        updatesSidebarBranch:
          !observation.repoId || observation.repoId === WORKSPACE_ROOT_REPO_ID,
      };
    }
    case 'pr-status': {
      const { status } = observation;
      if (!isPrStatus(status)) refuseInvalid('Invalid pull request status');
      return { kind: 'git.pr-status', status };
    }
    case 'split-child-grouping':
      return { kind: 'git.split-child-grouping' };
    case 'split-original-retarget':
      return {
        kind: 'git.split-original-retarget',
        branchName: admitBranchName(observation.branchName, 'branch name'),
        trackedBaseBranch: admitBranchName(
          observation.trackedBaseBranch,
          'base branch',
        ),
      };
    default:
      return refuseInvalid('Unknown Git observation');
  }
}

function admitBaseRetarget(
  observation: WorktreeBaseRetargetObservation,
): WorktreeMergedBaseRetargetDecision {
  const { workspaceId, mergedWorktreeId } = observation;
  admitId(workspaceId, 'workspaceId');
  if (mergedWorktreeId !== undefined) {
    admitId(mergedWorktreeId, 'mergedWorktreeId');
  }
  const repoIds = observation.repoIds.map((repoId, index) => {
    if (repoId !== null) admitRepoId(repoId, `repoIds[${index}]`);
    return repoId;
  });
  const mergedBranchName = admitBranchName(
    observation.mergedBranchName,
    'merged branch name',
  );
  const mergedIntoBranchName = admitBranchName(
    observation.mergedIntoBranchName,
    'merged-into branch name',
  );
  return {
    kind: 'git.merged-base-retarget',
    repoIds,
    mergedBranchName,
    mergedIntoBranchName,
    ...(mergedWorktreeId !== undefined ? { mergedWorktreeId } : {}),
  };
}
