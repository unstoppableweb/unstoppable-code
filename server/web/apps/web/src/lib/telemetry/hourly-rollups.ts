// When the Statistics queries may read the trigger-maintained rollups
// (docs/telemetry-rollups.md) instead of aggregating transcript_turns.

import { prisma } from '@/lib/prisma';

const MS_PER_HOUR = 60 * 60 * 1000;
const ROLLUP_STATE_ID = 1;

/**
 * Readiness is read from the database at most this often. Not ready is
 * re-read sooner, so pods switch soon after a backfill completes; ready is
 * kept longer, but clearing the flag still returns pods to raw SQL within
 * five minutes.
 */
const READY_TTL_MS = 5 * 60 * 1000;
const NOT_READY_TTL_MS = 30 * 1000;

let cached: { ready: boolean; expiresAt: number } | null = null;

function isOnTheHour(date: Date): boolean {
  return date.getTime() % MS_PER_HOUR === 0;
}

/** Whether the rollups have been backfilled. */
export async function hourlyRollupsReady(): Promise<boolean> {
  const now = Date.now();
  if (cached !== null && now < cached.expiresAt) return cached.ready;
  // Unqualified, like the rollup queries it gates.
  const rows = await prisma.$queryRaw<Array<{ ready: boolean }>>`
    SELECT backfill_completed_at IS NOT NULL AS ready
    FROM telemetry_rollup_states WHERE id = ${ROLLUP_STATE_ID}`;
  const ready = rows[0]?.ready === true;
  cached = {
    ready,
    expiresAt: now + (ready ? READY_TTL_MS : NOT_READY_TTL_MS),
  };
  return ready;
}

/**
 * Whether `[start, end)` can be answered from hourly rollups: both bounds on
 * the hour (UTC) and the rollups backfilled. Any other range keeps the raw
 * query, so results never depend on which source answered.
 */
export async function hourlyRollupsServe(
  start: Date,
  end: Date,
): Promise<boolean> {
  return isOnTheHour(start) && isOnTheHour(end) && hourlyRollupsReady();
}

/** Widen `[start, end)` to whole hours: start down, end up. */
export function widenToWholeHours(
  start: Date,
  end: Date,
): { start: Date; end: Date } {
  return {
    start: new Date(Math.floor(start.getTime() / MS_PER_HOUR) * MS_PER_HOUR),
    end: new Date(Math.ceil(end.getTime() / MS_PER_HOUR) * MS_PER_HOUR),
  };
}
