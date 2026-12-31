import { publishRealtimeEvent } from '@/lib/realtime/publish';
import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import type { CreditPoolRealtimeSignal } from '@canopy/protocol/realtime';

import { loggerFor } from '@/lib/logger';
import { isUserOwner, type LedgerOwner } from './ledger-types';

const logger = loggerFor('billing/credit-realtime-publish');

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
