// ---------------------------------------------------------------------------
// The cloud chat pull request review port (CAN-6989): `pull_request.review.
// publish` from a cloud chat posts a code review as the GitHub App through
// the same publisher `core.pullRequest.review.publish` and cloud runs use.
//
// The actor is the chat's owner and the review's owner is the calling chat's
// project owner, both from the trusted host, never the payload. The publisher
// checks the rollout flag, the owner's installation, the repository, the
// pull request's head, the approval policy and the requester's write access
// itself, and never throws.
// ---------------------------------------------------------------------------

import 'server-only';
import type { AgentPullRequestReviewPort } from '@canopy/agent-actions';
import type { publishReview } from '@/lib/github/review-publisher';
import type { WebAgentActionHost } from './host-context';
import { projectOwnerContext } from './web-pipelines-port';

/** What the port runs on; tests replace it. */
export interface WebPullRequestReviewPortDeps {
  readonly publish: typeof publishReview;
}

// Loaded lazily: the publisher loads Prisma and the GitHub App client, which
// the agent-actions surface does not need until a review is posted.
const DEFAULT_DEPS: WebPullRequestReviewPortDeps = {
  publish: async (input) =>
    (await import('@/lib/github/review-publisher')).publishReview(input),
};

export function createWebPullRequestReviewPort(
  deps: WebPullRequestReviewPortDeps = DEFAULT_DEPS,
): AgentPullRequestReviewPort<WebAgentActionHost> {
  return {
    publish: (request, idempotencyKey, call) =>
      deps.publish({
        actor: { userId: call.host.user.id },
        runOwner: projectOwnerContext(
          call.host.chat.workspaceOwnerOrganization?.externalId ?? null,
          call.host.user.personalOrganizationExternalId ?? null,
        ),
        pr: request.pr,
        reviewedHead: request.reviewedHead,
        reviewedUncommitted: request.reviewedUncommitted,
        payload: request.payload,
        approvalFacts: request.approvalFacts,
        executionRef: `agent-chat:${call.host.chat.chatId}`,
        idempotencyKey,
      }),
  };
}

export const webPullRequestReviewPort = createWebPullRequestReviewPort();
