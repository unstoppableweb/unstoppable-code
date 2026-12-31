import type { ChatResolvePlanExitOutcome } from './chat-recovery-client';

export type PlanApprovalFailure =
  | Exclude<ChatResolvePlanExitOutcome, 'started'>
  | 'disconnected';

const PLAN_APPROVAL_ERRORS: Record<PlanApprovalFailure, string> = {
  conflict:
    'This plan was already answered, changed, or the chat is still running. Check the latest plan and try again.',
  approved_not_started:
    'The plan is approved but work didn’t start. Send a message to start it.',
  rejected: 'This plan can’t be approved from here.',
  disconnected: 'Reconnect to approve this plan.',
};

export class PlanApprovalOutcomeError extends Error {
  readonly persistsAfterReview: boolean;
  constructor(outcome: PlanApprovalFailure) {
    super(PLAN_APPROVAL_ERRORS[outcome]);
    this.name = 'PlanApprovalOutcomeError';
    this.persistsAfterReview = outcome === 'approved_not_started';
  }
}
