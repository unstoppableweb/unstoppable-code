import { aggregateCheckStatus } from '@canopy/protocol/pull-requests';
import type { WorktreeRowPrStatus } from '@canopy/ui-shared/components';
import type {
  PullRequestSectionCheckDetail,
  PullRequestSectionCheckStatus,
  PullRequestSectionPrState,
  PullRequestSectionReviewStatus,
} from '../activity/PullRequestSectionBody';
import {
  getMultiRepoBranchSyncVisibility,
  getSingleRepoGitAction,
  repoCanMergeLocalBranch,
  repoHasChanges,
  repoIsLocalOnly,
  repoRequiresCommitOnly,
  type BranchSyncAction,
  type PullRequestBranchFacts,
} from './branch-actions';
import {
  PULL_REQUEST_BLOCKED_COPY,
  describeMergeButton,
  getMergeQueueStatusLabel,
  type CreatePrLabelParams,
  type PrMergeRoute,
} from './pull-request-actions-copy';

export interface PullRequestActionsPr {
  readonly number: number;
  readonly url: string | null;
  readonly state: PullRequestSectionPrState;
  readonly checkStatus: PullRequestSectionCheckStatus;
  readonly checkDetails: readonly PullRequestSectionCheckDetail[];
  readonly readyToMerge: boolean;
  readonly inMergeQueue: boolean;
  readonly mergeQueuePosition?: number;
  readonly hasConflicts: boolean;
  readonly reviewThreadsWarning: boolean;
  readonly mergeRoute: PrMergeRoute;
  readonly reviewStatus?: PullRequestSectionReviewStatus;
  readonly tooltip?: WorktreeRowPrStatus;
}

export interface PullRequestActionsRepo {
  readonly repoId: string;
  readonly repoName: string;
  readonly pr: PullRequestActionsPr | null;
}

export interface PullRequestActionsFacts {
  readonly isMultiRepo: boolean;
  readonly repos: readonly PullRequestActionsRepo[] | null;
  readonly worktree: PullRequestBranchFacts;
  readonly repoBranches?: readonly PullRequestBranchFacts[];
  readonly splitPr: { readonly blockedReason?: string } | null;
  readonly agentHelpers: boolean;
}

export interface PullRequestActionsActivity {
  readonly committingAndPushing: boolean;
  readonly activeBranchSyncAction: BranchSyncAction | null;
  readonly commitReviewPending: boolean;
  readonly creatingPr: boolean;
  readonly mergingLocalBranches: boolean;
  readonly mergingPr: boolean;
  readonly mergeChecking: boolean;
  readonly refreshing: boolean;
  readonly mergeRefreshing: boolean;
  readonly cancellationRequested: boolean;
  readonly startingCiFix: boolean;
  readonly startingConflictResolution: boolean;
  readonly mergeCancellable?: boolean;
  readonly createCancellable?: boolean;
}

export const IDLE_PULL_REQUEST_ACTIVITY: PullRequestActionsActivity = {
  committingAndPushing: false,
  activeBranchSyncAction: null,
  commitReviewPending: false,
  creatingPr: false,
  mergingLocalBranches: false,
  mergingPr: false,
  mergeChecking: false,
  refreshing: false,
  mergeRefreshing: false,
  cancellationRequested: false,
  startingCiFix: false,
  startingConflictResolution: false,
};

export interface PullRequestCreatePlan {
  readonly repoIds: readonly string[] | undefined;
  readonly label: CreatePrLabelParams;
}

export interface PullRequestBadgesPlan {
  readonly checkStatus: PullRequestSectionCheckStatus;
  readonly checkDetails: readonly PullRequestSectionCheckDetail[];
  readonly pr: PullRequestActionsPr | null;
  readonly openRepos: readonly PullRequestActionsRepo[];
}

