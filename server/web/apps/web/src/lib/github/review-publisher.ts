// ---------------------------------------------------------------------------
// Review publisher: posts one packaged code review to its pull request as the
// GitHub App, approving when the owner's approval policy says so, behind the
// `canopy-github-app-reviews` flag. Desktop and daemon runs reach it through
// `core.pullRequest.review.publish`; cloud runs call it directly.
//
// Steps 1 to 5 (flag, replay, installation, verification, decision) write
// nothing, to GitHub or the database. An `unavailable` result always means
// nothing was posted, so the host's `gh` fallback is safe; a `failed` result
// never falls back. Rows hold ids and outcomes only: never the review text,
// the raw idempotency key or a token, and nothing here logs them.
//
// Time budget: four review POSTs at 20 s (the App client's review deadline)
// plus 45 s of replies, resolves and dismissals, plus the bounded lookups,
// stays under the 180 s upstream read timeout in front of the web core.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  appendOmittedInlineCommentsWithinBound,
  type ReviewInlineComment,
} from '@canopy/pipeline-interop/github-review-payload';
import {
  ReviewPublishResultSchema,
  type ReviewApprovalReason,
  type ReviewPublishApprovalFacts,
  type ReviewPublishPayload,
  type ReviewPublishResult,
  type ReviewPublishUnavailableReason,
} from '@canopy/protocol/canopy-core';
import type { ReviewApprovalPolicy } from '@canopy/protocol/settings';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { isGitHubAppReviewsEnabledFor } from '@/lib/feature-flags/github-app-reviews';
import {
  createFileReviewComment,
  createPullRequestReview,
  dismissPullRequestReview,
  fetchPullRequestHead,
  fetchRepositoryWriteAccess,
  fetchReviewThreadOwnership,
  getInstallationRepositoryByName,
  isGitHubApiError,
  prepareReviewWriteToken,
  replyToReviewComment,
  resolveReviewThread,
  type GitHubReviewCommentInput,
} from './app-client';
import {
  resolveOrganizationReviewInstallation,
  reviewRequesterIdentity,
} from './review-approval-context';
import {
  decideApproval,
  withApprovalFooter,
  type RequesterAccess,
} from './review-approval-decision';
import {
  loadEffectiveReviewApprovalPolicy,
  loadPersonalReviewConnection,
} from './review-approval-policy-store';
import { installationIdNumber } from './review-installations';

const log = loggerFor('github/review-publisher');

export interface PublishReviewInput {
  actor: { userId: number };
  /** The run's execution owner: `personal` or `org:<org external id>`. */
  runOwner: string;
  pr: { owner: string; repo: string; number: number };
  reviewedHead: string;
  reviewedUncommitted: boolean;
  payload: ReviewPublishPayload;
  approvalFacts: ReviewPublishApprovalFacts;
  executionRef: string | null;
  idempotencyKey: string;
}

/** The GitHub App calls the publisher makes; injectable for tests. */
export interface ReviewPublisherGitHub {
  getInstallationRepositoryByName: typeof getInstallationRepositoryByName;
  prepareReviewWriteToken: typeof prepareReviewWriteToken;
  fetchPullRequestHead: typeof fetchPullRequestHead;
  fetchRepositoryWriteAccess: typeof fetchRepositoryWriteAccess;
  createPullRequestReview: typeof createPullRequestReview;
  createFileReviewComment: typeof createFileReviewComment;
  replyToReviewComment: typeof replyToReviewComment;
  fetchReviewThreadOwnership: typeof fetchReviewThreadOwnership;
  resolveReviewThread: typeof resolveReviewThread;
  dismissPullRequestReview: typeof dismissPullRequestReview;
}

