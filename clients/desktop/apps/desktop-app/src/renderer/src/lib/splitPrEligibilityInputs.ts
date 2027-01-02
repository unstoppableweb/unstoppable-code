import {
  isSplitPrEligible,
  useGitHubStore,
  worktreeKey,
} from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { createDiffStatsKey } from '@/stores/projectsStore.diffStats';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import { useChatStore } from '@/stores/chatStore';
import { useSplitPrPreferencesStore } from '@/hooks/useSplitPrPreferences';
import type {
  SplitPrBlocker,
  WorktreePrStatus,
} from '@canopy/desktop-shared/types/github';

export type SplitPrEligibilityInputs = Parameters<typeof isSplitPrEligible>[0];

export function deriveSplitPrEligibilityInputs(args: {
  prStatus: WorktreePrStatus | null | undefined;
  diffStats: { insertions: number; deletions: number } | undefined;
  splitPrEnabled: boolean;
  thresholdLines: number;
  isSingleRepo: boolean;
}): SplitPrEligibilityInputs {
  const { prStatus, diffStats, splitPrEnabled, thresholdLines, isSingleRepo } =
    args;
  const singleRepoPrData =
    prStatus && prStatus.repos.length === 1
      ? (prStatus.repos[0].status ?? undefined)
      : undefined;

  return {
    prState: singleRepoPrData?.state,
    prAdditions: singleRepoPrData?.additions,
    prDeletions: singleRepoPrData?.deletions,
    diffStats,
    splitPrEnabled,
    thresholdLines,
    isSingleRepo,
  };
}

export function gatherSplitPrEligibilityInputs(
  projectId: string,
  worktreeId: string,
  isSingleRepo: boolean,
  stores: {
    getPrStatus: (
      projectId: string,
      worktreeId: string,
    ) => WorktreePrStatus | null | undefined;
    getDiffStats: (
      projectId: string,
      worktreeId: string,
    ) => { insertions: number; deletions: number } | undefined;
    getGatingPreferences: () => {
      splitPrEnabled: boolean;
      splitPrThresholdLines: number;
    };
  },
): SplitPrEligibilityInputs {
  const { splitPrEnabled, splitPrThresholdLines } =
    stores.getGatingPreferences();
  return deriveSplitPrEligibilityInputs({
    prStatus: stores.getPrStatus(projectId, worktreeId),
    diffStats: stores.getDiffStats(projectId, worktreeId),
    splitPrEnabled,
    thresholdLines: splitPrThresholdLines,
    isSingleRepo,
  });
}

export function splitPrLineCount(
  inputs: Pick<
    SplitPrEligibilityInputs,
    'prAdditions' | 'prDeletions' | 'diffStats'
  >,
): number | undefined {
  if (inputs.prAdditions !== undefined && inputs.prDeletions !== undefined) {
    return inputs.prAdditions + inputs.prDeletions;
  }
  if (inputs.diffStats !== undefined) {
    return inputs.diffStats.insertions + inputs.diffStats.deletions;
  }
  return undefined;
}

export type { SplitPrBlocker } from '@canopy/desktop-shared/types/github';
export { SPLIT_PR_BLOCKER_COPY } from '@canopy/desktop-shared/types/github';

export interface SplitPrReadiness {
  eligible: boolean;
  blockers: SplitPrBlocker[];
}

export function deriveSplitPrReadiness(args: {
  eligibilityInputs: SplitPrEligibilityInputs;
  uncommittedChanges: boolean;
  hasUnpushedCommits: boolean;
  hasConflicts: boolean;
  hasActivePipelines: boolean;
  hasActiveChats: boolean;
}): SplitPrReadiness {
  const {
    eligibilityInputs,
    uncommittedChanges,
    hasUnpushedCommits,
    hasConflicts,
    hasActivePipelines,
    hasActiveChats,
  } = args;

  const eligible = isSplitPrEligible(eligibilityInputs);
  if (!eligible) {
    return { eligible: false, blockers: [] };
  }

  const blockers: SplitPrBlocker[] = [];
  if (uncommittedChanges) {
    blockers.push('uncommitted_changes');
  }
  if (hasUnpushedCommits) {
    blockers.push('unpushed_commits');
  }
  if (hasConflicts) {
    blockers.push('merge_conflicts');
  }
  if (hasActivePipelines) {
    blockers.push('active_pipelines');
  }
  if (hasActiveChats) {
    blockers.push('active_chats');
  }

  return { eligible: true, blockers };
}

