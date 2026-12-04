/**
 * New desktop installs per UTC day (CAN-8393). Counts `desktop_install_claims`
 * rows into `desktop_install_daily_counts`, which Datastream publishes, so the
 * warehouse gets totals without any device id. A claim is written when an
 * install first gets a guest key, so this counts installs that started a
 * guest session, not every install. Run daily, shortly after 00:00
 * UTC, by the `desktop-install-daily-counts` job.
 */
import { prisma } from '@/lib/prisma';

const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` of the UTC day containing `at`. */
function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

export interface DesktopInstallDailyCountsResult {
  /** Day rows inserted, plus existing rows whose total changed. */
  written: number;
}

/**
 * Writes the total for every completed UTC day that has no row yet, from the
 * first claim's day on the first run (later runs start at the earliest row),
 * and recomputes yesterday so a claim committed after the last run counts.
 * A day with no claims gets a 0 row. Today is never written. One statement,
 * aggregated in SQL; safe to repeat or to run twice at once, since each row
 * is an upsert of a recomputed total and an unchanged total is not rewritten.
 *
 * Claims hold `created_at` as UTC in a `timestamp` column, so `::date` is the
 * UTC day. Days are bound as `YYYY-MM-DD` strings with a `::date` cast, never
 * as a `Date`, whose cast would depend on the session time zone.
 *
 * shortcut: each run scans the claims table since `desktop_install_claims`
 * has no `created_at` index; add one if the scan shows up in slow queries.
 */
export async function runDesktopInstallDailyCounts(
  now: Date = new Date(),
  db: Pick<typeof prisma, '$executeRaw'> = prisma,
): Promise<DesktopInstallDailyCountsResult> {
  const today = utcDay(now);
  const yesterday = utcDay(new Date(now.getTime() - DAY_MS));
  const written = await db.$executeRaw`
    WITH bounds AS (
      SELECT COALESCE(
        (SELECT MIN(day) FROM desktop_install_daily_counts),
        (SELECT MIN(created_at)::date FROM desktop_install_claims)
      ) AS first_day
    ),
    target AS (
      SELECT series.day::date AS day
      FROM bounds,
        generate_series(
          bounds.first_day::timestamp,
          ${yesterday}::date::timestamp,
          interval '1 day'
        ) AS series(day)
      WHERE series.day::date = ${yesterday}::date
        OR NOT EXISTS (
          SELECT 1
          FROM desktop_install_daily_counts existing
          WHERE existing.day = series.day::date
        )
    ),
    claims AS (
      SELECT created_at::date AS day, COUNT(*)::int AS installs
      FROM desktop_install_claims
      WHERE created_at >= (SELECT MIN(day) FROM target)
        AND created_at < ${today}::date
      GROUP BY 1
    )
    INSERT INTO desktop_install_daily_counts (day, installs, updated_at)
    SELECT target.day, COALESCE(claims.installs, 0), CURRENT_TIMESTAMP
    FROM target
    LEFT JOIN claims ON claims.day = target.day
    ON CONFLICT (day) DO UPDATE
    SET installs = EXCLUDED.installs, updated_at = EXCLUDED.updated_at
    WHERE desktop_install_daily_counts.installs IS DISTINCT FROM EXCLUDED.installs
  `;
  return { written };
}
