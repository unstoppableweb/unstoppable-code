import {
  readOwnKeyComputeStatus,
  type OwnKeyComputeStatus,
} from '@/lib/cloud/cloud-funding-policy';
import type { FundingOrganization } from '@/lib/llm-proxy/billing-source';
import { loggerFor } from '@/lib/logger';
import type { CreditsSummary } from './credits-summary-service';

const log = loggerFor('billing/cloud-credit-recovery');

export interface CloudCreditReplenishment {
  readonly kind: 'monthly';
  readonly at: string;
}

export interface CloudCreditRecovery {
  readonly funded: boolean;
  readonly canPurchase: boolean;
  readonly replenishment: CloudCreditReplenishment | null;
  readonly ownKeyCompute?: OwnKeyComputeStatus;
}

export function projectCloudCreditRecovery(
  summary: CreditsSummary,
  canPurchase: boolean,
  ownKeyCompute?: OwnKeyComputeStatus,
): CloudCreditRecovery {
  const funded = summary.balanceCredits > 0 || summary.orgPool != null;
  return {
    funded,
    canPurchase,
    replenishment: null,
    ...(ownKeyCompute ? { ownKeyCompute } : {}),
  };
}

export async function readRecoveryOwnKeyCompute(
  user: { readonly id: number; readonly isAnonymous: boolean },
  ownerOrganization: FundingOrganization | null,
): Promise<OwnKeyComputeStatus | undefined> {
  if (user.isAnonymous) return undefined;
  try {
    return await readOwnKeyComputeStatus({
      userId: user.id,
      ownerOrganization,
    });
  } catch (error) {
    log.warn('Own-key compute status unavailable', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return undefined;
  }
}
