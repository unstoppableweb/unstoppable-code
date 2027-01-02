import { z } from 'zod';

const PlanReviewIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

export const ChatPlanReviewApprovalSchema = z.strictObject({
  requestId: PlanReviewIdSchema,
  planId: PlanReviewIdSchema,
  revisionNumber: z.number().int().positive(),
});

export type ChatPlanReviewApproval = z.infer<
  typeof ChatPlanReviewApprovalSchema
>;

export const TrackedPlanImplementationInputSchema = z.strictObject({
  planId: PlanReviewIdSchema,
  revisionNumber: z.number().int().positive(),
  userMessageId: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[^\s/\\\0]+$/),
  startedAt: z.iso.datetime({ offset: true }),
});

export const TrackedPlanImplementationSchema = z.union([
  TrackedPlanImplementationInputSchema,
  TrackedPlanImplementationInputSchema.extend({
    outcome: z.enum(['completed', 'failed', 'cancelled']),
    endedAt: z.iso.datetime({ offset: true }),
  }),
]);
export type TrackedPlanImplementationInput = z.infer<
  typeof TrackedPlanImplementationInputSchema
>;
export type TrackedPlanImplementation = TrackedPlanImplementationInput &
  (
    | { outcome?: never; endedAt?: never }
    | { outcome: 'completed' | 'failed' | 'cancelled'; endedAt: string }
  );

export function isPlanProposal(
  value:
    | {
        reviewMode?: unknown;
        source?: unknown;
      }
    | null
    | undefined,
): boolean {
  return value?.reviewMode !== undefined
    ? value.reviewMode === 'proposal'
    : value?.source === 'codex' || value?.source === 'opencode';
}

export const PLAN_PROPOSAL_APPROVAL_MESSAGE = 'Approved. Implement the plan.';

export const PLAN_EXIT_APPROVAL_MESSAGE = 'Approved';
