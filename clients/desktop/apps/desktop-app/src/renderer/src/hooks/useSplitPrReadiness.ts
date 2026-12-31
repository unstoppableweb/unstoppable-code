import { useMemo } from 'react';
import { useGitHubStore, worktreeKey } from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { createDiffStatsKey } from '@/stores/projectsStore.diffStats';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';
import { useSplitPrGatingPreferences } from '@/hooks/useSplitPrPreferences';
import {
  deriveSplitPrEligibilityInputs,
  deriveSplitPrReadiness,
  type SplitPrReadiness,
} from '@/lib/splitPrEligibilityInputs';

export function useSplitPrReadiness(
  projectId: string,
  worktreeId: string,
  isSingleRepo: boolean,
): SplitPrReadiness {
  const key = worktreeKey(projectId, worktreeId);
  const diffStatsKey = createDiffStatsKey(projectId, worktreeId);

  const prStatus = useGitHubStore((state) => state.prStatuses[key]);
  const diffStats = useProjectsStore((state) => state.diffStats[diffStatsKey]);
  const { splitPrEnabled, splitPrThresholdLines } =
    useSplitPrGatingPreferences();
  const uncommittedChanges = useProjectsStore(
    (state) => state.uncommittedChanges[key] ?? false,
  );
  const hasUnpushedCommits = useProjectsStore(
    (state) => state.hasUnpushedCommits[key] ?? false,
  );
  const hasActivePipelines = usePipelineRunsStore(
    (state) =>
      (state.runningExecutionsByWorktree[key]?.size ?? 0) > 0 ||
      (state.pausedExecutionsByWorktree[key]?.size ?? 0) > 0,
  );
  const hasActiveChats = useChatSidebarStore((state) => {
    const worktreeChat = state.worktrees[key];
    if (!worktreeChat) return false;
    return worktreeChat.tabs.some(
      (tab) => tab.status === 'streaming' && !tab.pendingPlanExit,
    );
  });

  return useMemo((): SplitPrReadiness => {
    const eligibilityInputs = deriveSplitPrEligibilityInputs({
      prStatus,
      diffStats:
        diffStats !== undefined
          ? { insertions: diffStats.insertions, deletions: diffStats.deletions }
          : undefined,
      splitPrEnabled,
      thresholdLines: splitPrThresholdLines,
      isSingleRepo,
    });
    const singleRepoPrData =
      prStatus && prStatus.repos.length === 1
        ? (prStatus.repos[0].status ?? undefined)
        : undefined;

    return deriveSplitPrReadiness({
      eligibilityInputs,
      uncommittedChanges,
      hasUnpushedCommits,
      hasConflicts: singleRepoPrData?.hasConflicts === true,
      hasActivePipelines,
      hasActiveChats,
    });
  }, [
    prStatus,
    diffStats,
    splitPrEnabled,
    splitPrThresholdLines,
    isSingleRepo,
    uncommittedChanges,
    hasUnpushedCommits,
    hasActivePipelines,
    hasActiveChats,
  ]);
}
