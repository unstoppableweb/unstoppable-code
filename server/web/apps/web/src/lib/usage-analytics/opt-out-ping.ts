import {
  UsageAnalyticsOptOutPingSchema,
  type UsageAnalyticsOptOutPing,
} from '@canopy/protocol/usage-analytics-optout';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { classifyDatabaseRequestError } from '@/lib/prisma-resilience';
import {
  contentLengthExceeds,
  readRequestBodyWithLimit,
} from '@/lib/uploads/request-body-limit';
import { consumeOptOutPingRateLimit } from './opt-out-rate-limit';

const log = loggerFor('usage-analytics-opt-out');

const MAX_BODY_BYTES = 256;
const BODY_READ_TIMEOUT_MS = 5_000;
const MAX_CONCURRENT_WRITES = 4;
const WRITE_LOCK_TIMEOUT_MS = 2_000;
const WRITE_STATEMENT_TIMEOUT_MS = 4_000;
const BUSY_WARNING_INTERVAL_MS = 60_000;

let writesInFlight = 0;
let lastBusyWarningAt = Number.NEGATIVE_INFINITY;

export function resetOptOutWriteGateForTests(): void {
  writesInFlight = 0;
  lastBusyWarningAt = Number.NEGATIVE_INFINITY;
}

export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export async function readOptOutPing(
  request: Request,
): Promise<UsageAnalyticsOptOutPing | null> {
  if (
    contentLengthExceeds(request.headers.get('content-length'), MAX_BODY_BYTES)
  ) {
    return null;
  }
  try {
    const bytes = await readRequestBodyWithLimit(request, MAX_BODY_BYTES, {
      idleTimeoutMs: BODY_READ_TIMEOUT_MS,
      totalTimeoutMs: BODY_READ_TIMEOUT_MS,
    });
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed = UsageAnalyticsOptOutPingSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function incrementOptOutCount(
  ping: UsageAnalyticsOptOutPing,
  now: Date = new Date(),
): Promise<void> {
  await prisma.$transaction([
    prisma.$queryRaw`
      SELECT
        set_config('lock_timeout', ${String(WRITE_LOCK_TIMEOUT_MS)}, true),
        set_config('statement_timeout', ${String(WRITE_STATEMENT_TIMEOUT_MS)}, true)
    `,
    prisma.$executeRaw`
      INSERT INTO usage_analytics_optout_daily_counts (day, reason, channel, count)
      VALUES (${utcDay(now)}::date, ${ping.reason}, ${ping.channel}, 1)
      ON CONFLICT (day, reason, channel)
      DO UPDATE SET
        count = usage_analytics_optout_daily_counts.count + 1,
        updated_at = CURRENT_TIMESTAMP
    `,
  ]);
}

export async function recordOptOutPing(request: Request): Promise<void> {
  if (consumeOptOutPingRateLimit(request)) return;
  const ping = await readOptOutPing(request);
  if (!ping) return;
  if (writesInFlight >= MAX_CONCURRENT_WRITES) {
    const now = Date.now();
    if (now - lastBusyWarningAt >= BUSY_WARNING_INTERVAL_MS) {
      lastBusyWarningAt = now;
      log.warn('Usage analytics opt-out count dropped: writes at capacity');
    }
    return;
  }
  writesInFlight += 1;
  try {
    await incrementOptOutCount(ping);
  } catch (error) {
    log.warn('Usage analytics opt-out count write failed', {
      databaseFailure: classifyDatabaseRequestError(error) ?? 'unclassified',
    });
  } finally {
    writesInFlight -= 1;
  }
}
