import { prisma } from '@/lib/prisma';

const MS_PER_HOUR = 60 * 60 * 1000;
const ROLLUP_STATE_ID = 1;

const READY_TTL_MS = 5 * 60 * 1000;
const NOT_READY_TTL_MS = 30 * 1000;

let cached: { ready: boolean; expiresAt: number } | null = null;

function isOnTheHour(date: Date): boolean {
  return date.getTime() % MS_PER_HOUR === 0;
}

export async function hourlyRollupsReady(): Promise<boolean> {
  const now = Date.now();
  if (cached !== null && now < cached.expiresAt) return cached.ready;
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

export async function hourlyRollupsServe(
  start: Date,
  end: Date,
): Promise<boolean> {
  return isOnTheHour(start) && isOnTheHour(end) && hourlyRollupsReady();
}

export function widenToWholeHours(
  start: Date,
  end: Date,
): { start: Date; end: Date } {
  return {
    start: new Date(Math.floor(start.getTime() / MS_PER_HOUR) * MS_PER_HOUR),
    end: new Date(Math.ceil(end.getTime() / MS_PER_HOUR) * MS_PER_HOUR),
  };
}
