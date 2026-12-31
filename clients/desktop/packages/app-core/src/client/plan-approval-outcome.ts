import type { ChatResolvePlanExitOutcome } from './chat-recovery-client';

/** A plan approval that didn't start the work, or never reached the computer. */
export type PlanApprovalFailure =
  | Exclude<ChatResolvePlanExitOutcome, 'started'>
  | 'disconnected';

/**
 * What the composer says for each failure, the same in web Remote Control
 * and a paired chat in the desktop main window.
 */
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
