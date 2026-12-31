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