export interface PullRequestActionsPlan {
  readonly badges: PullRequestBadgesPlan | null;
  readonly fixCi: PullRequestBlockable | null;
  readonly branchSync: readonly BranchSyncAction[];
  readonly splitPr: PullRequestBlockable | null;
  readonly localCommit: {
    readonly repoIds: readonly string[] | undefined;
  } | null;
  readonly localMerge: boolean;
  readonly additionalCreatePr: PullRequestCreatePlan | null;
  readonly merge:
    | ({
        readonly via: PrMergeRoute;
        readonly help: string;
        readonly warning: boolean;
        readonly onlyStartsChat: boolean;
      } & PullRequestBlockable)
    | null;
  readonly mergeQueue: { readonly label: string } | null;
  readonly resolveConflicts: PullRequestBlockable | null;
  readonly createPr: PullRequestCreatePlan | null;
}

export interface PullRequestBlockable {
  readonly blockedReason?: string;
}

function mergeBlockedReason(
  pr: PullRequestActionsPr | null,
  clean: boolean,
  busy: boolean,
): string {
  if (!clean) return PULL_REQUEST_BLOCKED_COPY.mergeLocalChanges;
  if (busy) return PULL_REQUEST_BLOCKED_COPY.busy;
  if (pr === null) return PULL_REQUEST_BLOCKED_COPY.mergeNotReady;
  if (pr.state === 'draft') return PULL_REQUEST_BLOCKED_COPY.mergeDraft;
  if (pr.hasConflicts) return PULL_REQUEST_BLOCKED_COPY.mergeConflicts;
  if (pr.checkStatus === 'failing') {
    return PULL_REQUEST_BLOCKED_COPY.mergeChecksFailing;
  }
  if (pr.checkStatus === 'pending') {
    return PULL_REQUEST_BLOCKED_COPY.mergeChecksPending;
  }
  if (
    pr.reviewStatus === 'changes_requested' ||
    pr.reviewStatus === 'pending'
  ) {
    return PULL_REQUEST_BLOCKED_COPY.mergeReview;
  }
  return PULL_REQUEST_BLOCKED_COPY.mergeNotReady;
}

function hasOpenPr(repo: PullRequestActionsRepo): boolean {
  return repo.pr?.state === 'open' || repo.pr?.state === 'draft';
}

function scopedBranches(
  repoBranches: readonly PullRequestBranchFacts[] | undefined,
  repoIds: readonly string[],
): readonly PullRequestBranchFacts[] | undefined {
  if (repoIds.length === 0) return undefined;
  const ids = new Set(repoIds);
  return repoBranches?.filter((branch) => ids.has(branch.repoId));
}

function branchOf(
  facts: PullRequestActionsFacts,
  repoId: string,
): PullRequestBranchFacts | undefined {
  return facts.repoBranches?.find((branch) => branch.repoId === repoId);
}

