// ---------------------------------------------------------------------------
// Whether the GitHub App approves a pull request for one packaged code review:
// one pure function for both policy owners. The checks run in a fixed order
// and the first failing check is the reason.
// ---------------------------------------------------------------------------

import type { ReviewApprovalReason } from '@canopy/protocol/canopy-core';
import type { ReviewApprovalPolicy } from '@canopy/protocol/settings';
import { insertReviewFooterLine } from '@canopy/pipeline-interop/github-review-payload';

/** Facts the run reports about its own review. */
export interface ReviewApprovalFacts {
  verdict: string;
  score: number | null;
  complete: boolean;
  reviewedUncommitted: boolean;
  reviewedHead: string;
}

/**
 * The requester's access to the repository: their linked GitHub account can
 * push (`writer`), GitHub denied it or couldn't confirm it (`not_writer`), or
 * they have no usable linked GitHub account (`not_connected`).
 */
export type RequesterAccess = 'writer' | 'not_writer' | 'not_connected';

/** Facts the server established itself. */
export interface ReviewApprovalContext {
  owner: 'organization' | 'personal';
  /**
   * Personal scope: the repository is on the person's own GitHub account.
   * Ignored for organizations.
   */
  repoOnOwnAccount: boolean;
  /** GitHub's immutable repository id (decimal), from the installation lookup. */
  repoId: string;
  pr: { state: 'open' | 'closed'; merged: boolean; headSha: string };
  /** The requester's own linked GitHub account's access to the repository. */
  requesterAccess: RequesterAccess;
}

export type ReviewApprovalDecision =
  | { approve: true; reason: 'approved' }
  | { approve: false; reason: Exclude<ReviewApprovalReason, 'approved'> };

const FULL_SHA = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;

/**
 * Decide the review's event. `policy` is the effective policy: the stored one
 * when it is bound to the current GitHub account, otherwise the default (off).
 */
export function decideApproval(
  policy: ReviewApprovalPolicy,
  facts: ReviewApprovalFacts,
  context: ReviewApprovalContext,
): ReviewApprovalDecision {
  if (!policy.enabled) return { approve: false, reason: 'policy_off' };
  if (context.owner === 'personal' && !context.repoOnOwnAccount) {
    return { approve: false, reason: 'personal_repo_not_owned' };
  }
  if (
    policy.repoScope === 'selected' &&
    !policy.repositories.some((repository) => repository.id === context.repoId)
  ) {
    return { approve: false, reason: 'repo_not_selected' };
  }
  if (context.pr.state !== 'open' || context.pr.merged) {
    return { approve: false, reason: 'pr_not_open' };
  }
  if (facts.verdict !== 'pass') return { approve: false, reason: 'not_pass' };
  const { score } = facts;
  if (
    score === null ||
    !Number.isInteger(score) ||
    score < 1 ||
    score > 10 ||
    score < policy.minScore
  ) {
    return { approve: false, reason: 'below_min_score' };
  }
  if (facts.complete !== true) return { approve: false, reason: 'incomplete' };
  if (facts.reviewedUncommitted) {
    return { approve: false, reason: 'uncommitted' };
  }
  if (
    !FULL_SHA.test(facts.reviewedHead) ||
    facts.reviewedHead.toLowerCase() !== context.pr.headSha.toLowerCase()
  ) {
    return { approve: false, reason: 'head_moved' };
  }
  // Keep this check last. The publisher decides first with
  // `requesterAccess: 'writer'` and looks access up only when that approves;
  // with this check last, that pre-check's refusal reason is the same one the
  // full decision would give.
  if (context.requesterAccess === 'not_connected') {
    return { approve: false, reason: 'requester_not_connected' };
  }
  if (context.requesterAccess === 'not_writer') {
    return { approve: false, reason: 'requester_not_writer' };
  }
  return { approve: true, reason: 'approved' };
}

/**
 * The approved review's body: the policy footer line before the
 * `AI_REVIEW_DATA` marker, so the marker stays last.
 */
export function withApprovalFooter(
  body: string,
  owner: 'organization' | 'personal',
  minScore: number,
): string {
  const whose = owner === 'organization' ? "the organization's" : 'your';
  return insertReviewFooterLine(
    body,
    `Approved under ${whose} code review policy (minimum score ${String(minScore)}).`,
  );
}
