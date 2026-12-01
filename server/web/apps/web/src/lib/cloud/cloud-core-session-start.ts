// ---------------------------------------------------------------------------
// The parts of starting a Core agent session that every cloud path shares.
// Server-only.
//
// A chat session (`startCoreSession`) and a worktree's git control session
// (`cloud-worktree-git-session.ts`) bill the same way and classify a failed
// start the same way. Keeping the two rules here means a second path cannot
// grow its own billing identity or its own idea of "Core definitely did not
// create the session".
// ---------------------------------------------------------------------------

import { CoreApiError } from '@/lib/agentic-core/core-facade';
import type { StartSessionInput } from '@/lib/agentic-core/types';

/** The account facts a session start is billed under. */
export interface CoreSessionAccountFacts {
  /** The cloud account's Core billing profile. */
  readonly coreBillingProfileId: string;
  /** The cloud account's stable external id (survives a guest transfer). */
  readonly accountExternalId: string;
}

/** The verified owner Core requests a scoped billing token for. */
export interface CoreSessionBillingOwner {
  readonly billingOwnerEmail?: string;
  readonly billingOwnerExternalId?: string;
}

export type CoreSessionBillingFields = Pick<
  StartSessionInput,
  | 'contextAccountBillingProfileId'
  | 'billingAccountExternalId'
  | 'billingOwnerExternalId'
  | 'billingOwnerEmail'
>;

/**
 * The billing identity of a session start. Owner fields are omitted, not
 * blanked, when the caller has none.
 */
export function coreSessionBillingFields(
  account: CoreSessionAccountFacts,
  owner: CoreSessionBillingOwner,
): CoreSessionBillingFields {
  return {
    contextAccountBillingProfileId: account.coreBillingProfileId,
    billingAccountExternalId: account.accountExternalId,
    ...(owner.billingOwnerExternalId === undefined
      ? {}
      : { billingOwnerExternalId: owner.billingOwnerExternalId }),
    ...(owner.billingOwnerEmail === undefined
      ? {}
      : { billingOwnerEmail: owner.billingOwnerEmail }),
  };
}

/**
 * Whether a failed start was refused outright, so Core created nothing under
 * the idempotency key. Anything else (a timeout, a 5xx, an in-flight
 * duplicate, a lost response) is ambiguous: the session may exist.
 */
export function definitivelyRejectedProvisioning(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    [400, 401, 403, 404, 422].includes(error.status)
  );
}
