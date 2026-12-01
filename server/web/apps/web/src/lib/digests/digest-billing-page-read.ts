import { loggerFor } from '@/lib/logger';
import {
  readDigestSpendability,
  resolveDigestFundingLabel,
  type DigestPayer,
} from './digest-billing';

const log = loggerFor('digests/billing-page-read');

export type DigestBillingPageRead =
  | {
      status: 'ok';
      billing: {
        spendable: boolean;
        balanceCredits: number;
        /** Change key over every funding source; see `DigestSpendability`. */
        fundingKey: number;
        fundingLabel: string | null;
      };
    }
  | { status: 'unavailable' };

/**
 * Read digest funding for a page render without allowing a billing failure to
 * take down the archive. The payer is a thunk so authorization/owner
 * resolution remains inside the same degradation boundary.
 */
export async function readDigestBillingForPage(
  resolvePayer: () => DigestPayer | null | Promise<DigestPayer | null>,
): Promise<DigestBillingPageRead> {
  try {
    const payer = await resolvePayer();
    // `unavailable`, NOT a zero-balance `ok`. A null payer means the
    // organization row no longer resolves or carries no requester to charge —
    // it is not a funding problem, and rendering it as an empty wallet made the
    // form say "You're out of AI credits. Add AI credits." while the POST from
    // that same page answers 404 (`requestOnDemandDigest` throws
    // `DigestSubjectNotFoundError` for exactly this case). Hiding the form is
    // the honest degradation and keeps the two surfaces telling one story.
    if (payer === null) return { status: 'unavailable' };
    // One call, not `hasSpendableCredits` + `getBalance`: the latter pair ran
    // `ensureOnDemandGrants` three times and the RepeatableRead FIFO-window
    // transaction twice on every archive render.
    const [spendability, fundingLabel] = await Promise.all([
      readDigestSpendability(payer),
      resolveDigestFundingLabel(payer),
    ]);
    return {
      status: 'ok',
      billing: {
        spendable: spendability.spendable,
        balanceCredits: spendability.balanceCredits,
        fundingKey: spendability.fundingKey,
        fundingLabel,
      },
    };
  } catch (error) {
    log.warn('digest billing read failed; rendering archive without the form', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: 'unavailable' };
  }
}
