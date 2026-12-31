import {
  PlanApprovalOutcomeError,
  type ChatResolvePlanExitArgs,
  type ChatResolvePlanExitOutcome,
} from '@canopy/app-core';
import { PLAN_PROPOSAL_APPROVAL_MESSAGE } from '@canopy/protocol/canopy-core';
import {
  ChatPlanReviewApprovalSchema,
  isRemoteControlPlanReviewSource,
  type ChatPlanReviewApproval,
  type RemoteControlChatPlanReview,
} from '@canopy/protocol/remote-control/shell';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function pickPlanReview(
  raw: Record<string, unknown>,
): RemoteControlChatPlanReview | null | undefined {
  if (raw.planReview === undefined) return undefined;
  if (!isObject(raw.planReview)) return null;
  const { source, ...identity } = raw.planReview;
  if (!isRemoteControlPlanReviewSource(source)) return null;
  const parsed = ChatPlanReviewApprovalSchema.safeParse(identity);
  return parsed.success ? { source, ...parsed.data } : null;
}

export interface RemoteControlPlanApprovalPorts {
  readonly send:
    | ((
        text: string,
        context: { planReviewApproval: ChatPlanReviewApproval },
      ) => void | Promise<void>)
    | undefined;
  readonly resolvePlanExit:
    | ((
        args: ChatResolvePlanExitArgs,
      ) => Promise<{ readonly outcome: ChatResolvePlanExitOutcome }>)
    | undefined;
  readonly target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  } | null;
}

export async function approveRemoteControlPlan(
  ports: RemoteControlPlanApprovalPorts,
  review: RemoteControlChatPlanReview,
  approval: ChatPlanReviewApproval,
): Promise<void> {
  if (review.source === 'opencode') {
    if (!ports.send) throw new PlanApprovalOutcomeError('disconnected');
    await ports.send(PLAN_PROPOSAL_APPROVAL_MESSAGE, {
      planReviewApproval: approval,
    });
    return;
  }
  if (!ports.resolvePlanExit || !ports.target)
    throw new PlanApprovalOutcomeError('disconnected');
  const { outcome } = await ports.resolvePlanExit({
    ...ports.target,
    approval,
  });
  if (outcome !== 'started') throw new PlanApprovalOutcomeError(outcome);
}
