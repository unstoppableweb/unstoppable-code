import 'server-only';
import type { AgentPullRequestReviewPort } from '@canopy/agent-actions';
import type { publishReview } from '@/lib/github/review-publisher';
import type { WebAgentActionHost } from './host-context';
import { projectOwnerContext } from './web-pipelines-port';

export interface WebPullRequestReviewPortDeps {
  readonly publish: typeof publishReview;
}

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
