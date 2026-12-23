import type { WorkOwner } from '@canopy/protocol/llm-gateway';

/** Whose work a sign-in is asked for. */
export interface ClaudeWorkerSignInWork {
  /** The staged worker's own workspace; absent for a worker with none. */
  readonly projectId?: string;
  /** Null if the daemon could not establish ownership. Desktop omits it. */
  readonly ownerAtStage?: WorkOwner | null;
  /** Shared by retries of this stage, even if ownership later changes back. */
  ownerChanged?: true;
}

/**
 * How a policy whose sign-in check is live refuses a worker (CAN-10760). It
 * says more than `false`, which only means signed out.
 */
export class ClaudeWorkerSignInRefusedError extends Error {
  constructor(
    /**
     * Signed out; not known, so a retry may pass; or a login this work can't
     * run on.
     */
    readonly reason:
      | 'sign_in_required'
      | 'sign_in_unchecked'
      | 'sign_in_unsupported',
    /** Fixed refusal text for the free-text snapshot and retry fields only. */
    readonly detail?: string,
  ) {
    super('The Claude sign-in does not allow this worker.');
    this.name = 'ClaudeWorkerSignInRefusedError';
  }
}
