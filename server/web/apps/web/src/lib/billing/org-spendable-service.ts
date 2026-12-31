import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';

import type { OrgAiCreditsSpendable } from '@canopy/protocol';

import { findOrCreateBillingAccount } from './account-service';
import { getMonthlyAutoTopUpSpendUsd, toSettings } from './auto-top-up-service';
import { getRawBalance, usdFromCredits } from './ledger-service';
import {
  LEGACY_BILLING_ACTIVE,
  LEGACY_ORG_CREDIT_POOL_CAPABLE,
} from './legacy-wire-constants';
import type { LedgerOwner } from './ledger-types';
import { requireMembership } from '../teams/team-service';
import { canEditOrg } from '../teams/team-permissions';

export async function getOrgSpendableHeadroom(
  actor: { id: number },
  orgExternalId: string,
  opts?: { now?: Date },
): Promise<OrgAiCreditsSpendable> {
  const now = opts?.now ?? new Date();
  const membership = await requireMembership(actor.id, orgExternalId);
  assertNotPersonalOrganization(membership);
  const owner: LedgerOwner = { organizationId: membership.orgId };

  const [balanceCredits, account] = await Promise.all([
    getRawBalance(owner),
    findOrCreateBillingAccount(owner),
  ]);
  const autoTopUp = toSettings(account);
  const monthlySpentUsd = autoTopUp.enabled
    ? await getMonthlyAutoTopUpSpendUsd(owner, { now })
    : 0;

  const hasBalanceNow = balanceCredits > 0;

  const canReplenish =
    autoTopUp.enabled &&
    autoTopUp.amountUsd != null &&
    autoTopUp.amountUsd > 0 &&
    account.defaultPaymentMethodId != null &&
    autoTopUp.disabledReason == null &&
    (autoTopUp.maxMonthlyUsd == null ||
      monthlySpentUsd + autoTopUp.amountUsd <= autoTopUp.maxMonthlyUsd);

  const hasSpendableHeadroom = hasBalanceNow;

  return {
    hasSpendableHeadroom,
    hasBalanceNow,
    canReplenish,
    orgCreditPoolCapable: LEGACY_ORG_CREDIT_POOL_CAPABLE,
    ...(canEditOrg(membership.role)
      ? {
          balanceCredits,
          balanceUsd: usdFromCredits(balanceCredits).toNumber(),
        }
      : {}),
    hasPaymentMethodOnFile: account.defaultPaymentMethodId != null,
    billingActive: LEGACY_BILLING_ACTIVE,
  };
}
