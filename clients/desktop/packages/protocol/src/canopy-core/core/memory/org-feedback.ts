import { z } from 'zod';

import {
  MEMORY_FEEDBACK_COMMENT_MAX_CHARS,
  MEMORY_FEEDBACK_RATINGS,
} from '../../../memory';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { MEMORY_GRANTS } from './operations';

export const CORE_MEMORY_ORG_FEEDBACK_OPERATION =
  'core.memory.orgFeedback.get' as const;

// core-daemon's bounded Cloud GET retry for this query (mirrors main's Cloud
// read retry): each attempt is capped at the attempt timeout, the backoff
// between attempts is the fixed wait or the server's Retry-After capped at
// the max, and there is one more attempt than waits.
export const ORG_MEMORY_FEEDBACK_CLOUD_ATTEMPT_TIMEOUT_MS = 4_000;
export const ORG_MEMORY_FEEDBACK_CLOUD_RETRY_WAITS_MS: readonly number[] = [
  400, 1_500,
];
export const ORG_MEMORY_FEEDBACK_CLOUD_MAX_RETRY_AFTER_MS = 5_000;
/** Worst-case time core-daemon may spend on Cloud GET attempts and backoff. */
export const ORG_MEMORY_FEEDBACK_CLOUD_RETRY_BUDGET_MS =
  (ORG_MEMORY_FEEDBACK_CLOUD_RETRY_WAITS_MS.length + 1) *
    ORG_MEMORY_FEEDBACK_CLOUD_ATTEMPT_TIMEOUT_MS +
  ORG_MEMORY_FEEDBACK_CLOUD_RETRY_WAITS_MS.reduce(
    (total, waitMs) =>
      total + Math.max(waitMs, ORG_MEMORY_FEEDBACK_CLOUD_MAX_RETRY_AFTER_MS),
    0,
  );

export const CoreMemoryOrgFeedbackGetParamsSchema = z.strictObject({
  organizationExternalId: z.uuid(),
  searchId: z.uuid(),
  factId: z.uuid(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CoreMemoryFactFeedbackSchema = z.strictObject({
  rating: z.enum(MEMORY_FEEDBACK_RATINGS).optional(),
  comment: z.string().max(MEMORY_FEEDBACK_COMMENT_MAX_CHARS).optional(),
  createdAt: z.iso.datetime({ offset: true }),
});

export const CoreMemoryOrgFeedbackGetResultSchema = z.strictObject({
  feedback: CoreMemoryFactFeedbackSchema.nullable(),
  canSubmit: z.boolean(),
});

// Standard error kinds plus the runtime outcomeUnknown code when a reply
// cannot be confirmed after dispatch.
const OrgMemoryFeedbackErrorSchema = CanopyErrorPayloadSchema.omit({
  code: true,
}).extend({
  code: z.literal(CANOPY_OUTCOME_UNKNOWN_CODE).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_MEMORY_ORG_FEEDBACK_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.memory.orgFeedback.get': defineCanopyQuery({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MEMORY_GRANTS.read],
      params: CoreMemoryOrgFeedbackGetParamsSchema,
      result: CoreMemoryOrgFeedbackGetResultSchema,
      error: OrgMemoryFeedbackErrorSchema,
    }),
  });

export type CoreMemoryOrgFeedbackGetParams = z.output<
  typeof CoreMemoryOrgFeedbackGetParamsSchema
>;
export type CoreMemoryFactFeedback = z.output<
  typeof CoreMemoryFactFeedbackSchema
>;
export type CoreMemoryOrgFeedbackGetResult = z.output<
  typeof CoreMemoryOrgFeedbackGetResultSchema
>;
