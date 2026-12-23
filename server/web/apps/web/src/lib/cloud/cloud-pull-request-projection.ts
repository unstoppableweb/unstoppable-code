// ---------------------------------------------------------------------------
// GitHub pull request data → the shared `RemoteControlPrStatus` (REG-3025). Pure.
//
// Mirrors the desktop's mapping (`apps/desktop-app/src/main/lib/github-pr.ts`)
// so the shared PR card reads the same on both hosts. Two rules the cloud
// adds because it reads checks by SHA: a check run or legacy status whose
// commit is not the PR's head is never counted, and no checks at all is
// `none`, never `passing`. A list GitHub had more pages of than were read
// never reports success either: unread checks stay `pending`, or fail when
// GitHub reports a combined failure, with a row linking to the PR's checks
// on GitHub. An approval stays `pending`. Merge readiness comes from the shared
// `isPrReadyToMerge`; the browser never re-implements it. It also names the
// repositories of a multi-repository worktree (REG-3023) by their manifest
// ids, in a status and in a mutation's result.
// ---------------------------------------------------------------------------

import type {
  RemoteControlPrMutationResult,
  RemoteControlPrStatus,
  RemoteControlPullRequestCheckDetail,
  RemoteControlPullRequestCheckExecutionState,
  RemoteControlPullRequestRepoStatus,
} from '@canopy/protocol/remote-control/shell';
import {
  aggregateCheckStatus,
  readPullRequestActivity,
  isPrReadyToMerge,
  type PullRequestCheckStatus,
  type PullRequestLifecycleState,
  type PullRequestMergeInput,
  type PullRequestReviewStatus,
} from '@canopy/protocol/pull-requests';
import type {
  GitHubCheckRun,
  GitHubCombinedStatus,
  GitHubPull,
  GitHubReview,
} from '@/lib/github/user-pull-requests';
import type { CloudPullRequestTarget } from './cloud-pull-request-target';

export interface PullRequestProjectionInput {
  readonly pull: GitHubPull | null;
  readonly relatedPulls?: readonly GitHubPull[];
  /** Check runs read for `pull.headSha`; others are dropped defensively. */
  readonly checkRuns: readonly GitHubCheckRun[];
  /** False when GitHub had more check runs than were read. */
  readonly checkRunsComplete: boolean;
  readonly combinedStatus: GitHubCombinedStatus | null;
  readonly reviews: readonly GitHubReview[];
  /** False when GitHub had more reviews than were read. */
  readonly reviewsComplete: boolean;
  /**
   * Unresolved review threads; absent when unknown (not read, unreadable, or
   * more than one page), which the header shows as a warning.
   */
  readonly unresolvedReviewThreadCount?: number;
  readonly worktreeLocalId: string;
  /**
   * `repoId` and `name` are the id and name the status shows the repository
   * by (`repos[].repoId`, `repos[].repoName`).
   */
  readonly repository: { readonly repoId: string; readonly name: string };
}

/**
 * The id a pull request status and its action row name a repository by: its
 * manifest id in a multi-repository worktree (REG-3023), else its own id.
 */
export function cloudPullRequestRepoId(repository: {
  readonly externalId: string;
  readonly manifestId?: string;
}): string {
  return repository.manifestId ?? repository.externalId;
}

/**
 * The name a pull request status and its action row show for a repository:
 * desktop's name in a multi-repository worktree (REG-3023), else its own.
 */
export function cloudPullRequestRepoName(repository: {
  readonly name: string;
  readonly displayName?: string;
}): string {
  return repository.displayName ?? repository.name;
}

/**
 * A mutation's answer, naming the one repository it changed in a
 * multi-repository worktree (REG-3023). A single-repository answer is
 * returned as it is.
 */
export function withCloudPullRequestMutationResult<T extends object>(
  target: CloudPullRequestTarget,
  result: T,
): T | (T & { readonly mutationResult: RemoteControlPrMutationResult }) {
  if (target.repositories === undefined) return result;
  return {
    ...result,
    mutationResult: {
      repos: [
        {
          repoId: cloudPullRequestRepoId(target.repository),
          repoName: cloudPullRequestRepoName(target.repository),
        },
      ],
      failedRepos: [],
    },
  };
}

const FAILING_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'startup_failure',
]);
const NEUTRAL_CONCLUSIONS = new Set([
  'neutral',
  'skipped',
  'action_required',
  'stale',
]);

function runExecutionState(
  run: GitHubCheckRun,
): RemoteControlPullRequestCheckExecutionState | undefined {
  if (run.status !== 'completed') {
    return run.status === 'queued' ||
      run.status === 'waiting' ||
      run.status === 'requested' ||
      run.status === 'pending'
      ? 'queued'
      : 'running';
  }
  switch (run.conclusion) {
    case 'success':
    case 'failure':
    case 'cancelled':
    case 'timed_out':
    case 'skipped':
    case 'action_required':
    case 'neutral':
      return run.conclusion;
    case 'startup_failure':
      return 'failure';
    default:
      return undefined;
  }
}