export interface ReviewPublisherDeps {
  github: ReviewPublisherGitHub;
  /** The rollout flag for the acting user. Fails closed. */
  flagEnabled: (userId: number) => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

async function flagEnabledForUser(userId: number): Promise<boolean> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, externalId: true, email: true, name: true },
    });
    if (user === null) {
      log.warn('Review publish flag off: acting user not found', { userId });
      return false;
    }
    return await isGitHubAppReviewsEnabledFor(user);
  } catch (error) {
    log.warn('Review publish flag off: acting user lookup failed', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

const PRODUCTION_DEPS: ReviewPublisherDeps = {
  github: {
    getInstallationRepositoryByName,
    prepareReviewWriteToken,
    fetchPullRequestHead,
    fetchRepositoryWriteAccess,
    createPullRequestReview,
    createFileReviewComment,
    replyToReviewComment,
    fetchReviewThreadOwnership,
    resolveReviewThread,
    dismissPullRequestReview,
  },
  flagEnabled: flagEnabledForUser,
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** How long a request waits on another request's `PENDING` key. */
export const REVIEW_PUBLISH_PENDING_WAIT_MS = 15_000;
const PENDING_POLL_INTERVAL_MS = 1_000;
/** Replies, resolves and dismissals stop starting this long after the POST. */
export const REVIEW_PUBLISH_FOLLOW_UP_BUDGET_MS = 45_000;
/** GitHub's review body limit; the omitted section is truncated to fit it. */
const GITHUB_REVIEW_BODY_MAX_CHARS = 65_536;
export const SUPERSEDED_APPROVAL_MESSAGE =
  "Superseded by a newer review that didn't pass.";

const FULL_SHA = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const ORG_OWNER = /^org:([0-9a-fA-F-]{36})$/;

/** SHA-256 hex of the key: the raw key can be too long for a unique index. */
export function reviewPublishKeyHash(idempotencyKey: string): string {
  return createHash('sha256').update(idempotencyKey, 'utf8').digest('hex');
}

function unavailable(
  reason: ReviewPublishUnavailableReason,
): ReviewPublishResult {
  return { status: 'unavailable', reason };
}

function failed(
  reason: 'github_error' | 'outcome_unknown',
): ReviewPublishResult {
  return { status: 'failed', reason };
}

/** A thrown token-mint or HTTP status, or null for anything else. */
function statusOf(error: unknown): number | null {
  return isGitHubApiError(error) ? error.status : null;
}

function isRateLimited(error: unknown): boolean {
  return isGitHubApiError(error) && error.rateLimited;
}

/** A failure after which the review may exist: timeout, transport or 5xx. */
function mayHavePosted(error: unknown): boolean {
  if (!isGitHubApiError(error)) return false;
  return error.status === 0 || error.status >= 500;
}

// --- Step 2: replay ---------------------------------------------------------

interface KeyRef {
  requestedByUserId: number;
  idempotencyKeyHash: string;
}

function keyWhere(key: KeyRef) {
  return { requestedByUserId_idempotencyKeyHash: key };
}

function storedResult(result: unknown): ReviewPublishResult {
  const parsed = ReviewPublishResultSchema.safeParse(result);
  return parsed.success ? parsed.data : failed('outcome_unknown');
}

/**
 * The settled result of an existing row for this key, waiting up to 15 s on
 * a `PENDING` one; `null` when there is no row.
 */
async function replay(
  key: KeyRef,
  deps: ReviewPublisherDeps,
): Promise<ReviewPublishResult | null> {
  const deadline = deps.now() + REVIEW_PUBLISH_PENDING_WAIT_MS;
  for (;;) {
    const row = await prisma.gitHubReviewPublication.findUnique({
      where: keyWhere(key),
      select: { state: true, result: true },
    });
    if (row === null) return null;
    if (row.state !== 'PENDING') return storedResult(row.result);
    if (deps.now() >= deadline) return failed('outcome_unknown');
    await deps.sleep(PENDING_POLL_INTERVAL_MS);
  }
}

// --- Step 3: installation ---------------------------------------------------

interface ResolvedInstallation {
  kind: 'organization' | 'personal';
  installationId: number;
  /** The GitHub account the owner's policy must be bound to. */
  bound: string;
  policyWhere: { organizationId: number } | { userId: number };
  /** Personal scope: the target's account id, which the repo owner must match. */
  targetAccountId: string | null;
  repoOnOwnAccount: boolean;
}

async function resolveOrganizationInstallation(
  userId: number,
  organizationId: string,
): Promise<ResolvedInstallation | ReviewPublishResult> {
  // Not a member, unknown, personal and unconnected are the same answer.
  const resolved = await resolveOrganizationReviewInstallation(
    userId,
    organizationId,
  );
  if (resolved === null) return unavailable('no_org_connection');
  return {
    kind: 'organization',
    installationId: resolved.installationId,
    bound: String(resolved.installationId),
    policyWhere: { organizationId: resolved.organizationId },
    targetAccountId: null,
    repoOnOwnAccount: false,
  };
}

async function resolvePersonalInstallation(
  userId: number,
  prOwner: string,
): Promise<ResolvedInstallation | ReviewPublishResult> {
  const connection = await loadPersonalReviewConnection(userId);
  if (connection === null) return unavailable('no_personal_connection');
  const login = prOwner.toLowerCase();
  const target = connection.targets.find(
    (candidate) => candidate.accountLogin.toLowerCase() === login,
  );
  if (target === undefined) return unavailable('repo_not_installed');
  const installationId = installationIdNumber(target.installationId);
  if (installationId === null) return unavailable('repo_not_installed');
  return {
    kind: 'personal',
    installationId,
    bound: connection.githubAccountId,
    policyWhere: { userId },
    targetAccountId: target.accountId,
    repoOnOwnAccount:
      target.accountType === 'USER' &&
      target.accountId === connection.githubAccountId,
  };
}

function resolveInstallation(
  input: PublishReviewInput,
): Promise<ResolvedInstallation | ReviewPublishResult> {
  if (input.runOwner === 'personal') {
    return resolvePersonalInstallation(input.actor.userId, input.pr.owner);
  }
  const org = ORG_OWNER.exec(input.runOwner);
  if (org === null) return Promise.resolve(unavailable('no_org_connection'));
  return resolveOrganizationInstallation(input.actor.userId, org[1] ?? '');
}

function isResult(
  value: ResolvedInstallation | ReviewPublishResult,
): value is ReviewPublishResult {
  return 'status' in value;
}

// --- Step 4: verification ---------------------------------------------------

interface VerifiedTarget {
  owner: string;
  name: string;
  repoId: string;
  head: { headSha: string; state: 'open' | 'closed'; merged: boolean };
}

function permissionsMissing(error: unknown): boolean {
  const status = statusOf(error);
  return status === 403 || status === 404 || status === 422;
}

async function verify(
  input: PublishReviewInput,
  installation: ResolvedInstallation,
  deps: ReviewPublisherDeps,
): Promise<VerifiedTarget | ReviewPublishResult> {
  const { github } = deps;
  let repository: Awaited<ReturnType<typeof getInstallationRepositoryByName>>;
  try {
    repository = await github.getInstallationRepositoryByName(
      installation.installationId,
      input.pr.owner,
      input.pr.repo,
    );
  } catch (error) {
    if (permissionsMissing(error) && !isRateLimited(error)) {
      return unavailable('app_permissions_missing');
    }
    return failed('github_error');
  }
  if (repository === null) return unavailable('repo_not_installed');
  if (
    installation.kind === 'personal' &&
    repository.ownerId !== installation.targetAccountId
  ) {
    // A stale or reused login: the target's account no longer owns it.
    return unavailable('repo_not_installed');
  }
  try {
    await github.prepareReviewWriteToken(
      installation.installationId,
      repository.owner,
      repository.name,
    );
  } catch (error) {
    if (permissionsMissing(error) && !isRateLimited(error)) {
      return unavailable('app_permissions_missing');
    }
    return failed('github_error');
  }
  try {
    const head = await github.fetchPullRequestHead(
      installation.installationId,
      repository.owner,
      repository.name,
      input.pr.number,
    );
    return {
      owner: repository.owner,
      name: repository.name,
      repoId: String(repository.id),
      head,
    };
  } catch (error) {
    if (statusOf(error) === 404) return unavailable('repo_not_installed');
    return failed('github_error');
  }
}

// --- Step 5: the requester's write access -----------------------------------

/**
 * Whether the requester's own linked GitHub account can push to the
 * repository. Fails closed, which still posts the review, as a comment:
 * no usable linked account (missing or needing sign-in again) is
 * `not_connected`; a denial or any lookup failure is `not_writer`.
 */
async function requesterAccess(
  input: PublishReviewInput,
  installation: ResolvedInstallation,
  target: VerifiedTarget,
  deps: ReviewPublisherDeps,
): Promise<RequesterAccess> {
  // Personal scope on the person's own account: verify() already matched the
  // repository's owner id to their connected account, so they own it.
  if (installation.repoOnOwnAccount) return 'writer';
  try {
    const identity = await reviewRequesterIdentity(input.actor.userId);
    if (identity.kind !== 'usable') return 'not_connected';
    const canWrite = await deps.github.fetchRepositoryWriteAccess(
      installation.installationId,
      target.owner,
      target.name,
      { id: identity.id, login: identity.login },
    );
    return canWrite ? 'writer' : 'not_writer';
  } catch (error) {
    log.warn("Couldn't confirm the requester's repository write access", {
      prNumber: input.pr.number,
      status: statusOf(error),
    });
    return 'not_writer';
  }
}

// --- Step 7: the review POST ladder -----------------------------------------

interface ReviewAttempt {
  event: 'COMMENT' | 'APPROVE';
  body: string;
  comments: GitHubReviewCommentInput[];
  commitId: string | undefined;
  omitted: number;
  /** Set when this rung downgrades an approval. */
  downgraded: boolean;
}

function toReviewComment(
  comment: ReviewInlineComment,
): GitHubReviewCommentInput {
  return {
    path: comment.path,
    body: comment.body,
    ...(comment.line !== undefined ? { line: comment.line } : {}),
    ...(comment.start_line !== undefined
      ? { start_line: comment.start_line }
      : {}),
    ...(comment.side !== undefined ? { side: comment.side } : {}),
    ...(comment.start_side !== undefined
      ? { start_side: comment.start_side }
      : {}),
  };
}

function reviewLadder(
  approve: boolean,
  approvedBody: string,
  plainBody: string,
  lineComments: ReviewInlineComment[],
  commitId: string | undefined,
): ReviewAttempt[] {
  const comments = lineComments.map(toReviewComment);
  const omit = (body: string): string =>
    appendOmittedInlineCommentsWithinBound(
      body,
      lineComments,
      GITHUB_REVIEW_BODY_MAX_CHARS,
    );
  const rungs: ReviewAttempt[] = [];
  const push = (attempt: ReviewAttempt): void => {
    const previous = rungs.at(-1);
    // A rung identical to the previous one would only repeat the refusal.
    if (
      previous !== undefined &&
      previous.event === attempt.event &&
      previous.comments.length === attempt.comments.length &&
      previous.commitId === attempt.commitId &&
      previous.body === attempt.body
    ) {
      return;
    }
    rungs.push(attempt);
  };
  const omittedCount = lineComments.length;
  if (approve) {
    push({
      event: 'APPROVE',
      body: approvedBody,
      comments,
      commitId,
      omitted: 0,
      downgraded: false,
    });
    push({
      event: 'APPROVE',
      body: omit(approvedBody),
      comments: [],
      commitId,
      omitted: omittedCount,
      downgraded: false,
    });
    push({
      event: 'COMMENT',
      body: omit(plainBody),
      comments: [],
      commitId,
      omitted: omittedCount,
      downgraded: true,
    });
    push({
      event: 'COMMENT',
      body: omit(plainBody),
      comments: [],
      commitId: undefined,
      omitted: omittedCount,
      downgraded: true,
    });
  } else {
    push({
      event: 'COMMENT',
      body: plainBody,
      comments,
      commitId,
      omitted: 0,
      downgraded: false,
    });
    push({
      event: 'COMMENT',
      body: omit(plainBody),
      comments: [],
      commitId,
      omitted: omittedCount,
      downgraded: false,
    });
    push({
      event: 'COMMENT',
      body: omit(plainBody),
      comments: [],
      commitId: undefined,
      omitted: omittedCount,
      downgraded: false,
    });
  }
  return rungs;
}

type PostOutcome =
  | {
      kind: 'posted';
      attempt: ReviewAttempt;
      review: { id: string; htmlUrl: string };
    }
  | { kind: 'refused' }
  | { kind: 'unknown' }
  | { kind: 'error' };

async function postReview(
  installationId: number,
  target: VerifiedTarget,
  prNumber: number,
  ladder: ReviewAttempt[],
  deps: ReviewPublisherDeps,
): Promise<PostOutcome> {
  for (const attempt of ladder) {
    try {
      const review = await deps.github.createPullRequestReview(
        installationId,
        target.owner,
        target.name,
        prNumber,
        {
          ...(attempt.commitId !== undefined
            ? { commitId: attempt.commitId }
            : {}),
          body: attempt.body,
          event: attempt.event,
          comments: attempt.comments,
        },
      );
      return { kind: 'posted', attempt, review };
    } catch (error) {
      const status = statusOf(error);
      if (status === 422) continue;
      if (mayHavePosted(error)) return { kind: 'unknown' };
      if (
        !isRateLimited(error) &&
        (status === 401 || status === 403 || status === 404)
      ) {
        return { kind: 'refused' };
      }
      return { kind: 'error' };
    }
  }
  return { kind: 'error' };
}

// --- Steps 8 and 9: follow-ups ----------------------------------------------

interface FollowUpCounts {
  fileLevel: number;
  replies: number;
  resolved: number;
}

function shouldResolve(
  reply: ReviewPublishPayload['replies'][number],
): boolean {
  return reply.action === 'resolve' || reply.resolve === true;
}

async function postFollowUps(
  input: PublishReviewInput,
  installationId: number,
  target: VerifiedTarget,
  fileComments: ReviewInlineComment[],
  deadline: number,
  deps: ReviewPublisherDeps,
): Promise<FollowUpCounts> {
  const { github } = deps;
  const counts: FollowUpCounts = { fileLevel: 0, replies: 0, resolved: 0 };
  const prNumber = input.pr.number;
  const fullName = `${target.owner}/${target.name}`.toLowerCase();
  for (const comment of fileComments) {
    if (deps.now() >= deadline) return counts;
    try {
      await github.createFileReviewComment(
        installationId,
        target.owner,
        target.name,
        prNumber,
        {
          commitId: target.head.headSha,
          path: comment.path,
          body: comment.body,
        },
      );
      counts.fileLevel += 1;
    } catch (error) {
      log.warn('File-level review comment failed', {
        prNumber,
        status: statusOf(error),
      });
    }
  }
  for (const reply of input.payload.replies) {
    if (deps.now() >= deadline) return counts;
    if (reply.comment_id !== undefined) {
      try {
        await github.replyToReviewComment(
          installationId,
          target.owner,
          target.name,
          prNumber,
          reply.comment_id,
          reply.body,
        );
        counts.replies += 1;
      } catch (error) {
        log.warn('Review thread reply failed', {
          prNumber,
          commentId: reply.comment_id,
          status: statusOf(error),
        });
      }
    }
    if (!shouldResolve(reply) || reply.thread_id === undefined) continue;
    if (deps.now() >= deadline) return counts;
    const threadId = reply.thread_id;
    try {
      const ownership = await github.fetchReviewThreadOwnership(
        installationId,
        target.owner,
        target.name,
        threadId,
      );
      if (
        ownership === null ||
        ownership.prNumber !== prNumber ||
        ownership.repositoryFullName.toLowerCase() !== fullName ||
        !ownership.authoredByApp
      ) {
        log.info('Review thread resolve skipped', { prNumber, threadId });
        continue;
      }
      await github.resolveReviewThread(
        installationId,
        target.owner,
        target.name,
        threadId,
      );
      counts.resolved += 1;
    } catch (error) {
      log.warn('Review thread resolve failed', {
        prNumber,
        threadId,
        status: statusOf(error),
      });
    }
  }
  return counts;
}

/**
 * Dismiss earlier App approvals on this PR that a non-approving review
 * superseded, except an approval of the PR's current head when this review
 * covered another commit (a late review of an older commit). A row is marked
 * only when GitHub confirms; a 404 or 422 counts as dismissed.
 */
async function dismissSupersededApprovals(
  input: PublishReviewInput,
  installationId: number,
  target: VerifiedTarget,
  ownRowId: number,
  deadline: number,
  deps: ReviewPublisherDeps,
): Promise<number> {
  const rows = await prisma.gitHubReviewPublication.findMany({
    where: {
      installationId: String(installationId),
      repoId: target.repoId,
      prNumber: input.pr.number,
      event: 'APPROVE',
      reviewId: { not: null },
      dismissedAt: null,
      id: { not: ownRowId },
    },
    select: { id: true, reviewId: true, reviewedHead: true },
  });
  const currentHead = target.head.headSha.toLowerCase();
  const reviewedHead = input.reviewedHead.toLowerCase();
  let dismissed = 0;
  for (const row of rows) {
    if (deps.now() >= deadline) break;
    if (row.reviewId === null) continue;
    if (
      row.reviewedHead !== null &&
      row.reviewedHead.toLowerCase() === currentHead &&
      reviewedHead !== currentHead
    ) {
      continue;
    }
    try {
      await deps.github.dismissPullRequestReview(
        installationId,
        target.owner,
        target.name,
        input.pr.number,
        row.reviewId,
        SUPERSEDED_APPROVAL_MESSAGE,
      );
    } catch (error) {
      const status = statusOf(error);
      if (status !== 404 && status !== 422) {
        log.warn('Superseded approval dismissal failed', {
          prNumber: input.pr.number,
          reviewId: row.reviewId,
          status,
        });
        continue;
      }
    }
    await prisma.gitHubReviewPublication.update({
      where: { id: row.id },
      data: { dismissedAt: new Date(deps.now()) },
    });
    dismissed += 1;
  }
  return dismissed;
}

// --- The publisher ----------------------------------------------------------

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

async function settle(
  rowId: number,
  result: ReviewPublishResult,
): Promise<ReviewPublishResult> {
  await prisma.gitHubReviewPublication.update({
    where: { id: rowId },
    data: {
      state: result.status === 'published' ? 'PUBLISHED' : 'FAILED',
      result,
    },
  });
  return result;
}

async function publishClaimed(
  input: PublishReviewInput,
  installation: ResolvedInstallation,
  target: VerifiedTarget,
  policy: ReviewApprovalPolicy,
  decision: ReturnType<typeof decideApproval>,
  rowId: number,
  deps: ReviewPublisherDeps,
): Promise<ReviewPublishResult> {
  const { installationId } = installation;
  const lineComments = input.payload.comments.filter(
    (comment) => comment.subject_type !== 'file',
  );
  const fileComments = input.payload.comments.filter(
    (comment) => comment.subject_type === 'file',
  );
  const commitId =
    FULL_SHA.test(input.reviewedHead) && !input.reviewedUncommitted
      ? input.reviewedHead
      : undefined;
  const ladder = reviewLadder(
    decision.approve,
    decision.approve
      ? withApprovalFooter(
          input.payload.body,
          installation.kind,
          policy.minScore,
        )
      : input.payload.body,
    input.payload.body,
    lineComments,
    commitId,
  );
  const outcome = await postReview(
    installationId,
    target,
    input.pr.number,
    ladder,
    deps,
  );
  if (outcome.kind === 'refused') {
    // Nothing was posted: release the key so a later attempt runs again.
    await prisma.gitHubReviewPublication.delete({ where: { id: rowId } });
    return unavailable('app_permissions_missing');
  }
  const deadline = deps.now() + REVIEW_PUBLISH_FOLLOW_UP_BUDGET_MS;
  // A review refused only for the requester's access (no linked GitHub
  // account, or no write access) passed every other check, so it doesn't
  // supersede earlier approvals.
  const refusedForAccessOnly =
    decision.reason === 'requester_not_writer' ||
    decision.reason === 'requester_not_connected';
  if (outcome.kind !== 'posted') {
    // A failed non-approving review still supersedes earlier approvals. A
    // failed approving review leaves them: nothing replaced them.
    if (!decision.approve && !refusedForAccessOnly)
      await dismissSupersededApprovals(
        input,
        installationId,
        target,
        rowId,
        deadline,
        deps,
      ).catch(() => 0);
    return settle(
      rowId,
      failed(outcome.kind === 'unknown' ? 'outcome_unknown' : 'github_error'),
    );
  }
  const { attempt, review } = outcome;
  const approved = attempt.event === 'APPROVE';
  const reason: ReviewApprovalReason = attempt.downgraded
    ? 'github_refused'
    : decision.reason;
  await prisma.gitHubReviewPublication.update({
    where: { id: rowId },
    data: {
      reviewId: review.id,
      reviewUrl: review.htmlUrl,
      event: attempt.event,
      approvalReason: reason,
    },
  });
  const counts = await postFollowUps(
    input,
    installationId,
    target,
    fileComments,
    deadline,
    deps,
  );
  const dismissedApprovals =
    approved || refusedForAccessOnly
      ? 0
      : await dismissSupersededApprovals(
          input,
          installationId,
          target,
          rowId,
          deadline,
          deps,
        ).catch(() => 0);
  return settle(rowId, {
    status: 'published',
    reviewId: review.id,
    reviewUrl: review.htmlUrl,
    approval: {
      state: approved ? 'approved' : 'not_approved',
      reason,
      minScore: policy.minScore,
    },
    counts: {
      inline: attempt.comments.length,
      fileLevel: counts.fileLevel,
      omitted: attempt.omitted,
      replies: counts.replies,
      resolved: counts.resolved,
      dismissedApprovals,
    },
  });
}

/** Publish one review as the App. Never throws. */
export async function publishReview(
  input: PublishReviewInput,
  deps?: Partial<ReviewPublisherDeps>,
): Promise<ReviewPublishResult> {
  const resolved: ReviewPublisherDeps = {
    ...PRODUCTION_DEPS,
    ...deps,
    github: { ...PRODUCTION_DEPS.github, ...deps?.github },
  };
  const key: KeyRef = {
    requestedByUserId: input.actor.userId,
    idempotencyKeyHash: reviewPublishKeyHash(input.idempotencyKey),
  };
  let rowId: number;
  let installation: ResolvedInstallation;
  let target: VerifiedTarget;
  let policy: ReviewApprovalPolicy;
  let decision: ReturnType<typeof decideApproval>;
  try {
    // 1. Flag.
    if (!(await resolved.flagEnabled(input.actor.userId))) {
      log.info('Review publish refused: flag off for the acting user', {
        userId: input.actor.userId,
      });
      return unavailable('flag_off');
    }
    // 2. Replay.
    const replayed = await replay(key, resolved);
    if (replayed !== null) return replayed;
    // 3. Installation.
    const resolvedInstallation = await resolveInstallation(input);
    if (isResult(resolvedInstallation)) return resolvedInstallation;
    installation = resolvedInstallation;
    // 4. Verify.
    const verified = await verify(input, installation, resolved);
    if ('status' in verified) return verified;
    target = verified;
    // 5. Decide.
    policy = await loadEffectiveReviewApprovalPolicy(
      installation.policyWhere,
      installation.bound,
    );
    const facts = {
      verdict: input.approvalFacts.verdict,
      score: input.approvalFacts.score,
      complete: input.approvalFacts.complete,
      reviewedUncommitted: input.reviewedUncommitted,
      reviewedHead: input.reviewedHead,
    };
    const context = {
      owner: installation.kind,
      repoOnOwnAccount: installation.repoOnOwnAccount,
      repoId: target.repoId,
      pr: target.head,
    };
    // Write access is the last check: look it up only when every other check
    // would approve, so a review that can't approve costs no extra request.
    decision = decideApproval(policy, facts, {
      ...context,
      requesterAccess: 'writer',
    });
    if (decision.approve) {
      decision = decideApproval(policy, facts, {
        ...context,
        requesterAccess: await requesterAccess(
          input,
          installation,
          target,
          resolved,
        ),
      });
    }
    // 6. Claim the key.
    try {
      const row = await prisma.gitHubReviewPublication.create({
        data: {
          requestedByUserId: key.requestedByUserId,
          idempotencyKeyHash: key.idempotencyKeyHash,
          state: 'PENDING',
          ...('organizationId' in installation.policyWhere
            ? { organizationId: installation.policyWhere.organizationId }
            : { userId: installation.policyWhere.userId }),
          installationId: String(installation.installationId),
          repoId: target.repoId,
          repoOwner: target.owner,
          repoName: target.name,
          prNumber: input.pr.number,
          reviewedHead: input.reviewedHead === '' ? null : input.reviewedHead,
          executionRef: input.executionRef,
        },
        select: { id: true },
      });
      rowId = row.id;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      return (await replay(key, resolved)) ?? failed('outcome_unknown');
    }
  } catch (error) {
    log.warn('Review publication failed before posting', {
      prNumber: input.pr.number,
      status: statusOf(error),
    });
    return failed('github_error');
  }
  try {
    return await publishClaimed(
      input,
      installation,
      target,
      policy,
      decision,
      rowId,
      resolved,
    );
  } catch (error) {
    // The review may exist (its id may already be on the row): never post
    // again for this key.
    log.warn('Review publication failed after claiming its key', {
      prNumber: input.pr.number,
      status: statusOf(error),
    });
    return settle(rowId, failed('outcome_unknown')).catch(() =>
      failed('outcome_unknown'),
    );
  }
}
