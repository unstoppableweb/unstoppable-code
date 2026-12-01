// ---------------------------------------------------------------------------
// Run-on-comment realtime publishing (CAN-397).
//
// Producers call this *post-commit* on every shared-run comment mutation to push
// a lightweight `run.detail` signal (runId + commentRevision) to subscribers,
// which then refetch the authoritative `SharedRunDetail` over the durable read
// path. The signal is only a refetch trigger, so no second sync path exists.
//
// Mirrors `plan-realtime-publish.ts`, including not skipping USER scope: a
// private run's owner viewing on web must still see a teammate-free live update
// of their own comment activity.
//
// Everything here is best-effort: publishing must NEVER fail the write that
// triggered it, so the entry point swallows (and logs) its own errors.
// ---------------------------------------------------------------------------

import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import { publishRealtimeEvent } from '@/lib/realtime/publish';
import type { RunRealtimeSignal } from '@canopy/protocol/realtime';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('run-realtime-publish');

/**
 * Publish a `run.detail` signal for a shared-run comment mutation.
 *
 * The event id carries `commentRevision`, which is bumped once per mutation and
 * is therefore monotonic per run. Timestamp alone was not enough: two mutations
 * on the same run within the same millisecond minted the same id and the second
 * was idempotently dropped. That is harmless while the payload is only a
 * refetch trigger, but it becomes a real dropped-signal path the moment the
 * payload carries state — so the id is made unique now rather than later.
 *
 * Best-effort: errors are logged and swallowed so the triggering write is never
 * affected.
 */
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
