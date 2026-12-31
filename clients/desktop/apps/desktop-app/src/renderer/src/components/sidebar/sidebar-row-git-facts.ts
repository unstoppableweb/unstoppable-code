import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { RepoBranchInfo, SidebarItem } from '@canopy/desktop-shared/types';
import { deriveSplitPrEligibilityInputs } from '@/lib/splitPrEligibilityInputs';
import { isSplitPrEligible, useGitHubStore } from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { createDiffStatsKey } from '@/stores/projectsStore.diffStats';

type ProjectGitState = Pick<
  ReturnType<typeof useProjectsStore.getState>,
  | 'projects'
  | 'diffStats'
  | 'uncommittedChanges'
  | 'commitsAhead'
  | 'hasUnpushedCommits'
>;

type PrStatuses = ReturnType<typeof useGitHubStore.getState>['prStatuses'];

interface SplitPrGating {
  readonly splitPrEnabled: boolean;
  readonly splitPrThresholdLines: number;
}

function rowGitFacts(
  git: ProjectGitState,
  prStatuses: PrStatuses,
  gating: SplitPrGating,
  project: SidebarItem,
  worktreeId: string,
): string {
  const key = createDiffStatsKey(project.id, worktreeId);
  const stats = git.diffStats[key];
  const uncommitted = git.uncommittedChanges[key] === true;
  const unpushed = git.hasUnpushedCommits[key] === true;
  const hasWork =
    uncommitted ||
    unpushed ||
    git.commitsAhead[key] === true ||
    (stats !== undefined && stats.insertions + stats.deletions !== 0);
  const work = hasWork ? 'work' : stats === undefined ? 'unknown' : 'clean';
  const prStatus = prStatuses[key];
  const splitEligible = isSplitPrEligible(
    deriveSplitPrEligibilityInputs({
      prStatus,
      diffStats: stats,
      splitPrEnabled: gating.splitPrEnabled,
      thresholdLines: gating.splitPrThresholdLines,
      isSingleRepo: project.type === 'single-repo',
    }),
  );
  if (!splitEligible) return work;
  const hasConflicts = prStatus?.repos[0].status?.hasConflicts === true;
  return `${work}:split:${uncommitted}:${unpushed}:${hasConflicts}`;
}

function createSidebarRowGitFactsReader(
  gating: SplitPrGating,
): (git: ProjectGitState, prStatuses: PrStatuses) => string {
  let last:
    | { git: ProjectGitState; prStatuses: PrStatuses; facts: string }
    | undefined;
  return (git, prStatuses) => {
    if (
      last !== undefined &&
      last.prStatuses === prStatuses &&
      last.git.projects === git.projects &&
      last.git.diffStats === git.diffStats &&
      last.git.uncommittedChanges === git.uncommittedChanges &&
      last.git.commitsAhead === git.commitsAhead &&
      last.git.hasUnpushedCommits === git.hasUnpushedCommits
    )
      return last.facts;
    const facts = git.projects
      .flatMap((project) =>
        project.type === 'cowork'
          ? []
          : project.worktrees.map(
              (worktree) =>
                `${project.id}/${worktree.uuid}=${rowGitFacts(git, prStatuses, gating, project, worktree.uuid)}`,
            ),
      )
      .join('\n');
    last = { git, prStatuses, facts };
    return facts;
  };
}

export function useSidebarRowGitFacts({
  splitPrEnabled,
  splitPrThresholdLines,
}: SplitPrGating): void {
  const read = useMemo(
    () =>
      createSidebarRowGitFactsReader({ splitPrEnabled, splitPrThresholdLines }),
    [splitPrEnabled, splitPrThresholdLines],
  );
  useProjectsStore((state) =>
    read(state, useGitHubStore.getState().prStatuses),
  );
  useGitHubStore((state) =>
    read(useProjectsStore.getState(), state.prStatuses),
  );
}

export function useRemovalDialogGitState(open: boolean): void {
  useProjectsStore(
    useShallow((state) =>
      open
        ? [
            state.diffStats,
            state.uncommittedChanges,
            state.commitsAhead,
            state.hasUnpushedCommits,
          ]
        : [],
    ),
  );
}

interface WorktreeBranchFacts {
  readonly repoBranches: RepoBranchInfo[] | undefined;
  readonly hasBranchBeenPushed: boolean | undefined;
  readonly baseBranchExistsLocally: boolean | undefined;
  readonly baseBranchExistsInRemote: boolean | undefined;
}

export function useWorktreeBranchFacts(
  worktreeKey: string | null,
): WorktreeBranchFacts | null {
  return useProjectsStore(
    useShallow((state) =>
      worktreeKey === null
        ? null
        : {
            repoBranches: state.repoBranches[worktreeKey],
            hasBranchBeenPushed: state.hasBranchBeenPushed[worktreeKey],
            baseBranchExistsLocally: state.baseBranchExistsLocally[worktreeKey],
            baseBranchExistsInRemote:
              state.baseBranchExistsInRemote[worktreeKey],
          },
    ),
  );
}
