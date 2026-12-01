import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';
// ---------------------------------------------------------------------------
// Org AI-credits spendable-headroom service (CAN-1235).
//
// Read-only classifier behind the desktop usage-exhausted CTA. It answers a
// single question for one org: does this org have spendable AI-credit headroom
// right now that a member could draw on to switch-and-resume a capped run?
//
// It mirrors the LLM-proxy scoped org-pool spend gate (`resolveScopedOrgPool` in
// `@/lib/llm-proxy/billing-source`) so the CTA classification and the actual
// gateway debit never disagree: that gate admits a (non-personal) org pool
// whenever it has a positive balance *right now* — it never consults auto-top-up, which fires reactively (`maybeAutoTopUp`, after
// a successful debit) and lands asynchronously via a later Stripe webhook, so it
// can never fund a currently-empty pool in time to admit the pending request.
// Therefore `hasSpendableHeadroom` tracks the balance gate exactly. `canReplenish`
// is reported alongside as an informational signal (armed auto-top-up could fund
// the pool for a *future* request) but is deliberately NOT folded into
// `hasSpendableHeadroom`; treating it as spendable would classify an exhausted
// pool as switch-and-resume-ready and route a run the gateway then rejects. Any
// member may read the classifier; only OWNER/ADMIN receive numeric balances.
// `requireMembership` throws `TeamServiceError(404)` for
// non-members / unknown orgs before any billing data is touched (membership is
// not leaked).
// ---------------------------------------------------------------------------

import type { OrgAiCreditsSpendable } from '@canopy/protocol';

import { findOrCreateBillingAccount } from './account-service';
import {
  getAutoTopUpSettings,
  getMonthlyAutoTopUpSpendUsd,
} from './auto-top-up-service';
import { getBalance } from './ledger-service';
import {
  LEGACY_BILLING_ACTIVE,
  LEGACY_ORG_CREDIT_POOL_CAPABLE,
} from './legacy-wire-constants';
import type { LedgerOwner } from './ledger-types';
import { requireMembership } from '../teams/team-service';
import { canEditOrg } from '../teams/team-permissions';

/**
 * Resolve whether the org identified by `orgExternalId` has spendable AI-credit
 * headroom right now, for the authenticated `actor`. Authorizes membership first
 * (throws `TeamServiceError(404)` for non-members / unknown orgs), then mirrors
 * the gateway org-pool gate.
 */
export async function getOrgSpendableHeadroom(
  actor: { id: number },
  orgExternalId: string,
  opts?: { now?: Date },
): Promise<OrgAiCreditsSpendable> {
  const now = opts?.now ?? new Date();
  const membership = await requireMembership(actor.id, orgExternalId);
  assertNotPersonalOrganization(membership);
  const owner: LedgerOwner = { organizationId: membership.orgId };

  const [balance, account, autoTopUp, monthlySpentUsd] = await Promise.all([
    getBalance(owner),
    findOrCreateBillingAccount(owner),
    getAutoTopUpSettings(owner),
    getMonthlyAutoTopUpSpendUsd(owner, { now }),
  ]);

  // Positive spendable pool balance right now — the gateway spend gate. This is
  // the ONLY condition that makes the pool spendable for the pending request.
  const hasBalanceNow = balance.balanceCredits > 0;

  // Informational only (NOT part of `hasSpendableHeadroom`): armed auto-top-up
  // that could fund the pool for a future request. Requires an enabled
  // toggle + a configured positive top-up amount + a payment method on file + no
  // auto-disable + the next top-up staying within the month-to-date cap (an unset
  // cap is unlimited). The positive-amount guard matters: without a configured
  // `amountUsd`, no charge would actually fire, so an unset amount must not read
  // as "armed".
  const canReplenish =
    autoTopUp.enabled &&
    autoTopUp.amountUsd != null &&
    autoTopUp.amountUsd > 0 &&
    account.defaultPaymentMethodId != null &&
    autoTopUp.disabledReason == null &&
    (autoTopUp.maxMonthlyUsd == null ||
      monthlySpentUsd + autoTopUp.amountUsd <= autoTopUp.maxMonthlyUsd);

  // Mirror the gateway gate exactly — a currently-empty pool is not spendable
  // even with auto-top-up armed (see file header). Keeping this aligned prevents
  // the CTA/on-quota-routing from activating on a pool the gateway will reject.
  const hasSpendableHeadroom = hasBalanceNow;

  return {
    hasSpendableHeadroom,
    hasBalanceNow,
    canReplenish,
    orgCreditPoolCapable: LEGACY_ORG_CREDIT_POOL_CAPABLE,
    ...(canEditOrg(membership.role)
      ? {
          balanceCredits: balance.balanceCredits,
          balanceUsd: balance.balanceUsd,
        }
      : {}),
    hasPaymentMethodOnFile: account.defaultPaymentMethodId != null,
    billingActive: LEGACY_BILLING_ACTIVE,
  };
}
