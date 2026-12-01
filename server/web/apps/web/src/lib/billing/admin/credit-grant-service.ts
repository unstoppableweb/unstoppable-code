// ---------------------------------------------------------------------------
// Billing admin — credit grant service (CAN-1029 / T14).
//
// The admin "set balance analog": grant (positive) or claw back (negative) AI
// credits. Resolves the numeric ledger owner, then delegates to the signed
// `adminAdjust` on `ledger-service` (which stamps `grantedByAdminId` and rejects
// an adjustment that would overdraft the wallet). LedgerServiceError failures are
// remapped to BillingAdminServiceError so the tool layer serializes uniformly.
// ---------------------------------------------------------------------------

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
  // True when a caller-supplied idempotency key matched an existing ledger row,
  // so this request was a replay and no new adjustment was applied (CAN-1540).
  idempotent: boolean;
}

export async function grantCredits(
  externalId: string,
  amountCredits: number,
  reason: string,
  adminId: number,
  // Optional request-level idempotency key (CAN-1540). Header-borne on the admin
  // route; a replay returns the existing row with `idempotent: true`.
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
