// ---------------------------------------------------------------------------
// Credit-pool realtime publishing.
//
// Producers call this *post-commit* whenever an owner's AI credit balance
// changes (the Stripe-webhook credit top-up grant in `charge-service.ts`,
// refunds/disputes in `refund-service.ts`, and settled usage in
// `debit-with-auto-top-up.ts`)
// to push a lightweight `credit.pool` signal (new balance in credits) to
// subscribers, which then refetch the authoritative `CreditsSummary`/ledger over
// the durable read path. The signal is only a refetch trigger, so no second sync
// path is introduced — mirrors `plan-realtime-publish.ts`.
//
// Everything here is best-effort: publishing must NEVER fail the write (or the
// webhook) that triggered it, so the entry point swallows (and logs) its own
// errors.
//
// SERVER-ONLY.
// ---------------------------------------------------------------------------

import { publishRealtimeEvent } from '@/lib/realtime/publish';
import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import type { CreditPoolRealtimeSignal } from '@canopy/protocol/realtime';

import { loggerFor } from '@/lib/logger';
import { isUserOwner, type LedgerOwner } from './ledger-types';

const logger = loggerFor('billing/credit-realtime-publish');

/**
 * The owner-scoped realtime scope for a credit-ledger owner. A credit event is
 * always single-owner, so this maps the `LedgerOwner` (`userId` | `organizationId`)
 * onto the `owner`-kind `TelemetryRollupScope` the realtime publisher expects.
 * Both id spaces are the internal numeric primary keys, matching the ids the SSE
 * subscription scope resolves to (`resolveFeedScope`), so publisher and
 * subscriber land in the same owner bucket.
 */
function realtimeScopeForOwner(owner: LedgerOwner): TelemetryRollupScope {
  if (isUserOwner(owner)) {
    return { kind: 'owner', ownerType: 'USER', ownerUserId: owner.userId };
  }
  return {
    kind: 'owner',
    ownerType: 'ORGANIZATION',
    ownerOrganizationId: owner.organizationId,
  };
}

/**
 * Publish a `credit.pool` signal for a credit-balance change. `eventSourceKey`
 * identifies the originating balance change (a Stripe PaymentIntent id, a
 * `refund:<id>` / `dispute-won:<id>` key, or a `usage:<ledger-external-id>`
 * key)
 * and must be GLOBALLY unique per change: the event id is derived from it, so a
 * redelivery or retry of the same change re-publishes with the same id and is
 * dropped server-side — the client is signalled exactly once. Best-effort:
 * errors are logged and swallowed so the triggering grant is never affected.
 */
export async function publishCreditPoolEvent(
  owner: LedgerOwner,
  balanceCredits: number,
  eventSourceKey: string,
): Promise<void> {
  const payload: CreditPoolRealtimeSignal = { balanceCredits };
  try {
    await publishRealtimeEvent(realtimeScopeForOwner(owner), {
      type: 'credit.pool',
      eventId: `credit.pool:${eventSourceKey}`,
      payload,
    });
  } catch (error) {
    logger.error('Failed to publish credit.pool', {
      eventSourceKey,
      error,
    });
  }
}
