import 'server-only';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { classifyDatabaseRequestError } from '@/lib/prisma-resilience';
import {
  APP_FIRST_LAUNCH_SOURCE,
  type DownloadTrackPayload,
} from './download-contract';

const log = loggerFor('download-daily-count');

const MAX_CONCURRENT_WRITES = 4;
const WRITE_LOCK_TIMEOUT_MS = 2_000;
const WRITE_STATEMENT_TIMEOUT_MS = 4_000;
const BUSY_WARNING_INTERVAL_MS = 60_000;

let writesInFlight = 0;
let lastBusyWarningAt = Number.NEGATIVE_INFINITY;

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
    log.warn('Download daily count write failed', {
      databaseFailure: classifyDatabaseRequestError(error) ?? 'unclassified',
    });
  } finally {
    writesInFlight -= 1;
  }
}
