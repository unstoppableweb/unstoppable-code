// ---------------------------------------------------------------------------
// Plan-on-change realtime publishing (CAN-394 live slice).
//
// Producers call this *post-commit* on every shared-plan mutation to push a
// lightweight `plan.detail` signal (planId + revision) to subscribers, which
// then refetch the authoritative `SharedPlanDetail` over the durable read path.
// The signal is only a refetch trigger, so no third/redundant sync path is
// introduced.
//
// Unlike the team/org feed, this does NOT skip USER scope: the plan-review page
// is plan-scoped, so a private-plan owner viewing on web must still get live
// desktop edits.
//
// Everything here is best-effort: publishing must NEVER fail the write that
// triggered it, so the entry point swallows (and logs) its own errors.
// ---------------------------------------------------------------------------

import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import { publishRealtimeEvent } from '@/lib/realtime/publish';
import type { PlanRealtimeSignal } from '@canopy/protocol/realtime';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('plan-realtime-publish');

/**
 * Publish a `plan.detail` signal for a shared-plan mutation. A fresh event id is
 * minted per mutation from the plan id + occurrence timestamp; a same-ms
 * collision is a harmless no-op (both signal the same refetch). Best-effort:
 * errors are logged and swallowed so the triggering write is never affected.
 */
export async function publishPlanDetailEvent(
  scope: TelemetryRollupScope,
  planExternalId: string,
  revision: number,
): Promise<void> {
  const occurredAt = new Date();
  const payload: PlanRealtimeSignal = {
    planId: planExternalId,
    revision,
  };
  try {
    await publishRealtimeEvent(scope, {
      type: 'plan.detail',
      eventId: `plan.detail:${planExternalId}@${occurredAt.toISOString()}`,
      occurredAt,
      payload,
    });
  } catch (error) {
    logger.error('Failed to publish plan.detail', {
      planExternalId,
      error,
    });
  }
}
