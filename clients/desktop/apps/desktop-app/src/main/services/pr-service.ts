import type {
  CheckDetail,
  RemoteControlPrRefreshPayload,
  RemoteControlPullRequestCheckDetail,
  RemoteControlPullRequestRepo,
  RemoteControlPullRequestRepoStatus,
  RemoteControlPullRequestState,
} from '@canopy/desktop-shared/types';
import type {
  PrStatusData,
  RepoPrStatus,
  WorktreePrStatus,
} from '@canopy/desktop-shared/types/github';
import { isPrReadyToMerge } from '@canopy/desktop-shared/types/github';
import {
  clearStalePrCreationProgress,
  getPrCreationProgress,
} from './pr-creation-progress';
import { getPrMergeProgressFeed } from './pr-merge-progress';
import { guardBotEntry } from '../bots/bot-entry-guard';
import { readWorktreePrStatusFromDaemon } from '../lib/daemon-pr-worktree-status';
import { validateId } from '../lib/validation';

function toRemoteControlReviewStatus(
  status: 'approved' | 'changes_requested' | 'pending' | 'none' | undefined,
): 'approved' | 'changes-requested' | 'pending' | 'none' | undefined {
  if (status === 'approved') return 'approved';
  if (status === 'changes_requested') return 'changes-requested';
  if (status === 'pending') return 'pending';
  if (status === 'none') return 'none';
  return undefined;
}

function toRemoteControlCheckDetails(
  details: CheckDetail[] | undefined,
): RemoteControlPullRequestCheckDetail[] | undefined {
  if (!details || details.length === 0) return undefined;
  const mapped: RemoteControlPullRequestCheckDetail[] = [];
  for (const check of details) {
    let status: RemoteControlPullRequestCheckDetail['status'] | null = null;
    if (check.status === 'passing') status = 'success';
    else if (check.status === 'failing') status = 'failure';
    else if (check.status === 'pending') status = 'pending';
    else if (check.status === 'neutral') status = 'neutral';
    if (status !== null) {
      mapped.push({
        name: check.name,
        status,
        ...(check.executionState === undefined
          ? {}
          : { executionState: check.executionState }),
        detailsUrl: check.detailsUrl,
      });
    }
  }
  return mapped.length > 0 ? mapped : undefined;
}

function toRemoteControlRepoStatus(
  status: PrStatusData,
): RemoteControlPullRequestRepoStatus {
  return {
    number: status.prNumber,
    additions: status.additions,
    deletions: status.deletions,
    relatedPullRequests: status.relatedPullRequests,
    url: status.prUrl,
    state: status.state,
    baseRefName: status.baseRefName,
    title: status.title,
    checkStatus: status.checkStatus,
    checkDetails: toRemoteControlCheckDetails(status.checkDetails),
    reviewStatus: toRemoteControlReviewStatus(status.reviewStatus),
    labels: status.labels,
    hasConflicts: status.hasConflicts,
    commentCount: status.commentCount,
    unresolvedReviewThreadCount: status.unresolvedReviewThreadCount,
    updatedAt: status.updatedAt,
    mergeReady: isPrReadyToMerge(status),
  };
}

function toRemoteControlRepo(repo: RepoPrStatus): RemoteControlPullRequestRepo {
  return {
    repoId: repo.repoId,
    repoName: repo.repoName,
    status: repo.status ? toRemoteControlRepoStatus(repo.status) : null,
    ...(repo.prLookupAvailable !== undefined
      ? { prLookupAvailable: repo.prLookupAvailable }
      : {}),
  };
}

export async function refreshPullRequestState(
  request: RemoteControlPrRefreshPayload,
): Promise<RemoteControlPullRequestState> {
  validateId(request.workspaceLocalId, 'workspaceLocalId');
  validateId(request.worktreeLocalId, 'worktreeLocalId');
  await guardBotEntry(request.workspaceLocalId);
  const status = await readWorktreePrStatusFromDaemon(
    request.workspaceLocalId,
    request.worktreeLocalId,
  );
  return buildRemoteControlPrState(request, status);
}

function buildRemoteControlPrState(
  request: RemoteControlPrRefreshPayload,
  status: WorktreePrStatus | null,
): RemoteControlPullRequestState {
  const first = status?.repos[0]?.status;
  const state: RemoteControlPullRequestState = {
    workspaceLocalId: request.workspaceLocalId,
    worktreeLocalId: request.worktreeLocalId,
    number: first?.prNumber ?? null,
    additions: first?.additions,
    deletions: first?.deletions,
    relatedPullRequests: first?.relatedPullRequests,
    url: first?.prUrl ?? null,
    state: first?.state,
    baseBranch: first?.baseRefName,
    title: first?.title,
    checkStatus: first?.checkStatus,
    checkDetails: toRemoteControlCheckDetails(first?.checkDetails),
    reviewStatus: toRemoteControlReviewStatus(first?.reviewStatus),
    hasConflicts: first?.hasConflicts,
    commentCount: first?.commentCount,
    updatedAt: first?.updatedAt,
    labels: first?.labels,
    mergeReady: first ? isPrReadyToMerge(first) : undefined,
    repos: status?.repos.map(toRemoteControlRepo),
  };
  const clearedCreationProgress = clearStalePrCreationProgress(
    request.workspaceLocalId,
    request.worktreeLocalId,
    state,
  );
  const creationProgress = getPrCreationProgress(
    request.workspaceLocalId,
    request.worktreeLocalId,
  );
  if (creationProgress !== undefined) {
    state.creationProgress = creationProgress;
  } else if (clearedCreationProgress) {
    state.creationProgress = null;
  }
  const mergeProgress = getPrMergeProgressFeed(
    request.workspaceLocalId,
    request.worktreeLocalId,
  );
  if (mergeProgress !== undefined) {
    state.mergeProgress = mergeProgress;
  }
  return state;
}
