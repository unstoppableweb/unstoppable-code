import {
  AgentPortError,
  type AgentPullRequestReviewPort,
} from '@canopy/agent-actions';
import { ReviewPublishPayloadSchema } from '@canopy/protocol/canopy-core';
import { redactStructuredValue } from '@canopy/protocol/value-redaction';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import { agentPipelineOwnerContext } from '../pipelines/pipeline-owner-policy';
import {
  PUBLISH_REVIEW_CALL_TIMEOUT_MS,
  publishReviewOverWebCore,
} from '../pipelines/host-publish-review';

const PUBLISH_DEADLINE_MS = PUBLISH_REVIEW_CALL_TIMEOUT_MS * 2 + 30_000;

export const desktopPullRequestReviewPort: AgentPullRequestReviewPort<CanopyInjectedToolRuntime> =
  {
    publish: async (request, idempotencyKey, call) => {
      const scoped = call.host.worktreeActionRuntime;
      const chatId = call.scope?.chatId;
      if (!scoped || chatId === undefined)
        throw new AgentPortError(
          'invalid_target',
          'Only a project chat or workflow step can post a code review as the GitHub App.',
        );
      const owner = await agentPipelineOwnerContext({
        projectId: scoped.projectId,
        worktreeId: scoped.worktreeId,
      });
      if ('refusal' in owner)
        throw new AgentPortError('owner_context_unavailable', owner.refusal);
      const { pipelineExecutionId, reviewSecretValues } = scoped;
      if (pipelineExecutionId !== undefined && reviewSecretValues === undefined)
        throw new AgentPortError(
          'invalid_target',
          "This workflow step's secrets could not be read, so nothing was posted.",
        );
      const masked = ReviewPublishPayloadSchema.safeParse(
        redactStructuredValue(request.payload, reviewSecretValues ?? []),
      );
      if (!masked.success)
        throw new AgentPortError(
          'invalid_target',
          'Masking a secret left this review incomplete, so nothing was posted. Remove the secret and try again.',
        );
      try {
        return await publishReviewOverWebCore(
          {
            owner: owner.owner,
            pr: request.pr,
            reviewedHead: request.reviewedHead,
            reviewedUncommitted: request.reviewedUncommitted,
            payload: masked.data,
            approvalFacts: request.approvalFacts,
            executionRef: pipelineExecutionId ?? `agent-chat:${chatId}`,
            idempotencyKey,
          },
          AbortSignal.timeout(PUBLISH_DEADLINE_MS),
        );
      } catch {
        return { status: 'failed', reason: 'outcome_unknown' };
      }
    },
  };
