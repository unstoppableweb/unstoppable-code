import { z } from 'zod';
import { boundedRecord } from '../../bounded-record';
import { ChatPlanReviewApprovalSchema } from '../../chat-plan-review';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { canopyJsonValueSchemaWithin } from '../../errors';
import { keyedOperationErrorSchema } from '../shared';
import { CoreChatScopeSchema } from './scope';

const id = z.string().min(1).max(512);
const segmentId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^:]+$/);
const { requestId, planId, revisionNumber } =
  ChatPlanReviewApprovalSchema.shape;
const keyedMetadata = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});

export const CORE_CHAT_PLAN_REVIEW_LIMITS = {
  instructions: 16,
  instructionId: 256,
  instructionText: 512 * 1024,
  contentKeys: 64,
  contentValueBytes: 4 * 1024 * 1024,
} as const;
const L = CORE_CHAT_PLAN_REVIEW_LIMITS;
const contentValue = canopyJsonValueSchemaWithin(L.contentValueBytes);

export function isCoreChatPlanContentValue(value: unknown): boolean {
  return contentValue.safeParse(value).success;
}

export const CoreChatPlanReviewSchema = z
  .strictObject({
    requestId,
    source: z
      .enum([
        'claude',
        'codex',
        'ollama',
        'cursor',
        'opencode',
        'copilot',
        'antigravity',
      ])
      .optional(),
    reviewMode: z.enum(['manual', 'proposal']).optional(),
    content: boundedRecord(z.record(z.string(), contentValue), L.contentKeys),
    planId: planId.optional(),
    revisionNumber: revisionNumber.optional(),
    pendingSystemInstructions: z
      .array(
        z.strictObject({
          id: z.string().min(1).max(L.instructionId),
          text: z.string().max(L.instructionText),
        }),
      )
      .max(L.instructions)
      .optional(),
  })
  .refine(
    (review) =>
      (review.planId === undefined) === (review.revisionNumber === undefined),
    { message: 'A saved plan is named with its revision.' },
  )
  .refine(
    (review) =>
      review.source !== 'opencode' ||
      (review.planId !== undefined && review.reviewMode === 'proposal'),
    { message: 'An OpenCode proposal names its saved plan.' },
  );
export type CoreChatPlanReview = z.output<typeof CoreChatPlanReviewSchema>;

const target = {
  scope: CoreChatScopeSchema,
  chatId: segmentId,
  turnRunId: id,
};

export const CoreChatPlanReviewOpenParamsSchema = z.strictObject({
  ...target,
  review: CoreChatPlanReviewSchema,
  _meta: keyedMetadata,
});
export type CoreChatPlanReviewOpenParams = z.output<
  typeof CoreChatPlanReviewOpenParamsSchema
>;
export const CoreChatPlanReviewOpenResultSchema = z.strictObject({
  outcome: z.enum(['opened', 'not_in_plan_mode']),
});
export type CoreChatPlanReviewOpenResult = z.output<
  typeof CoreChatPlanReviewOpenResultSchema
>;

export const CoreChatPlanReviewWithdrawParamsSchema = z.strictObject({
  ...target,
  withdrawalId: requestId,
  _meta: keyedMetadata,
});
export type CoreChatPlanReviewWithdrawParams = z.output<
  typeof CoreChatPlanReviewWithdrawParamsSchema
>;
export const CoreChatPlanReviewWithdrawResultSchema = z.discriminatedUnion(
  'outcome',
  [
    z.strictObject({ outcome: z.literal('withdrawn'), planId }),
    z.strictObject({ outcome: z.literal('none') }),
    z.strictObject({ outcome: z.literal('not_in_plan_mode') }),
  ],
);
export type CoreChatPlanReviewWithdrawResult = z.output<
  typeof CoreChatPlanReviewWithdrawResultSchema
>;

export function chatPlanReviewOpenKey(
  chatId: string,
  reviewRequestId: string,
): string {
  return `plan-review:${chatId}:${reviewRequestId}`;
}

export function chatPlanReviewWithdrawKey(
  chatId: string,
  withdrawalId: string,
): string {
  return `plan-review-withdraw:${chatId}:${withdrawalId}`;
}

const keyed = {
  plane: 'core',
  domain: 'chat',
  version: 1,
  placement: 'core-only',
  idempotency: 'keyed',
  requiredGrants: ['core.chat.ingest'],
  error: keyedOperationErrorSchema([
    'core.chat.scopeReadOnly',
    'core.chat.scope.deleting',
    'core.chat.scope.storageUnresolved',
    'core.chat.ingest.scopeUnserved',
    'core.chat.ingest.chatNotFound',
    'core.chat.ingest.turnNotHeld',
  ]),
} as const;

export const CORE_CHAT_PLAN_REVIEW_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.planReview.open': defineCanopyInstruction({
      ...keyed,
      params: CoreChatPlanReviewOpenParamsSchema,
      result: CoreChatPlanReviewOpenResultSchema,
    }),
    'core.chat.planReview.withdraw': defineCanopyInstruction({
      ...keyed,
      params: CoreChatPlanReviewWithdrawParamsSchema,
      result: CoreChatPlanReviewWithdrawResultSchema,
    }),
  });
