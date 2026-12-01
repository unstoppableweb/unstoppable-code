// ---------------------------------------------------------------------------
// Shared debit + auto-top-up entry point (CAN-1838).
//
// This module exists for exactly one structural reason: the auto-top-up trigger
// cannot live inside `ledger-service.debit` itself, because
// `auto-top-up-service` imports `getBalance` from `ledger-service` and that
// would close an import cycle. A third module that imports both is the only
// place the two can meet.
//
// It also exists for a behavioral reason: when the trigger is hand-rolled at
// each debit site, a new debit site silently opts out. That is precisely how
// the external billing path (`POST /debit`) ended up debiting the same ledger
// without ever refilling it, while the Canopy proxy path did.
// ---------------------------------------------------------------------------

import { loggerFor } from '@/lib/logger';

import { debit, type DebitOptions } from './ledger-service';
import type { LedgerEntryResult } from './ledger-types';
import { maybeAutoTopUp } from './auto-top-up-service';
import { publishCreditPoolEvent } from './credit-realtime-publish';

const log = loggerFor('billing/debit-with-auto-top-up');

/**
 * The single debit entry point for user-facing spend: append the USAGE row, then
 * fire the owner's auto-refill trigger. Exists because the trigger cannot live in
 * `ledger-service.debit` itself (`auto-top-up-service` imports `getBalance` from
 * it, so that would be a cycle) and because a hand-rolled trigger at each debit
 * site is exactly how the external billing path silently lost it (CAN-1838).
 *
 * Owner-generic: `DebitOptions.owner` is a `LedgerOwner`, so the personal wallet
 * and the org pool need no branching here.
 *
 * Auto-top-up is **not** exactly-once, and this is the entry point both the
 * Canopy proxy and the external `/debit` path now share, so the layering is
 * worth stating precisely: `maybeAutoTopUp`'s per-owner debounce is a
 * *same-instance* guard (an in-process `Map`), and `apps/web` runs multiple
 * replicas, so two debits for one owner can land on different pods and both pass
 * it. The cross-instance backstop is the deterministic Stripe idempotency key in
 * `chargeTopUp`, which collapses duplicate charges of the same amount within a
 * 60s bucket. Duplicates outside that bucket are not deduped today.
 */
export async function debitAndMaybeAutoTopUp(
  options: DebitOptions,
): Promise<LedgerEntryResult> {
  // Fires only after the debit resolves, so a thrown debit never triggers a
  // top-up.
  const result = await debit(options);
  // An idempotent replay returned the original row: no ledger row was written
  // and no balance moved, so it cannot have crossed the top-up threshold.
  // Skipping it keeps retry storms on one `usageRequestId` from re-paying the
  // trigger's account upsert + balance read on every attempt.
  if (!result.idempotent) {
    // Deliberately not awaited: a Stripe round-trip must not stall the caller's
    // response. `maybeAutoTopUp` self-isolates (its whole body is one
    // try/catch), so it should never reject — but that is a cross-module
    // invariant, and this is the one line every user-facing debit in the system
    // flows through. `apps/web` installs no `unhandledRejection` handler, so an
    // unguarded rejection here would take the process down; the `.catch` makes
    // the dependency explicit instead of assumed.
    void maybeAutoTopUp(options.owner).catch((error: unknown) => {
      log.error('Auto-top-up trigger rejected', {
        error,
      });
    });
    // Settlement can finish after the turn's completion event. Signal the
    // committed ledger balance so mounted consumers can re-read at that point.
    // Use the row id to distinguish split debits and dedupe publication retries.
    try {
      await publishCreditPoolEvent(
        options.owner,
        result.balanceAfterCredits,
        `usage:${result.externalId}`,
      );
    } catch (error) {
      // Publication is best-effort; a committed charge must still succeed if
      // the publisher's usual error isolation ever regresses.
      log.error('Usage credit signal rejected', {
        error,
      });
    }
  }
  return result;
}