function runStatus(
  run: GitHubCheckRun,
): RemoteControlPullRequestCheckDetail['status'] {
  if (run.status !== 'completed' || run.conclusion === null) return 'pending';
  if (run.conclusion === 'success') return 'success';
  if (FAILING_CONCLUSIONS.has(run.conclusion)) return 'failure';
  if (NEUTRAL_CONCLUSIONS.has(run.conclusion)) return 'neutral';
  return 'pending';
}

function commitStatusStatus(
  state: string,
): RemoteControlPullRequestCheckDetail['status'] {
  if (state === 'success') return 'success';
  if (state === 'failure' || state === 'error') return 'failure';
  return 'pending';
}

function checkDetails(
  input: PullRequestProjectionInput,
  headSha: string,
): RemoteControlPullRequestCheckDetail[] {
  const details: RemoteControlPullRequestCheckDetail[] = [];
  for (const run of input.checkRuns) {
    if (run.headSha !== headSha) continue;
    const executionState = runExecutionState(run);
    details.push({
      name: run.name,
      status: runStatus(run),
      detailsUrl: run.detailsUrl,
      ...(executionState === undefined ? {} : { executionState }),
    });
  }
  if (input.combinedStatus?.sha === headSha) {
    for (const status of input.combinedStatus.statuses) {
      details.push({
        name: status.context,
        status: commitStatusStatus(status.state),
        detailsUrl: status.targetUrl,
      });
    }
  }
  return details;
}

/** One of `checkDetails`' entries, as the PR sweep's hooks tell it apart. */
export interface PullRequestCheckIdentity {
  /**
   * The check across its runs: a check run's app and name, or a status's
   * context, so two apps' checks of one name stay two.
   */
  readonly key: string;
  /**
   * This run: a check run's node id and completion, a status's node id and
   * creation, so a rerun with the same outcome reads as a new one; null
   * when GitHub gave none.
   */
  readonly run: string | null;
}

/**
 * Each of `checkDetails`' entries' identity, in its order (CAN-6882). An
 * entry past these (the unread checks') has none.
 */
export function pullRequestCheckRuns(
  input: Pick<PullRequestProjectionInput, 'checkRuns' | 'combinedStatus'>,
  headSha: string,
): PullRequestCheckIdentity[] {
  const identities: PullRequestCheckIdentity[] = [];
  for (const run of input.checkRuns) {
    if (run.headSha !== headSha) continue;
    identities.push({
      key: `run:${run.appId ?? ''}:${run.name}`,
      run:
        run.nodeId === null ? null : `${run.nodeId}@${run.completedAt ?? ''}`,
    });
  }
  if (input.combinedStatus?.sha === headSha)
    for (const status of input.combinedStatus.statuses)
      identities.push({
        key: `status:${status.context}`,
        run:
          status.nodeId === null
            ? null
            : `${status.nodeId}@${status.createdAt ?? ''}`,
      });
  return identities;
}

const AGGREGATE_BY_DETAIL: Readonly<
  Record<RemoteControlPullRequestCheckDetail['status'], PullRequestCheckStatus>
> = {
  success: 'passing',
  failure: 'failing',
  pending: 'pending',
  neutral: 'neutral',
};

/** Each reviewer's latest decision; comments do not count, dismissal clears. */
function reviewStatus(
  reviews: readonly GitHubReview[],
): PullRequestReviewStatus {
  const latest = new Map<
    string,
    'approved' | 'changes_requested' | 'pending'
  >();
  for (const review of reviews) {
    if (review.login === null) continue;
    switch (review.state) {
      case 'APPROVED':
        latest.set(review.login, 'approved');
        break;
      case 'CHANGES_REQUESTED':
        latest.set(review.login, 'changes_requested');
        break;
      case 'PENDING':
        latest.set(review.login, 'pending');
        break;
      case 'DISMISSED':
        latest.delete(review.login);
        break;
      default:
        break;
    }
  }
  const states = [...latest.values()];
  if (states.length === 0) return 'none';
  if (states.includes('changes_requested')) return 'changes_requested';
  if (states.every((state) => state === 'approved')) return 'approved';
  return 'pending';
}

/**
 * The aggregate, corrected for what was not read: GitHub's combined status
 * still fails the head when a failing status was beyond the pages read, and
 * an incomplete list never reads as passing, neutral or none.
 */