export function planPullRequestActions(
  facts: PullRequestActionsFacts,
  activity: PullRequestActionsActivity,
): PullRequestActionsPlan {
  const { isMultiRepo, worktree, repoBranches } = facts;
  const repos = facts.repos ?? [];
  const hasSnapshot = facts.repos !== null;
  const withPr = repos.filter((repo) => repo.pr !== null);
  const hasPr = withPr.length > 0;
  const openRepos = repos.filter(hasOpenPr);
  const anyOpenPr = openRepos.length > 0;
  const uncommitted = worktree.hasUncommittedChanges === true;
  const unpushed = worktree.hasUnpushedCommits === true;

  const badgeRepos = isMultiRepo ? openRepos : withPr;
  const checkDetails = badgeRepos.flatMap(
    (repo) => repo.pr?.checkDetails ?? [],
  );
  const checkStatus = aggregateCheckStatus(
    badgeRepos
      .map((repo) => repo.pr?.checkStatus)
      .filter((s): s is PullRequestSectionCheckStatus => s != null),
  );
  const badges: PullRequestBadgesPlan | null = !hasPr
    ? null
    : isMultiRepo
      ? openRepos.length > 0
        ? { checkStatus, checkDetails, pr: null, openRepos }
        : null
      : { checkStatus, checkDetails, pr: withPr[0]?.pr ?? null, openRepos: [] };
  const openDetails = openRepos.flatMap((repo) => repo.pr?.checkDetails ?? []);
  const ciSettledFailed =
    badges !== null &&
    openDetails.some((detail) => detail.status === 'failing') &&
    !openDetails.some((detail) => detail.status === 'pending');
  const fixCi: PullRequestBlockable | null = !ciSettledFailed
    ? null
    : facts.agentHelpers
      ? {}
      : { blockedReason: PULL_REQUEST_BLOCKED_COPY.fixUnavailable };

  const multiActions = getMultiRepoBranchSyncVisibility(
    repoBranches,
    openRepos.map((repo) => repo.repoId),
  );
  const multiPull = getMultiRepoBranchSyncVisibility(repoBranches);
  const singleAction = getSingleRepoGitAction({
    hasOpenPr: anyOpenPr,
    hasAnyChanges: worktree.commitsAhead === true || uncommitted || unpushed,
    hasRemoteTracking: worktree.hasRemoteTrackingBranch === true,
    hasOriginRemote: worktree.hasOriginRemote,
    hasUncommittedChanges: uncommitted,
    hasUnpushedCommits: unpushed,
    hasUnpulledCommits: worktree.hasUnpulledCommits === true,
    commitsAhead: worktree.commitsAhead,
    baseBranchExistsLocally: worktree.baseBranchExistsLocally,
  });
  const running = activity.committingAndPushing;
  const active = activity.activeBranchSyncAction;
  const branchSync: BranchSyncAction[] = [];
  if (
    running
      ? active === 'commit-and-push'
      : anyOpenPr &&
        (isMultiRepo
          ? multiActions.showCommitAndPush
          : singleAction === 'commit-and-push')
  ) {
    branchSync.push('commit-and-push');
  }
  if (
    running
      ? active === 'pull-commit-and-push'
      : anyOpenPr &&
        (isMultiRepo
          ? multiActions.showPullCommitAndPush
          : singleAction === 'pull-commit-and-push')
  ) {
    branchSync.push('pull-commit-and-push');
  }
  if (
    running
      ? active === 'push'
      : anyOpenPr &&
        (isMultiRepo ? multiActions.showPush : singleAction === 'push')
  ) {
    branchSync.push('push');
  }
  if (
    running
      ? active === 'pull'
      : isMultiRepo
        ? multiPull.showPull
        : singleAction === 'pull'
  ) {
    branchSync.push('pull');
  }

  const localCommitRepoIds = isMultiRepo
    ? (repoBranches
        ?.filter((branch) => repoRequiresCommitOnly(branch))
        .map((branch) => branch.repoId) ?? [])
    : repoRequiresCommitOnly(worktree)
      ? [worktree.repoId]
      : [];
  const localCommit =
    localCommitRepoIds.length > 0 || (running && active === 'commit')
      ? { repoIds: isMultiRepo ? localCommitRepoIds : undefined }
      : null;
  const localMerge = isMultiRepo
    ? (repoBranches?.some((branch) => repoCanMergeLocalBranch(branch)) ?? false)
    : repoCanMergeLocalBranch(worktree);

  const busy =
    activity.committingAndPushing ||
    activity.mergingLocalBranches ||
    activity.mergingPr;
  const readyForPr =
    hasSnapshot && !hasPr && isMultiRepo
      ? repos.filter((repo) => {
          const branch = branchOf(facts, repo.repoId);
          return !repoIsLocalOnly(branch) && repoHasChanges(branch);
        })
      : [];
  const showCreatePr =
    (activity.creatingPr && (!isMultiRepo || !hasPr)) ||
    (hasSnapshot
      ? isMultiRepo
        ? !hasPr && readyForPr.length > 0
        : !hasPr
          ? singleAction === 'create-pr'
          : !running && singleAction === 'create-pr'
      : false);
  const readyIds = readyForPr.map((repo) => repo.repoId);
  const createPr: PullRequestCreatePlan | null =
    showCreatePr && !busy
      ? {
          repoIds: isMultiRepo ? readyIds : undefined,
          label: {
            isMultiRepo,
            uncommittedChanges: uncommitted,
            hasUnpushedCommits: unpushed,
            ...(isMultiRepo
              ? { repoBranches: scopedBranches(repoBranches, readyIds) }
              : repoBranches === undefined
                ? {}
                : { repoBranches }),
            repoCount: readyForPr.length,
          },
        }
      : null;
  const needingPr =
    hasPr && isMultiRepo
      ? repos.filter((repo) => {
          if (hasOpenPr(repo)) return false;
          const branch = branchOf(facts, repo.repoId);
          return !repoIsLocalOnly(branch) && repoHasChanges(branch);
        })
      : [];
  const needingIds = needingPr.map((repo) => repo.repoId);
  const additionalCreatePr: PullRequestCreatePlan | null =
    (needingPr.length > 0 || (activity.creatingPr && isMultiRepo && hasPr)) &&
    !busy
      ? {
          repoIds: needingIds,
          label: {
            isMultiRepo: true,
            uncommittedChanges: uncommitted,
            hasUnpushedCommits: unpushed,
            repoBranches: scopedBranches(repoBranches, needingIds),
            repoCount: needingPr.length,
          },
        }
      : null;

  const cleanForMerge =
    isMultiRepo && repoBranches
      ? repoBranches.every(
          (branch) =>
            branch.hasUncommittedChanges !== true &&
            branch.hasUnpushedCommits !== true,
        )
      : !uncommitted && !unpushed;
  const mergeable = openRepos.filter((repo) => repo.pr?.readyToMerge === true);
  const queued = openRepos.filter((repo) => repo.pr?.inMergeQueue === true);
  const conflicting = openRepos.filter(
    (repo) => repo.pr?.hasConflicts === true,
  );
  const warning = mergeable.some(
    (repo) => repo.pr?.state === 'open' && repo.pr.reviewThreadsWarning,
  );
  const presentation = describeMergeButton({
    routes: mergeable.map((repo) => repo.pr?.mergeRoute ?? 'direct'),
    warning,
  });
  const showMerge =
    activity.mergingPr || (mergeable.length > 0 && cleanForMerge && !busy);
  const onlyStartsChat =
    openRepos.length > 0 &&
    openRepos.every((repo) => repo.pr?.mergeRoute === 'chat');
  const mergeQueue =
    !showMerge &&
    queued.length > 0 &&
    queued.length === openRepos.length &&
    conflicting.length === 0
      ? {
          label: getMergeQueueStatusLabel(
            queued.length === 1 ? queued[0]?.pr?.mergeQueuePosition : undefined,
          ),
        }
      : null;

  const waiting =
    openRepos.find((repo) => repo.pr?.readyToMerge !== true) ?? openRepos[0];
  const merge = showMerge
    ? {
        via: presentation.via,
        help: presentation.help,
        warning,
        onlyStartsChat,
      }
    : openRepos.length > 0 && mergeQueue === null
      ? {
          via: waiting?.pr?.mergeRoute ?? 'direct',
          help: mergeBlockedReason(waiting?.pr ?? null, cleanForMerge, busy),
          warning: false,
          onlyStartsChat,
          blockedReason: mergeBlockedReason(
            waiting?.pr ?? null,
            cleanForMerge,
            busy,
          ),
        }
      : null;
  const resolveConflicts: PullRequestBlockable | null =
    conflicting.length === 0
      ? null
      : !facts.agentHelpers
        ? { blockedReason: PULL_REQUEST_BLOCKED_COPY.resolveUnavailable }
        : !cleanForMerge
          ? { blockedReason: PULL_REQUEST_BLOCKED_COPY.resolveLocalChanges }
          : busy
            ? { blockedReason: PULL_REQUEST_BLOCKED_COPY.busy }
            : {};

  return {
    badges,
    fixCi,
    branchSync,
    splitPr: facts.splitPr,
    localCommit,
    localMerge,
    additionalCreatePr,
    merge,
    mergeQueue,
    resolveConflicts,
    createPr,
  };
}
