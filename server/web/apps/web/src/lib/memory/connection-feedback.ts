import type { MemoryFeedbackRating } from '@canopy/protocol';
import { isMemorySearchAllowed } from '@/lib/memory/config';
import { consumeMemoryFeedbackRateLimit } from '@/lib/memory/rate-limit';
import {
  recordFactFeedback,
  type FactFeedbackCommitHook,
  type RecordFactFeedbackResult,
} from '@/lib/memory/feedback';
import { requireMembership } from '@/lib/teams/team-service';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { toolError } from '@/lib/mcp-server/tool-errors';
import type { ToolServiceOutcome } from '@/lib/mcp-server/define-tool';
import type { ServerAuthorizedToolContext } from '@/lib/mcp-server/types';

export interface ConnectionFactFeedbackInput {
  organizationExternalId: string;
  searchId: string;
  factId: string;
  rating?: MemoryFeedbackRating;
  comment?: string;
  onCommit?: FactFeedbackCommitHook;
}

function successful(
  result: RecordFactFeedbackResult,
): ToolServiceOutcome<RecordFactFeedbackResult> {
  return {
    ok: true,
    output: result,
    text: result.recorded
      ? 'Memory feedback was recorded.'
      : 'No memory feedback was recorded.',
  };
}

/** Records feedback only for the connection user and an eligible organization. */
export async function recordConnectionFactFeedback(
  context: ServerAuthorizedToolContext,
  input: ConnectionFactFeedbackInput,
): Promise<ToolServiceOutcome<RecordFactFeedbackResult>> {
  let membership: Awaited<ReturnType<typeof requireMembership>>;
  try {
    membership = await requireMembership(
      context.user.id,
      input.organizationExternalId,
    );
  } catch (error) {
    if (error instanceof TeamServiceError && error.status === 404) {
      return successful({ recorded: false });
    }
    throw error;
  }

  if (
    !(await isMemorySearchAllowed(membership.orgId, membership.orgExternalId))
  ) {
    return successful({ recorded: false });
  }

  const rateLimit = consumeMemoryFeedbackRateLimit(context.user.id);
  if (rateLimit.limited) {
    return {
      ok: false,
      error: toolError('rate_limited', 'Memory feedback rate limit exceeded.', {
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      }),
    };
  }

  const feedbackInput = {
    organizationId: membership.orgId,
    userId: context.user.id,
    searchId: input.searchId,
    factId: input.factId,
    rating: input.rating,
    comment: input.comment,
  };
  const result =
    input.onCommit === undefined
      ? await recordFactFeedback(feedbackInput)
      : await recordFactFeedback(feedbackInput, {
          onCommit: input.onCommit,
        });
  return successful(result);
}
