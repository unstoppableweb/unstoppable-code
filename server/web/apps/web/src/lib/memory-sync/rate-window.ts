import { MEMORY_SYNC_QUOTAS } from '@canopy/protocol/memory-sync';
import { prisma } from '@/lib/prisma';
import type { MemorySyncRateBucket } from '../../../generated/client';

/*
 * Fixed rate windows (CAN-5184, contract section 19), after the memory search
 * limiter: one row per (account, bucket, subject), advanced by a single
 * atomic upsert, so concurrent requests on every replica share one count and
 * server time owns the window.
 */

interface RateWindowRule {
  readonly windowMs: number;
  readonly limit: number;
}

export const MEMORY_SYNC_RATE_RULES: Readonly<
  Record<MemorySyncRateBucket, RateWindowRule>
> = {
  DEVICE_WRITES: {
    windowMs: 60_000,
    limit: MEMORY_SYNC_QUOTAS.writeRequestsPerDevicePerMinute,
  },
  SCOPE_NOTE_OPS: {
    windowMs: 60 * 60_000,
    limit: MEMORY_SYNC_QUOTAS.noteOpsPerScopePerHour,
  },
};

export interface MemorySyncRateDecision {
  readonly limited: boolean;
  readonly retryAfterMs: number;
}

/**
 * Counts `cost` units against the window and answers whether the window is
 * over its limit. A refused request still counts, so a client that ignores
 * the answer stays refused until the window ends.
 */
export async function consumeMemorySyncRateWindow(input: {
  readonly userId: number;
  readonly bucket: MemorySyncRateBucket;
  readonly subjectId: string;
  readonly cost?: number;
}): Promise<MemorySyncRateDecision> {
  const rule = MEMORY_SYNC_RATE_RULES[input.bucket];
  const cost = input.cost ?? 1;
  const rows = await prisma.$queryRaw<
    { count: number; retry_after_ms: number }[]
  >`
    INSERT INTO memory_sync_rate_windows
      (user_id, bucket, subject_id, window_started_at, count, updated_at)
    VALUES (
      ${input.userId},
      ${input.bucket}::"MemorySyncRateBucket",
      ${input.subjectId}::uuid,
      clock_timestamp(),
      ${cost},
      clock_timestamp()
    )
    ON CONFLICT (user_id, bucket, subject_id) DO UPDATE SET
      count = CASE
        WHEN memory_sync_rate_windows.window_started_at
          <= EXCLUDED.window_started_at - (${rule.windowMs} * interval '1 millisecond')
          THEN EXCLUDED.count
        ELSE LEAST(memory_sync_rate_windows.count + EXCLUDED.count, ${rule.limit * 2})
      END,
      window_started_at = CASE
        WHEN memory_sync_rate_windows.window_started_at
          <= EXCLUDED.window_started_at - (${rule.windowMs} * interval '1 millisecond')
          THEN EXCLUDED.window_started_at
        ELSE memory_sync_rate_windows.window_started_at
      END,
      updated_at = clock_timestamp()
    RETURNING count,
      GREATEST(
        1000,
        CEIL(EXTRACT(EPOCH FROM (
          window_started_at + (${rule.windowMs} * interval '1 millisecond') - clock_timestamp()
        )) * 1000)
      )::integer AS retry_after_ms
  `;
  const row = rows.at(0);
  if (row === undefined)
    throw new Error('The memory sync limiter returned no row');
  const limited = row.count > rule.limit;
  return { limited, retryAfterMs: limited ? row.retry_after_ms : 0 };
}

/** Deletes windows that ended long ago; the retention pass calls it. */
export async function pruneMemorySyncRateWindows(now: Date): Promise<number> {
  const longest = Math.max(
    ...Object.values(MEMORY_SYNC_RATE_RULES).map((rule) => rule.windowMs),
  );
  const { count } = await prisma.memorySyncRateWindow.deleteMany({
    where: { windowStartedAt: { lt: new Date(now.getTime() - 2 * longest) } },
  });
  return count;
}
