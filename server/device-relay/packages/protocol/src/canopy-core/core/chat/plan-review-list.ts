import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { PlanReviewStatusSchema, PlanSourceSchema } from '../plan/schemas';

const id = z.string().min(1).max(512);

export const CORE_CHAT_PLAN_REVIEW_LIST_LIMITS = {
  chats: 1_000,
  source: 64,
} as const;
const L = CORE_CHAT_PLAN_REVIEW_LIST_LIMITS;

export const CoreChatWaitingPlanSchema = z.strictObject({
  chatId: id,
  pendingPlanExit: z.strictObject({
    source: z.string().min(1).max(L.source).optional(),
    reviewMode: z.enum(['manual', 'proposal']).optional(),
  }),
  pendingPlanExitRequestId: id.optional(),
  trackedPlanId: id.optional(),
  trackedPlanSource: PlanSourceSchema.optional(),
  trackedPlanReviewStatus: PlanReviewStatusSchema.optional(),
  latestRevisionNumber: z.number().int().min(0).optional(),
});
export type CoreChatWaitingPlan = z.output<typeof CoreChatWaitingPlanSchema>;

export const CoreChatPlanReviewListParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
});
export type CoreChatPlanReviewListParams = z.output<
  typeof CoreChatPlanReviewListParamsSchema
>;

export const CoreChatPlanReviewListResultSchema = z.strictObject({
  plans: z.array(CoreChatWaitingPlanSchema).max(L.chats),
  unreadable: z.array(id).max(L.chats),
});
export type CoreChatPlanReviewListResult = z.output<
  typeof CoreChatPlanReviewListResultSchema
>;

export const CORE_CHAT_PLAN_REVIEW_LIST_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.planReview.list': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatPlanReviewListParamsSchema,
      result: CoreChatPlanReviewListResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(['core.chat.notFound']).optional(),
        retry: CanopyQueryRetryDirectiveSchema,
      }),
    }),
  });
