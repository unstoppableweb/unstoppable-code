import type { AiCreditsBalance } from '@canopy/protocol';
import { getRawBalance } from './ledger-service';
import {
  resolveScopedOrgPool,
  type FundingOrganization,
} from '@/lib/llm-proxy/billing-source';

export async function getAiCreditsBalance(
  user: {
    id: number;
    email: string;
  },
  organization?: FundingOrganization & { name: string },
): Promise<AiCreditsBalance> {
  const [balanceCredits, scopedPool] = await Promise.all([
    getRawBalance({ userId: user.id }),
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
    dailyDripCapCredits: 0,
    orgFundingAvailable,
    eligible: balanceCredits > 0,
    source: 'canopy',
    orgPool,
  };
}
