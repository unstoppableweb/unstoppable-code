import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import { publishRealtimeEvent } from '@/lib/realtime/publish';
import type { PlanRealtimeSignal } from '@canopy/protocol/realtime';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('plan-realtime-publish');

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
