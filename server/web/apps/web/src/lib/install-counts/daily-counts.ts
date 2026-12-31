import { prisma } from '@/lib/prisma';

const DAY_MS = 86_400_000;

function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

export interface DesktopInstallDailyCountsResult {
  written: number;
}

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
