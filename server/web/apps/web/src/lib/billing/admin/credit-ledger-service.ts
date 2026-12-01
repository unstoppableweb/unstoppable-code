// ---------------------------------------------------------------------------
// Billing admin — credit ledger read service (CAN-2300).
//
// The staff-side counterpart of `credit-grant-service.ts`: resolve the numeric
// ledger owner from an account identifier, then read the PRIVILEGED ledger page
// (safe `description` plus the raw `internalReason` / `transactionType` /
// `grantedByAdminId` audit fields). `LedgerServiceError` failures are remapped
// to `BillingAdminServiceError` so the route layer serializes uniformly.
//
// The customer-facing `description` deliberately suppresses admin free text
// (see `describeLedgerEntry`); `internalReason` is how staff recover it.
// ---------------------------------------------------------------------------

import type { AiCreditsAdminLedgerPage } from '@canopy/protocol';

import {
  getAdminLedgerPage,
  type LedgerPageOpts,
} from '../ledger-history-service';
import { LedgerServiceError } from '../ledger-errors';
import { resolveBillingOwner } from './account-resolver';
import { BillingAdminServiceError } from './errors';

export async function getAccountCreditLedger(
  externalId: string,
  opts?: LedgerPageOpts,
): Promise<AiCreditsAdminLedgerPage> {
  const resolved = await resolveBillingOwner(externalId);

  try {
    // `ResolvedOwner.email` is null for organizations (an org has no email of
    // its own), so fall back to the resolved externalId — the page `email` is a
    // display hint only; the ledger is keyed on the owner.
    return await getAdminLedgerPage(
      resolved.owner,
      resolved.email ?? resolved.externalId,
      opts,
    );
  } catch (error) {
    if (error instanceof LedgerServiceError) {
      throw new BillingAdminServiceError(error.status, error.message);
    }
    throw error;
  }
}
