import type {
  ChatResolvePlanExitArgs,
  ChatResolvePlanExitOutcome,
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

/** A projected review from a source this client answers; `null` otherwise. */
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

type PlanApprovalFailure =
  | Exclude<ChatResolvePlanExitOutcome, 'started'>
  | 'disconnected';

/** What the composer's approval error row says for each failure. */
const PLAN_APPROVAL_ERRORS: Record<PlanApprovalFailure, string> = {
  conflict:
    'This plan was already answered, changed, or the chat is still running. Check the latest plan and try again.',
  approved_not_started:
    'The plan is approved but work didn’t start. Send a message to start it.',
  rejected: 'This plan can’t be approved from here.',
  disconnected: 'Reconnect to approve this plan.',
};

/**
 * A plan approval that didn't start the work, carrying the copy the
 * composer shows. `approved_not_started` clears the review on the computer,
 * so its message must stay visible after the prompt goes away.
 */
export class PlanApprovalOutcomeError extends Error {
  readonly persistsAfterReview: boolean;
  constructor(outcome: PlanApprovalFailure) {
    super(PLAN_APPROVAL_ERRORS[outcome]);
    this.name = 'PlanApprovalOutcomeError';
    this.persistsAfterReview = outcome === 'approved_not_started';
  }
}

export interface RemoteControlPlanApprovalPorts {
  /** The atomic OpenCode approval send. */
  readonly send:
    | ((
        text: string,
        context: { planReviewApproval: ChatPlanReviewApproval },
      ) => void | Promise<void>)
    | undefined;
  /** The paired computer's `chat.resolvePlanExit`, for a Claude/Codex/Ollama plan exit. */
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

/**
 * Approve the reviewed plan. An OpenCode proposal keeps its atomic
 * `planReviewApproval` send; any other source runs desktop's review sequence
 * on the computer. A non-started outcome throws so the composer shows it.
 */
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
