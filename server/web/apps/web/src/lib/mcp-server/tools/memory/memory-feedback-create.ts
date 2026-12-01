import {
  MEMORY_FEEDBACK_COMMENT_MAX_CHARS,
  MEMORY_FEEDBACK_RATINGS,
} from '@canopy/protocol';
import { z } from 'zod';
import { isMemorySearchAllowed } from '@/lib/memory/config';
import {
  getFactFeedbackState,
  type RecordFactFeedbackResult,
} from '@/lib/memory/feedback';
import { recordConnectionFactFeedback } from '@/lib/memory/connection-feedback';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import {
  readToolReceipt,
  runWithToolReceipt,
  type ToolReceiptResource,
} from '../../tool-receipts';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
} from '../../tool-errors';
import { safeDisplayName } from '../../display-name';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  idempotencyKeySchema,
  ORGANIZATION_TARGET_RESOLVER,
  organizationIdSchema,
} from '../org/common';
import { resolveMemoryTarget } from './common';

const commentSchema = z
  .string()
  .max(MEMORY_FEEDBACK_COMMENT_MAX_CHARS)
  .refine((comment) => comment.trim().length > 0)
  .transform((comment) => comment.trim());

const inputSchema = z
  .strictObject({
    organizationId: organizationIdSchema,
    searchId: organizationIdSchema,
    factId: organizationIdSchema,
    rating: z.enum(MEMORY_FEEDBACK_RATINGS).optional(),
    comment: commentSchema.optional(),
    idempotencyKey: idempotencyKeySchema,
  })
  .refine(
    (input) => input.rating !== undefined || input.comment !== undefined,
    {
      message: 'Provide a rating or comment.',
      path: ['rating'],
    },
  );

type CreateInput = z.infer<typeof inputSchema>;

const feedbackSchema = z.strictObject({
  rating: z.enum(MEMORY_FEEDBACK_RATINGS).optional(),
  comment: z.string().optional(),
  createdAt: z.iso.datetime(),
});

const outputSchema = z.strictObject({
  recorded: z.boolean(),
  feedback: feedbackSchema.optional(),
});

type FeedbackOutput = z.infer<typeof outputSchema>;

function feedbackOutcome(
  output: FeedbackOutput,
): ToolServiceOutcome<FeedbackOutput> {
  return {
    ok: true,
    output,
    text: output.recorded
      ? 'Memory feedback was recorded.'
      : 'No memory feedback was recorded.',
  };
}

function toFeedbackOutput(result: RecordFactFeedbackResult): FeedbackOutput {
  return {
    recorded: result.recorded,
    ...(result.feedback === undefined
      ? {}
      : { feedback: { ...result.feedback } }),
  };
}

async function prepareFeedback(
  input: CreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  try {
    const resolved = await resolveMemoryTarget(
      context,
      input.organizationId,
      'write',
    );
    if (!resolved.ok) return resolved;
    if (resolved.organization === null) {
      return { ok: true, resolvedTargets: [] };
    }
    return {
      ok: true,
      resolvedTargets: [
        {
          resourceKind: 'organization',
          displayName: safeDisplayName(resolved.organization.name),
        },
      ],
    };
  } catch {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'Memory feedback could not be prepared.',
      ),
    };
  }
}