export function gatherSplitPrReadinessInputs(
  projectId: string,
  worktreeId: string,
  isSingleRepo: boolean,
  stores: {
    getPrStatus: (
      projectId: string,
      worktreeId: string,
    ) => WorktreePrStatus | null | undefined;
    getDiffStats: (
      projectId: string,
      worktreeId: string,
    ) => { insertions: number; deletions: number } | undefined;
    getGatingPreferences: () => {
      splitPrEnabled: boolean;
      splitPrThresholdLines: number;
    };
    getUncommittedChanges: (projectId: string, worktreeId: string) => boolean;
    getHasUnpushedCommits: (projectId: string, worktreeId: string) => boolean;
    getHasActivePipelines: (projectId: string, worktreeId: string) => boolean;
    getHasActiveChats: (projectId: string, worktreeId: string) => boolean;
  },
): SplitPrReadiness {
  const prStatus = stores.getPrStatus(projectId, worktreeId);
  const singleRepoPrData =
    prStatus && prStatus.repos.length === 1
      ? (prStatus.repos[0].status ?? undefined)
      : undefined;

  const eligibilityInputs = gatherSplitPrEligibilityInputs(
    projectId,
    worktreeId,
    isSingleRepo,
    stores,
  );

  return deriveSplitPrReadiness({
    eligibilityInputs,
    uncommittedChanges: stores.getUncommittedChanges(projectId, worktreeId),
    hasUnpushedCommits: stores.getHasUnpushedCommits(projectId, worktreeId),
    hasConflicts: singleRepoPrData?.hasConflicts === true,
    hasActivePipelines: stores.getHasActivePipelines(projectId, worktreeId),
    hasActiveChats: stores.getHasActiveChats(projectId, worktreeId),
  });
}

export const splitPrReadinessStoreAccessors: Parameters<
  typeof gatherSplitPrReadinessInputs
>[3] = {
  getPrStatus: (projectId, worktreeId) =>
    useGitHubStore.getState().prStatuses[worktreeKey(projectId, worktreeId)],
  getDiffStats: (projectId, worktreeId) =>
    useProjectsStore.getState().diffStats[
      createDiffStatsKey(projectId, worktreeId)
    ],
  getGatingPreferences: () => {
    const { splitPrEnabled, splitPrThresholdLines } =
      useSplitPrPreferencesStore.getState();
    return { splitPrEnabled, splitPrThresholdLines };
  },
  getUncommittedChanges: (projectId, worktreeId) =>
    useProjectsStore.getState().uncommittedChanges[
      worktreeKey(projectId, worktreeId)
    ] ?? false,
  getHasUnpushedCommits: (projectId, worktreeId) =>
    useProjectsStore.getState().hasUnpushedCommits[
      worktreeKey(projectId, worktreeId)
    ] ?? false,
  getHasActivePipelines: (projectId, worktreeId) => {
    const key = worktreeKey(projectId, worktreeId);
    const pipelines = usePipelineRunsStore.getState();
    return (
      (pipelines.runningExecutionsByWorktree[key]?.size ?? 0) > 0 ||
      (pipelines.pausedExecutionsByWorktree[key]?.size ?? 0) > 0
    );
  },
  getHasActiveChats: (projectId, worktreeId) => {
    const key = worktreeKey(projectId, worktreeId);
    const worktreeChat = useChatStore.getState().worktreeChats[key];
    if (!worktreeChat) return false;
    return worktreeChat.tabs.some(
      (tab) => tab.status === 'streaming' && !tab.pendingPlanExit,
    );
  },
};
