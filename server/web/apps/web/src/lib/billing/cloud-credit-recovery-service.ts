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

/** Safe subset of billing state needed by the cloud composer recovery notice. */
export interface CloudCreditRecovery {
  readonly funded: boolean;
  readonly canPurchase: boolean;
  /**
   * Always null: no allotment or daily refill replenishes a wallet any more.
   * Kept, typed as before, because shipped web bundles read the field.
   */
  readonly replenishment: CloudCreditReplenishment | null;
  /**
   * The own-key compute allowance and which own sources are usable now.
   * Optional and additive: a reader that predates it, or a body without it,
   * reads the allowance as not available.
   */
  readonly ownKeyCompute?: OwnKeyComputeStatus;
}

export function projectCloudCreditRecovery(
  summary: CreditsSummary,
  canPurchase: boolean,
  ownKeyCompute?: OwnKeyComputeStatus,
): CloudCreditRecovery {
  const funded = summary.balanceCredits > 0 || summary.orgPool != null;
  // compat: shipped web bundles read `replenishment` and already handle null.
  return {
    funded,
    canPurchase,
    replenishment: null,
    ...(ownKeyCompute ? { ownKeyCompute } : {}),
  };
}

/**
 * The own-key allowance for a recovery read, or undefined for a guest or when
 * it can't be read: a body without it reads as not available, so a failure
 * here never fails the recovery read.
 */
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
