import { loggerFor } from '@/lib/logger';

import { debit, type DebitOptions } from './ledger-service';
import type { LedgerEntryResult } from './ledger-types';
import { maybeAutoTopUp } from './auto-top-up-service';
import { publishCreditPoolEvent } from './credit-realtime-publish';

const log = loggerFor('billing/debit-with-auto-top-up');

export async function debitAndMaybeAutoTopUp(
  options: DebitOptions,
): Promise<LedgerEntryResult> {
  const result = await debit(options);
  if (!result.idempotent) {
    void maybeAutoTopUp(options.owner).catch((error: unknown) => {
      log.error('Auto-top-up trigger rejected', {
        error,
      });
    });
    try {
      await publishCreditPoolEvent(
        options.owner,
        result.balanceAfterCredits,
        `usage:${result.externalId}`,
      );
    } catch (error) {
      log.error('Usage credit signal rejected', {
        error,
      });
    }
  }
  return result;
}
