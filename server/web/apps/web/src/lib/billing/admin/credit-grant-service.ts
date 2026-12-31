import { adminAdjust } from '../ledger-service';
import { LedgerServiceError } from '../ledger-errors';
import { resolveBillingOwner } from './account-resolver';
import { BillingAdminServiceError } from './errors';

export interface GrantCreditsResult {
  ownerExternalId: string;
  amountCredits: number;
  balanceAfterCredits: number;
  transactionType: string;
  reason: string;
  createdAt: string;
  idempotent: boolean;
}

export async function grantCredits(
  externalId: string,
  amountCredits: number,
  reason: string,
  adminId: number,
  idempotencyKey?: string,
): Promise<GrantCreditsResult> {
  if (!Number.isFinite(amountCredits) || amountCredits === 0) {
    throw new BillingAdminServiceError(
      400,
      'amountCredits must be a non-zero finite number',
    );
  }
  const trimmedReason = reason.trim();
  if (trimmedReason.length === 0) {
    throw new BillingAdminServiceError(400, 'reason is required');
  }

  const owner = await resolveBillingOwner(externalId);

  try {
    const result = await adminAdjust({
      owner: owner.owner,
      amountCredits,
      reason: trimmedReason,
      grantedByAdminId: adminId,
      idempotencyKey,
    });
    return {
      ownerExternalId: owner.externalId,
      amountCredits: result.amountCredits,
      balanceAfterCredits: result.balanceAfterCredits,
      transactionType: result.transactionType,
      reason: result.reason,
      createdAt: result.createdAt.toISOString(),
      idempotent: result.idempotent,
    };
  } catch (error) {
    if (error instanceof LedgerServiceError) {
      throw new BillingAdminServiceError(error.status, error.message);
    }
    throw error;
  }
}