async function rebuildFeedback(
  organizationId: string,
  input: CreateInput,
  resource: ToolReceiptResource,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<FeedbackOutput>> {
  if (
    (resource.kind !== 'memory_feedback' &&
      resource.kind !== 'memory_feedback_existing') ||
    resource.externalId !== input.searchId
  ) {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'Memory feedback could not be loaded.',
      ),
    };
  }

  const resolved = await resolveMemoryTarget(context, organizationId, 'write');
  if (!resolved.ok) return resolved;
  if (
    resolved.organization === null ||
    !(await isMemorySearchAllowed(
      resolved.organization.id,
      resolved.organization.externalId,
    ))
  ) {
    return feedbackOutcome({ recorded: false });
  }

  const state = await getFactFeedbackState({
    organizationId: resolved.organization.id,
    userId: context.user.id,
    searchId: input.searchId,
    factId: input.factId,
  });
  if (resource.kind === 'memory_feedback_existing') {
    return feedbackOutcome(
      state.feedback === undefined
        ? { recorded: false }
        : { recorded: false, feedback: { ...state.feedback } },
    );
  }
  return feedbackOutcome(
    state.feedback === undefined
      ? { recorded: false }
      : { recorded: true, feedback: { ...state.feedback } },
  );
}

/** Records feedback once for a connection user's memory-search occurrence. */
export const memoryFeedbackCreate = defineTool({
  name: 'memory_feedback_create',
  server: 'account',
  title: 'Record memory feedback',
  description:
    'Records feedback about a memory fact from an earlier search in the selected organization.',
  group: 'memory',
  access: 'write',
  requiredScope: 'memory:write',
  minOrganizationRole: 'MEMBER',
  lapsedOrganization: 'requires_teams',
  backingStatus: 'partial',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Record feedback about memory in {organization}',
    effects: ['Stores your feedback for the selected memory fact.'],
    targetResolvers: [ORGANIZATION_TARGET_RESOLVER],
  },
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  idempotency: 'keyed',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/memory/memory-feedback-create.test.ts',
    testCase:
      'matches the memory feedback route authorization and replays one occurrence safely',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: inputSchema,
  output: outputSchema,
  prepare: prepareFeedback,
  reconcile: async (
    input: CreateInput,
    context: ServerAuthorizedToolContext,
  ) => {
    try {
      const resolved = await resolveMemoryTarget(
        context,
        input.organizationId,
        'write',
      );
      if (!resolved.ok) return toolErrorResult(resolved.error);
      if (
        resolved.organization === null ||
        !(await isMemorySearchAllowed(
          resolved.organization.id,
          resolved.organization.externalId,
        ))
      ) {
        return toolSuccessResult(
          { recorded: false },
          'No memory feedback was recorded.',
        );
      }

      const resource = await readToolReceipt(
        context,
        'memory_feedback_create',
        input.idempotencyKey,
        input,
      );
      if (resource === null) return null;
      const rebuilt = await rebuildFeedback(
        input.organizationId,
        input,
        resource,
        context,
      );
      return rebuilt.ok
        ? toolSuccessResult(rebuilt.output, rebuilt.text)
        : toolErrorResult(rebuilt.error);
    } catch {
      return toolErrorResult(
        toolError('internal_error', 'Memory feedback could not be loaded.'),
      );
    }
  },
  run: async (
    input: CreateInput,
    context: ServerAuthorizedToolContext,
  ): Promise<ToolServiceOutcome<FeedbackOutput>> => {
    try {
      const resolved = await resolveMemoryTarget(
        context,
        input.organizationId,
        'write',
      );
      if (!resolved.ok) return resolved;
      if (resolved.organization === null) {
        return feedbackOutcome({ recorded: false });
      }

      return await runWithToolReceipt<FeedbackOutput>(
        context,
        {
          toolName: 'memory_feedback_create',
          key: input.idempotencyKey,
          arguments: input,
        },
        async (onCommit) => {
          const result = await recordConnectionFactFeedback(context, {
            organizationExternalId: input.organizationId,
            searchId: input.searchId,
            factId: input.factId,
            rating: input.rating,
            comment: input.comment,
            onCommit,
          });
          // No-effect false results have no commit hook, so retries re-check eligibility.
          return result.ok
            ? feedbackOutcome(toFeedbackOutput(result.output))
            : result;
        },
        (resource) =>
          rebuildFeedback(input.organizationId, input, resource, context),
      );
    } catch {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'Memory feedback could not be recorded.',
        ),
      };
    }
  },
});
