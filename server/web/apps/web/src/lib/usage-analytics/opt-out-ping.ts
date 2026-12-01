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

/** A valid body is ~35 bytes; anything past this is not a ping. */
const MAX_BODY_BYTES = 256;
/** A beacon body arrives at once; do not hold a slow sender open. */
const BODY_READ_TIMEOUT_MS = 5_000;
/**
 * Counter writes in flight per pod. Every write for a day, reason and channel
 * queues on one row, so each blocked write holds a pool connection; the cap
 * keeps the beacon far below the shared pool (20 by default) however many
 * client buckets exist. A ping over the cap is dropped, not queued.
 */
const MAX_CONCURRENT_WRITES = 4;
/** A hot or foreign-locked row must not hold a connection for long. */
const WRITE_LOCK_TIMEOUT_MS = 2_000;
const WRITE_STATEMENT_TIMEOUT_MS = 4_000;
const BUSY_WARNING_INTERVAL_MS = 60_000;

let writesInFlight = 0;
let lastBusyWarningAt = Number.NEGATIVE_INFINITY;

/** Test hook: forget in-flight writes and the warning throttle. */
export function resetOptOutWriteGateForTests(): void {
  writesInFlight = 0;
  lastBusyWarningAt = Number.NEGATIVE_INFINITY;
}

/** The UTC calendar day of `now`, as the `DATE` the counter is keyed by. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Strict parse: exactly `{ reason, channel }` with known values, else null.
 * The body is never buffered past {@link MAX_BODY_BYTES}: an oversized
 * `content-length` is refused unread, and a chunked body stops being read at
 * the cap. Any read, decode or parse failure drops the ping.
 */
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

/**
 * Atomically add one to the (UTC day, reason, channel) counter. A single
 * `INSERT ... ON CONFLICT DO UPDATE` so concurrent pings never lose an
 * increment and no row is read first. It runs in a short batch transaction
 * whose transaction-local lock and statement timeouts bound the wait on a hot
 * or locked row (`SET LOCAL` outside a transaction would not hold). The day is bound as a `YYYY-MM-DD`
 * string with an explicit `::date` cast, as other raw queries here bind
 * `::uuid`; a `Date` would bind as a timestamp, and its cast to `date` would
 * depend on the session time zone.
 */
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

/**
 * Handle one ping. Rate-limited and invalid requests are dropped before the
 * counter is touched. Never throws, and logs neither the body nor the address.
 */
export async function recordOptOutPing(request: Request): Promise<void> {
  if (consumeOptOutPingRateLimit(request)) return;
  const ping = await readOptOutPing(request);
  if (!ping) return;
  if (writesInFlight >= MAX_CONCURRENT_WRITES) {
    // Fixed string, at most once a minute: the 204 hides the dropped count.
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
    // The beacon answers 204 regardless, so this warning is the only sign of a
    // lost count. It carries only the database availability class, never the
    // error: a Prisma error message prints the bound values.
    log.warn('Usage analytics opt-out count write failed', {
      databaseFailure: classifyDatabaseRequestError(error) ?? 'unclassified',
    });
  } finally {
    writesInFlight -= 1;
  }
}
