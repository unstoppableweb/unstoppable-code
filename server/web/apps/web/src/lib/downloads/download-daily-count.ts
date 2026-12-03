import 'server-only';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { classifyDatabaseRequestError } from '@/lib/prisma-resilience';
import {
  APP_FIRST_LAUNCH_SOURCE,
  type DownloadTrackPayload,
} from './download-contract';

const log = loggerFor('download-daily-count');

/**
 * Counter writes in flight per pod. Every write for one day, brand, kind,
 * platform and source queues on one row, so each blocked write holds a pool
 * connection; a report over the cap is dropped, not queued.
 */
const MAX_CONCURRENT_WRITES = 4;
/** A hot or foreign-locked row must not hold a connection for long. */
const WRITE_LOCK_TIMEOUT_MS = 2_000;
const WRITE_STATEMENT_TIMEOUT_MS = 4_000;
const BUSY_WARNING_INTERVAL_MS = 60_000;

let writesInFlight = 0;
let lastBusyWarningAt = Number.NEGATIVE_INFINITY;

/**
 * Add one to the daily total for an accepted download click or mobile first
 * launch. Only parser-validated values and the host-resolved brand reach the
 * row; nothing identifies the visitor. One atomic `INSERT ... ON CONFLICT`
 * inside a batch transaction with transaction-local lock and statement
 * timeouts, as in `usage-analytics/opt-out-ping.ts`. The day binds as a
 * `YYYY-MM-DD` string cast to `date`, so the session time zone cannot shift it.
 * Never throws, and logs no request data.
 */
export async function recordDownloadDailyCount(
  brandId: string,
  payload: DownloadTrackPayload,
  now: Date = new Date(),
): Promise<void> {
  if (writesInFlight >= MAX_CONCURRENT_WRITES) {
    const nowMs = Date.now();
    if (nowMs - lastBusyWarningAt >= BUSY_WARNING_INTERVAL_MS) {
      lastBusyWarningAt = nowMs;
      log.warn('Download daily count dropped: writes at capacity');
    }
    return;
  }
  const isInstall = payload.kind === 'mobile-install';
  const kind = isInstall ? 'MOBILE_INSTALL' : 'DOWNLOAD_CLICK';
  const source = isInstall ? APP_FIRST_LAUNCH_SOURCE : payload.source;
  writesInFlight += 1;
  try {
    await prisma.$transaction([
      prisma.$queryRaw`
        SELECT
          set_config('lock_timeout', ${String(WRITE_LOCK_TIMEOUT_MS)}, true),
          set_config('statement_timeout', ${String(WRITE_STATEMENT_TIMEOUT_MS)}, true)
      `,
      prisma.$executeRaw`
        INSERT INTO download_daily_counts (day, brand_id, kind, platform, source, count)
        VALUES (
          ${now.toISOString().slice(0, 10)}::date,
          ${brandId},
          ${kind}::"DownloadDailyCountKind",
          ${payload.platform},
          ${source},
          1
        )
        ON CONFLICT (day, brand_id, kind, platform, source)
        DO UPDATE SET
          count = download_daily_counts.count + 1,
          updated_at = CURRENT_TIMESTAMP
      `,
    ]);
  } catch (error) {
    // The class only: a Prisma error message prints the bound values.
    log.warn('Download daily count write failed', {
      databaseFailure: classifyDatabaseRequestError(error) ?? 'unclassified',
    });
  } finally {
    writesInFlight -= 1;
  }
}
