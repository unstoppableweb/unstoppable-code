import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import { publishRealtimeEvent } from '@/lib/realtime/publish';
import type { RunRealtimeSignal } from '@canopy/protocol/realtime';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('run-realtime-publish');

export async function publishRunDetailEvent(
  scope: TelemetryRollupScope,
  runExternalId: string,
  commentRevision: number,
): Promise<void> {
  const occurredAt = new Date();
  const payload: RunRealtimeSignal = {
    runId: runExternalId,
    commentRevision,
  };
  try {
    await publishRealtimeEvent(scope, {
      type: 'run.detail',
      eventId: `run.detail:${runExternalId}@${occurredAt.toISOString()}#${commentRevision}`,
      occurredAt,
      payload,
    });
  } catch (error) {
    logger.error('Failed to publish run.detail', {
      runExternalId,
      error,
    });
  }
}
