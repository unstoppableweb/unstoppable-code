// ---------------------------------------------------------------------------
// Pull request action eligibility of a cloud repository worktree (REG-3025).
// Pure.
//
// The server decides what the action row may offer, from the sandbox's git
// sample and the PR status it just read, in the Portal vocabulary
// (`RemoteControlWorktreePrActionsState`): the browser never re-implements merge
// readiness, and every blocked state carries its reason. The git fields ride
// along so the row can label its action (Commit, Push & Create PR, Push) and
// send back the head it was offered for.
//
// Create (the `create_auto` action) pushes an unpublished branch first, so an
// unpublished branch may create; uncommitted changes do not block it, the
// row offers Commit before it.
// ---------------------------------------------------------------------------

import type {
  RemoteControlPrCreateBlockedReason,
  RemoteControlPrMergeBlockedReason,
  RemoteControlPrStatus,
  RemoteControlWorktreePrActionsState,
} from '@canopy/protocol/remote-control/shell';
import type { CloudPullRequestGitState } from './cloud-pull-requests';
import {
  cloudPullRequestRepoId,
  cloudPullRequestRepoName,
} from './cloud-pull-request-projection';
import type { CloudPullRequestRepository } from './cloud-pull-request-target';

export type CloudPullRequestActionRepo =
  RemoteControlWorktreePrActionsState['repos'][number];

export interface CloudPullRequestActionState {
  readonly busy: boolean;
  readonly repos: readonly CloudPullRequestActionRepo[];
}

function isOpen(
  status: RemoteControlPrStatus | null,
): status is RemoteControlPrStatus {
  return status?.state === 'open' || status?.state === 'draft';
}

/**
 * The checkout still at its merged pull request's head, with nothing local
 * on top (CAN-6505). GitHub's merge leaves the sandbox's base behind, so the
 * branch keeps reading as ahead of it although nothing is new.
 */
export function atMergedHead(
  git: CloudPullRequestGitState | null,
  status: RemoteControlPrStatus | null,
  pull: { readonly headSha: string; readonly baseRef: string } | null,
  baseBranch: string,
): boolean {
  return (
    status?.state === 'merged' &&
    pull !== null &&
    // Merged into another branch, the tracked base may still lack it.
    pull.baseRef === baseBranch &&
    git !== null &&
    git.headSha !== null &&
    git.headSha === pull.headSha &&
    !git.dirty &&
    (git.ahead ?? 0) === 0
  );
}

function createBlocked(
  git: CloudPullRequestGitState | null,
  status: RemoteControlPrStatus | null,
  baseBranch: string,
  merged: boolean,
): RemoteControlPrCreateBlockedReason | undefined {
  if (isOpen(status)) return 'pr_open';
  if (git === null) return 'worktree_asleep';
  if (git.branch === null) return 'detached_head';
  if (git.branch === baseBranch) return 'base_branch';
  if (merged) return 'no_changes';
  // A branch behind its upstream is not refused: Create PR pulls first.
  return undefined;
}

function mergeBlocked(
  git: CloudPullRequestGitState | null,
  status: RemoteControlPrStatus | null,
): RemoteControlPrMergeBlockedReason | undefined {
  if (!isOpen(status)) return 'no_pr';
  if (status.state === 'draft') return 'draft';
  if (status.hasConflicts === true) return 'conflicts';
  // A sleeping worktree cannot report local changes; the merge is held to
  // the PR head the card showed by GitHub's own sha guard.
  if (git !== null && (git.dirty || (git.ahead ?? 0) > 0)) {
    return 'local_changes';
  }
  if (status.mergeReady === true) return undefined;
  if (status.checkStatus === 'failing') return 'checks_failing';
  if (status.checkStatus === 'pending') return 'checks_pending';
  if (
    status.reviewStatus === 'pending' ||
    status.reviewStatus === 'changes-requested'
  ) {
    return 'review_pending';
  }
  return 'not_ready';
}

export function projectPullRequestActions(input: {
  readonly git: CloudPullRequestGitState | null;
  readonly status: RemoteControlPrStatus | null;
  /** The open PR's head SHA, used while the worktree cannot be sampled. */
  readonly prHeadSha: string | null;
  /** The checkout is at its merged pull request's head (`atMergedHead`). */
  readonly atMergedHead?: boolean;
  readonly repository: CloudPullRequestRepository;
}): CloudPullRequestActionState {
  const { git, status, repository } = input;
  const repoId = cloudPullRequestRepoId(repository);
  const merged = input.atMergedHead === true;
  const createReason = createBlocked(
    git,
    status,
    repository.baseBranch,
    merged,
  );
  const mergeReason = mergeBlocked(git, status);
  const repoStatus =
    status?.repos?.find((repo) => repo.repoId === repoId)?.status ?? null;
  return {
    busy: false,
    repos: [
      {
        repoId,
        repoName: cloudPullRequestRepoName(repository),
        status: repoStatus,
        prLookupAvailable: true,
        baseBranch: repository.baseBranch,
        headBranch: git?.branch ?? repository.branchName,
        canCreate: createReason === undefined,
        canMerge: mergeReason === undefined,
        mergeWarning: false,
        ...(createReason === undefined
          ? {}
          : { createBlockedReason: createReason }),
        ...(mergeReason === undefined
          ? {}
          : { mergeBlockedReason: mergeReason }),
        headSha: git?.headSha ?? (isOpen(status) ? input.prHeadSha : null),
        // Merge pins GitHub's PR head, which a sandbox behind it lacks.
        prHeadSha: isOpen(status) ? input.prHeadSha : null,
        dirty: git?.dirty ?? false,
        ahead: git?.ahead ?? null,
        behind: git?.behind ?? null,
        published: git?.upstream !== null && git?.upstream !== undefined,
        ...(git?.commitsAheadOfBase === null ||
        git?.commitsAheadOfBase === undefined
          ? {}
          : { commitsAhead: git.commitsAheadOfBase }),
      },
    ],
  };
}

/**
 * A multi-repository worktree's repository whose refresh was refused
 * (REG-3023): shown, but offering nothing until a refresh reads it.
 */
export function projectUnavailablePullRequestActions(
  repository: CloudPullRequestRepository,
): CloudPullRequestActionRepo {
  return {
    repoId: cloudPullRequestRepoId(repository),
    repoName: cloudPullRequestRepoName(repository),
    status: null,
    prLookupAvailable: false,
    baseBranch: repository.baseBranch,
    headBranch: repository.branchName,
    canCreate: false,
    createBlockedReason: 'pr_status_unavailable',
    canMerge: false,
    mergeBlockedReason: 'not_ready',
    mergeWarning: false,
  };
}
