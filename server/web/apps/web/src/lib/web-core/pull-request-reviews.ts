// ---------------------------------------------------------------------------
// `core.pullRequest.review.publish`: a packaged code review posted as the
// GitHub App (review-publisher.ts). Served by the web core only, behind the
// `canopy-github-app-reviews` flag; the desktop `github-publish-review` host
// step sends it for desktop and daemon runs. The actor is the session's user,
// never anything in params; the publisher authorizes the run owner itself.
// The result is projected onto the approval reasons the caller says it reads
// (`knownApprovalReasons`, absent: the baseline), replays included, so a
// released desktop never receives a reason its bundled schema refuses. The
// stored result keeps the precise reason.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_PULL_REQUEST_REVIEW_PUBLISH_INSTRUCTION_DEFINITIONS,
  REVIEW_PUBLISH_CLIENT_NAME,
  projectReviewPublishResult,
  type ReviewPublishParams,
  type ReviewPublishResult,
} from '@canopy/protocol/canopy-core';
import {
  gitHubAppReviewsFlagReasonFor,
  isGitHubAppReviewsEnabledFor,
} from '@/lib/feature-flags/github-app-reviews';
import { loggerFor } from '@/lib/logger';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';
import {
  publishReview,
  type PublishReviewInput,
  type ReviewPublisherDeps,
} from '@/lib/github/review-publisher';

/** One flag evaluation per request session. */
const enabled = new WeakMap<WebCoreSession, Promise<boolean>>();

/** The rollout flag for the session's user. Fails closed. */
export function githubAppReviewsEnabled(
  session: WebCoreSession,
): Promise<boolean> {
  let answer = enabled.get(session);
  if (answer === undefined) {
    answer = isGitHubAppReviewsEnabledFor(session.user).catch(() => false);
    enabled.set(session, answer);
  }
  return answer;
}

const PUBLISH = 'core.pullRequest.review.publish';

/**
 * Log why a desktop publishing connection's handshake left the operation out
 * of its manifest. That client then refuses the call locally, so nothing else
 * on the server records the refusal. Never rejects.
 */
export async function logWithheldReviewPublish(
  session: WebCoreSession,
  clientName: string,
  grants: ReadonlySet<string>,
  unavailable: ReadonlySet<string>,
): Promise<void> {
  if (clientName !== REVIEW_PUBLISH_CLIENT_NAME) return;
  const missingGrants =
    CORE_PULL_REQUEST_REVIEW_PUBLISH_INSTRUCTION_DEFINITIONS[
      PUBLISH
    ].requiredGrants.filter((grant) => !grants.has(grant));
  const flagOff = unavailable.has(PUBLISH);
  if (missingGrants.length === 0 && !flagOff) return;
  loggerFor('web-core').warn('Review publish withheld from the handshake', {
    principalId: session.principalId,
    missingGrants,
    flagOff,
    flagReason: flagOff
      ? await gitHubAppReviewsFlagReasonFor(session.user)
      : null,
  });
}

/** The publisher's input: the actor from the session, the key from `_meta`. */
export function publishReviewInputFor(
  session: WebCoreSession,
  params: ReviewPublishParams,
): PublishReviewInput {
  return {
    actor: { userId: session.user.id },
    runOwner: params.owner,
    pr: params.pr,
    reviewedHead: params.reviewedHead,
    reviewedUncommitted: params.reviewedUncommitted,
    payload: params.payload,
    approvalFacts: params.approvalFacts,
    executionRef: params.executionRef,
    idempotencyKey: params._meta.idempotencyKey,
  };
}

export function webCorePullRequestReviewOperations(
  deps?: Partial<ReviewPublisherDeps>,
): Readonly<Record<string, WebCoreDomainOperation>> {
  return {
    'core.pullRequest.review.publish': defineWebCoreOperation(
      'core.pullRequest.review.publish',
      CORE_PULL_REQUEST_REVIEW_PUBLISH_INSTRUCTION_DEFINITIONS[
        'core.pullRequest.review.publish'
      ],
      async ({ session, params }): Promise<ReviewPublishResult> =>
        projectReviewPublishResult(
          await publishReview(publishReviewInputFor(session, params), deps),
          params.knownApprovalReasons,
        ),
      githubAppReviewsEnabled,
    ),
  };
}

export const WEB_CORE_PULL_REQUEST_REVIEW_OPERATIONS =
  webCorePullRequestReviewOperations();
