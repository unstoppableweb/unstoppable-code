import { useShallow } from 'zustand/shallow';
import type { WorktreeSplitStatus } from '@canopy/ui-shared/components';
import { buildSplitRunningStatusLine } from '@/lib/split-progress';
import { useGitHubStore, worktreeKey } from '@/stores/githubStore';

export interface WorktreeSplitRowFacts {
  readonly splitLocked: boolean;
  readonly sessionOpen: boolean;
  readonly planning: boolean;
  readonly splitting: boolean;
  readonly planPresent: boolean;
  readonly completed: boolean;
  readonly runningLine: string | null;
}

export interface WorktreeSplitRowStatus {
  readonly splitStatus: WorktreeSplitStatus | undefined;
  readonly splitStatusMessage: string | undefined;
}

export function deriveWorktreeSplitRowStatus(
  facts: WorktreeSplitRowFacts,
): WorktreeSplitRowStatus {
  if (!facts.splitLocked && !facts.sessionOpen) {
    return { splitStatus: undefined, splitStatusMessage: undefined };
  }
  const splitStatus: WorktreeSplitStatus = facts.completed
    ? 'done'
    : facts.planning || facts.splitting
      ? 'active'
      : facts.planPresent
        ? 'review'
        : 'active';
  const splitStatusMessage =
    splitStatus === 'done'
      ? 'All child PRs created'
      : splitStatus === 'review'
        ? 'Waiting for your plan approval'
        : facts.planning
          ? 'Analyzing the PR diff'
          : (facts.runningLine ?? 'Preparing the split');
  return { splitStatus, splitStatusMessage };
}

export function useWorktreeSplitRowFacts(
  projectId: string,
  worktreeId: string,
): WorktreeSplitRowFacts {
  return useGitHubStore(
    useShallow((state): WorktreeSplitRowFacts => {
      const key = worktreeKey(projectId, worktreeId);
      return {
        splitLocked: state.splitLockedWorktrees.has(key),
        sessionOpen: state.splitWorkflowSessions.has(key),
        planning: state.planningSplitPr.has(key),
        splitting: state.splittingPr.has(key),
        planPresent: state.splitPrPlans[key] !== undefined,
        completed: state.splitPrResults[key]?.status === 'completed',
        runningLine: buildSplitRunningStatusLine(
          state.splitPrProgress[key] ?? [],
        ),
      };
    }),
  );
}