function completeCheckStatus(
  input: PullRequestProjectionInput,
  headSha: string,
  listed: PullRequestCheckStatus,
): PullRequestCheckStatus {
  const combined =
    input.combinedStatus?.sha === headSha ? input.combinedStatus : null;
  if (
    combined !== null &&
    combined.statuses.length > 0 &&
    (combined.state === 'failure' || combined.state === 'error')
  ) {
    return 'failing';
  }
  if (checksReadInFull(input, headSha) || listed === 'failing') return listed;
  return 'pending';
}

/** Every check run and legacy status of the head was read. */
function checksReadInFull(
  input: PullRequestProjectionInput,
  headSha: string,
): boolean {
  const combined =
    input.combinedStatus?.sha === headSha ? input.combinedStatus : null;
  return input.checkRunsComplete && (combined?.complete ?? true);
}

/** Stands for the checks GitHub has beyond what was read. */
const UNREAD_CHECKS_NAME = 'More checks on GitHub';

function lifecycleState(pull: GitHubPull): PullRequestLifecycleState {
  if (pull.merged) return 'merged';
  if (pull.state === 'closed') return 'closed';
  return pull.draft ? 'draft' : 'open';
}

function remoteControlReviewStatus(
  status: PullRequestReviewStatus,
): NonNullable<RemoteControlPrStatus['reviewStatus']> {
  return status === 'changes_requested' ? 'changes-requested' : status;
}

export function projectPullRequestStatus(
  input: PullRequestProjectionInput,
): RemoteControlPrStatus | null {
  const { pull } = input;
  if (pull === null) return null;
  const details: RemoteControlPullRequestCheckDetail[] = checksReadInFull(
    input,
    pull.headSha,
  )
    ? checkDetails(input, pull.headSha)
    : [
        ...checkDetails(input, pull.headSha),
        {
          name: UNREAD_CHECKS_NAME,
          status:
            completeCheckStatus(input, pull.headSha, 'pending') === 'failing'
              ? 'failure'
              : 'pending',
          detailsUrl: `${pull.url}/checks`,
        },
      ];
  const checkStatus = completeCheckStatus(
    input,
    pull.headSha,
    aggregateCheckStatus(
      details.map((detail) => AGGREGATE_BY_DETAIL[detail.status]),
    ),
  );
  const listedReview = reviewStatus(input.reviews);
  const review =
    input.reviewsComplete || listedReview === 'changes_requested'
      ? listedReview
      : 'pending';
  const state = lifecycleState(pull);
  const activity = readPullRequestActivity(
    {
      additions: pull.additions,
      deletions: pull.deletions,
      relatedPullRequests: input.relatedPulls?.map((item) => ({
        prNumber: item.number,
        prUrl: item.url,
        title: item.title,
        state: lifecycleState(item),
        additions: item.additions,
        deletions: item.deletions,
      })),
    },
    pull.number,
  );
  const hasConflicts = pull.mergeableState === 'dirty';
  const mergeInput: PullRequestMergeInput = {
    state,
    checkStatus,
    reviewStatus: review,
    hasConflicts,
    // Only GitHub-reported signals: an absent field must stay absent, which
    // `isPrReadyToMerge` reads differently from an explicit `null`.
    ...(pull.mergeable === undefined ? {} : { mergeable: pull.mergeable }),
    ...(pull.mergeableState === undefined
      ? {}
      : { mergeableState: pull.mergeableState }),
  };
  const repoStatus: RemoteControlPullRequestRepoStatus = {
    ...activity,
    number: pull.number,
    url: pull.url,
    state,
    baseRefName: pull.baseRef,
    title: pull.title,
    checkStatus,
    checkDetails: details,
    reviewStatus: remoteControlReviewStatus(review),
    labels: [...pull.labels],
    hasConflicts,
    commentCount: pull.commentCount,
    updatedAt: pull.updatedAt,
    mergeReady: isPrReadyToMerge(mergeInput),
    ...(input.unresolvedReviewThreadCount === undefined
      ? {}
      : { unresolvedReviewThreadCount: input.unresolvedReviewThreadCount }),
  };
  return {
    worktreeLocalId: input.worktreeLocalId,
    ...activity,
    number: pull.number,
    url: pull.url,
    state,
    baseBranch: pull.baseRef,
    headBranch: pull.headRef,
    title: pull.title,
    checkStatus,
    checkDetails: details,
    reviewStatus: repoStatus.reviewStatus,
    hasConflicts,
    commentCount: pull.commentCount,
    updatedAt: pull.updatedAt,
    labels: repoStatus.labels,
    mergeReady: repoStatus.mergeReady,
    repos: [
      {
        repoId: input.repository.repoId,
        repoName: input.repository.name,
        prLookupAvailable: true,
        status: repoStatus,
      },
    ],
  };
}
