import { CoreApiError } from '@/lib/agentic-core/core-facade';
import type { StartSessionInput } from '@/lib/agentic-core/types';

export interface CoreSessionAccountFacts {
  readonly coreBillingProfileId: string;
  readonly accountExternalId: string;
}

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

export function definitivelyRejectedProvisioning(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    [400, 401, 403, 404, 422].includes(error.status)
  );
}
