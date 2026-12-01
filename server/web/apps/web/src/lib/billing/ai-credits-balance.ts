import type { AiCreditsBalance } from '@canopy/protocol';
import { getBalance } from './ledger-service';
import {
  resolveScopedOrgPool,
  type FundingOrganization,
} from '@/lib/llm-proxy/billing-source';

/** Personal balance plus the org pool the scoped organization can fund from. */
export async function getAiCreditsBalance(
  user: {
    id: number;
    email: string;
  },
  organization?: FundingOrganization & { name: string },
): Promise<AiCreditsBalance> {
  const [{ balanceCredits }, scopedPool] = await Promise.all([
    getBalance({ userId: user.id }),
    resolveScopedOrgPool(organization ?? null),
  ]);
  const orgFundingAvailable = scopedPool.status === 'eligible';
  const orgPool: AiCreditsBalance['orgPool'] =
    orgFundingAvailable && organization
      ? { orgId: organization.externalId, orgName: organization.name }
      : null;
  return {
    email: user.email,
    credits: balanceCredits,
    // The daily free-credit allowance was removed (CAN-4771). Shipped desktops
    // still read the cap, so it stays a literal 0. `dailyDripEnabled` stays
    // ABSENT: an explicit `false` makes shipped desktops offer "Turn on".
    dailyDripCapCredits: 0,
    orgFundingAvailable,
    // Wallet-only by contract (`AiCreditsBalance.eligible`); org coverage is
    // reported separately through `orgPool` / `orgFundingAvailable`.
    eligible: balanceCredits > 0,
    source: 'canopy',
    orgPool,
  };
}
