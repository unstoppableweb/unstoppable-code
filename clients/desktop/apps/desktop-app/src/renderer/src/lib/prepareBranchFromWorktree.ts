import { createDiffStatsKey } from '@/stores/projectsStore.diffStats';
import { useProjectsStore } from '@/stores/projectsStore';
import { useBranchFromStore } from '@/stores/branchFromStore';

export type BranchFromWorktreePreparation =
  | { status: 'ready' }
  | { status: 'cancelled' }
  | { status: 'failed'; retryable: true }
  | { status: 'needs_person' };

export interface PrepareBranchFromWorktreeOptions {
  uncommittedChanges?: 'prompt' | 'leave-in-source' | 'needs-person';
}

async function refreshSourceStatus(
  projectId: string,
  worktreeId: string,
  showFailure: boolean,
): Promise<boolean> {
  const { gitActionFailureRaiser } = await import('@/stores/githubStore');
  const raiseFailure = gitActionFailureRaiser(projectId, worktreeId);
  const refreshed = await useProjectsStore
    .getState()
    .refreshWorktreeDiffStatsVerified(projectId, worktreeId);
  if (!refreshed && showFailure) {
    raiseFailure({
      error:
        "Couldn't verify the source worktree's status. Try branching again.",
    });
  }
  return refreshed;
}

export async function prepareBranchFromWorktree(
  projectId: string,
  worktreeId: string,
  options: PrepareBranchFromWorktreeOptions = {},
): Promise<BranchFromWorktreePreparation> {
  const key = createDiffStatsKey(projectId, worktreeId);
  const refreshed = await refreshSourceStatus(
    projectId,
    worktreeId,
    options.uncommittedChanges !== 'leave-in-source',
  );
  if (!refreshed) return { status: 'failed', retryable: true };
  if (useProjectsStore.getState().uncommittedChanges[key] !== true) {
    return { status: 'ready' };
  }

  if (options.uncommittedChanges === 'leave-in-source') {
    return { status: 'ready' };
  }
  if (options.uncommittedChanges === 'needs-person') {
    return { status: 'needs_person' };
  }

  const choice = await useBranchFromStore
    .getState()
    .requestConfirmation(projectId, worktreeId);
  if (choice === null) return { status: 'cancelled' };
  if (choice === 'do-not-commit') return { status: 'ready' };

  const { useGitHubStore } = await import('@/stores/githubStore');
  const gitHubState = useGitHubStore.getState();
  if (
    gitHubState.splitLockedWorktrees.has(key) ||
    gitHubState.committingAndPushing.has(key) ||
    gitHubState.creatingPr.has(key) ||
    gitHubState.mergingLocalBranches.has(key) ||
    gitHubState.mergingPr.has(key)
  ) {
    return { status: 'failed', retryable: true };
  }
  await useGitHubStore.getState().commitOnly(projectId, worktreeId);

  const refreshedAfterCommit = await refreshSourceStatus(
    projectId,
    worktreeId,
    true,
  );
  if (!refreshedAfterCommit) return { status: 'failed', retryable: true };
  return useProjectsStore.getState().uncommittedChanges[key] !== true
    ? { status: 'ready' }
    : { status: 'failed', retryable: true };
}
