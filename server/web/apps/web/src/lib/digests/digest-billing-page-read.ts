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
        fundingKey: number;
        fundingLabel: string | null;
      };
    }
  | { status: 'unavailable' };

export async function readDigestBillingForPage(
  resolvePayer: () => DigestPayer | null | Promise<DigestPayer | null>,
): Promise<DigestBillingPageRead> {
  try {
    const payer = await resolvePayer();
    if (payer === null) return { status: 'unavailable' };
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
