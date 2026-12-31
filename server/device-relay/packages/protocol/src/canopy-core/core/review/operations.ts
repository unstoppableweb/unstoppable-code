import { z } from 'zod';

import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  ReviewArmParamsSchema,
  ReviewCommentReplyParamsSchema,
  ReviewCommentResolveParamsSchema,
  ReviewCommentUpsertParamsSchema,
  ReviewCreateParamsSchema,
  ReviewEventSchema,
  ReviewEventsParamsSchema,
  ReviewGenerationResultSchema,
  ReviewGetParamsSchema,
  ReviewGetResultSchema,
  ReviewStateFailureSchema,
  ReviewViewSetOpenParamsSchema,
  ReviewViewSetOpenResultSchema,
  ReviewWriteResultSchema,
} from './schemas';

export const REVIEW_GRANTS = {
  read: 'core.review.read',
  write: 'core.review.write',
} as const;

export const REVIEW_ERROR_REASONS = [
  'THREAD_NOT_FOUND',
  'THREAD_NOT_SUBMITTED',
  'STOPPED',
  'MODEL_UNAVAILABLE',
  'DAMAGED_STATE',
  'UNTRACKED_BASE',
] as const;
export type ReviewErrorReason = (typeof REVIEW_ERROR_REASONS)[number];

export const REVIEW_ERROR_CODES = {
  THREAD_NOT_FOUND: 'core.review.threadNotFound',
  THREAD_NOT_SUBMITTED: 'core.review.threadNotSubmitted',
  STOPPED: 'core.review.stopped',
  MODEL_UNAVAILABLE: 'core.review.modelUnavailable',
  DAMAGED_STATE: 'core.review.damagedState',
  UNTRACKED_BASE: 'core.review.untrackedBase',
} as const satisfies Record<ReviewErrorReason, string>;

export const ReviewOperationErrorDetailsSchema = z.strictObject({
  reason: z.enum(REVIEW_ERROR_REASONS).exclude(['UNTRACKED_BASE']),
  stateFailure: ReviewStateFailureSchema.optional(),
});
export type ReviewOperationErrorDetails = z.output<
  typeof ReviewOperationErrorDetailsSchema
>;

const reviewErrorCode = z.enum([
  REVIEW_ERROR_CODES.THREAD_NOT_FOUND,
  REVIEW_ERROR_CODES.THREAD_NOT_SUBMITTED,
  REVIEW_ERROR_CODES.STOPPED,
  REVIEW_ERROR_CODES.MODEL_UNAVAILABLE,
  REVIEW_ERROR_CODES.DAMAGED_STATE,
  REVIEW_ERROR_CODES.UNTRACKED_BASE,
]);

export const ReviewQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: reviewErrorCode
    .exclude([
      REVIEW_ERROR_CODES.DAMAGED_STATE,
      REVIEW_ERROR_CODES.UNTRACKED_BASE,
    ])
    .optional(),
  details: z
    .strictObject({
      reason: z
        .enum(REVIEW_ERROR_REASONS)
        .exclude(['DAMAGED_STATE', 'UNTRACKED_BASE']),
    })
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const ReviewGetErrorSchema = CanopyErrorPayloadSchema.extend({
  code: reviewErrorCode.exclude([REVIEW_ERROR_CODES.DAMAGED_STATE]).optional(),
  details: z
    .strictObject({
      reason: z.enum(REVIEW_ERROR_REASONS).exclude(['DAMAGED_STATE']),
    })
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const ReviewInstructionErrorSchema = CanopyErrorPayloadSchema.extend({
  code: reviewErrorCode.exclude([REVIEW_ERROR_CODES.UNTRACKED_BASE]).optional(),
  details: ReviewOperationErrorDetailsSchema.optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const ReviewEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const ReviewEventsEndSchema = CanopyStreamEndSchema.extend({
  error: ReviewQueryErrorSchema.nullable(),
});

const review = {
  plane: 'core',
  domain: 'review',
  version: 1,
  placement: 'core-only',
} as const;

export const CORE_REVIEW_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.review.get': defineCanopyQuery({
    ...review,
    params: ReviewGetParamsSchema,
    result: ReviewGetResultSchema,
    error: ReviewGetErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [REVIEW_GRANTS.read],
  }),
});

export const CORE_REVIEW_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.review.arm': defineCanopyInstruction({
      ...review,
      params: ReviewArmParamsSchema,
      result: ReviewGenerationResultSchema,
      error: ReviewInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [REVIEW_GRANTS.write],
    }),
    'core.review.create': defineCanopyInstruction({
      ...review,
      params: ReviewCreateParamsSchema,
      result: ReviewGenerationResultSchema,
      error: ReviewInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [REVIEW_GRANTS.write],
    }),
    'core.review.comment.upsert': defineCanopyInstruction({
      ...review,
      params: ReviewCommentUpsertParamsSchema,
      result: ReviewWriteResultSchema,
      error: ReviewInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [REVIEW_GRANTS.write],
    }),
    'core.review.comment.reply': defineCanopyInstruction({
      ...review,
      params: ReviewCommentReplyParamsSchema,
      result: ReviewWriteResultSchema,
      error: ReviewInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [REVIEW_GRANTS.write],
    }),
    'core.review.comment.resolve': defineCanopyInstruction({
      ...review,
      params: ReviewCommentResolveParamsSchema,
      result: ReviewWriteResultSchema,
      error: ReviewInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [REVIEW_GRANTS.write],
    }),
    'core.review.view.setOpen': defineCanopyInstruction({
      ...review,
      params: ReviewViewSetOpenParamsSchema,
      result: ReviewViewSetOpenResultSchema,
      error: ReviewQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [REVIEW_GRANTS.write],
    }),
  });

export const CORE_REVIEW_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.review.events': defineCanopyStream({
      ...review,
      idempotency: 'inherent',
      requiredGrants: [REVIEW_GRANTS.read],
      params: ReviewEventsParamsSchema,
      openResult: ReviewEventsOpenResultSchema,
      item: ReviewEventSchema,
      end: ReviewEventsEndSchema,
      error: ReviewQueryErrorSchema,
    }),
  },
);
