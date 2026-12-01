import type { DigestCadence } from '../../../generated/client';
import { addMonthsClamped, anchorDayOf } from '@/lib/billing/billing-period';

export interface DigestPeriod {
  start: Date;
  end: Date;
}

export interface DigestPeriodAnchors {
  weeklyAnchorDay: number;
  monthlyAnchorDay: number;
}

const DEFAULT_ANCHORS: DigestPeriodAnchors = {
  weeklyAnchorDay: 1,
  monthlyAnchorDay: 1,
};

function utcStartOfDay(value: Date): Date {
  return new Date(
    Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()),
  );
}

/**
 * Cadences whose most recent closed period is a fan-out candidate.
 *
 * Every cadence is returned on every run, deliberately. Gating `WEEKLY` on "it
 * is a UTC Monday" and `MONTHLY` on "it is the 1st" meant a single skipped run
 * permanently lost that period: the CronJob has `startingDeadlineSeconds: 3600`
 * and `backoffLimit: 2`, so an hour of cluster trouble on exactly that day —
 * or a `Forbid` concurrency overlap — dropped the whole week or month with no
 * backfill path.
 *
 * Returning all three is safe because the fan-out candidate query is idempotent
 * on `(subject, cadence, period_start)`: `previousDigestPeriod` resolves to the
 * same closed period all week, the `NOT EXISTS` guard skips subjects that
 * already have that row, and the unique key plus `skipDuplicates` settles any
 * concurrent race. So the first run after an outage backfills, and every run
 * after that is a no-op.
 *
 * The backfill window differs by cadence, and `DAILY` is the narrow one.
 * `previousDigestPeriod` always resolves to the single most recent closed
 * period, which for `WEEKLY`/`MONTHLY` stays constant for the whole following
 * week or month — so a run any time inside it recovers the missed period. For
 * `DAILY` it is always *yesterday*, so only a one-day gap is recoverable: a
 * three-day outage permanently loses the two older days. Recovering those
 * would need fan-out to enumerate a range of closed periods rather than one,
 * which is deliberately out of scope here — `DAILY` is opt-in like every
 * scheduled cadence (`cadenceEnabled`), and an old daily digest has little
 * value by the time it would arrive.
 *
 * This also removes the coupling to `digestFanoutCron.timeZone`: the boundaries
 * below are UTC, and a non-UTC schedule override used to fire on a day boundary
 * that did not match `getUTCDay()` / `getUTCDate()`.
 */
export function dueCadences(): Array<Exclude<DigestCadence, 'ON_DEMAND'>> {
  return ['DAILY', 'WEEKLY', 'MONTHLY'];
}

export function previousDigestPeriod(
  cadence: DigestCadence,
  now: Date,
  anchors: DigestPeriodAnchors = DEFAULT_ANCHORS,
): DigestPeriod {
  const today = utcStartOfDay(now);
  switch (cadence) {
    case 'DAILY': {
      const start = new Date(today);
      start.setUTCDate(start.getUTCDate() - 1);
      return { start, end: today };
    }
    case 'WEEKLY': {
      const end = new Date(today);
      const isoDay = ((end.getUTCDay() + 6) % 7) + 1;
      const daysSinceAnchor = (isoDay - anchors.weeklyAnchorDay + 7) % 7;
      end.setUTCDate(end.getUTCDate() - daysSinceAnchor);
      const start = new Date(end);
      start.setUTCDate(start.getUTCDate() - 7);
      return { start, end };
    }
    case 'MONTHLY': {
      const thisMonthAnchor = addMonthsClamped(
        today,
        0,
        anchors.monthlyAnchorDay,
      );
      const end =
        anchorDayOf(today) >= anchorDayOf(thisMonthAnchor)
          ? thisMonthAnchor
          : addMonthsClamped(thisMonthAnchor, -1, anchors.monthlyAnchorDay);
      return {
        start: addMonthsClamped(end, -1, anchors.monthlyAnchorDay),
        end,
      };
    }
    case 'ON_DEMAND':
      throw new Error('ON_DEMAND periods must be supplied by the requester');
  }
}

/** Resolve the adjacent comparison window for a persisted digest period. */
export function previousDigestWindow(
  cadence: DigestCadence,
  periodStart: Date,
  periodEnd: Date,
): DigestPeriod {
  if (cadence === 'MONTHLY') {
    const persistedStartAnchor = anchorDayOf(periodStart);
    const recoveredCanonicalAnchor = Math.max(
      persistedStartAnchor,
      anchorDayOf(periodEnd),
    );
    // A canonical anchor can be clamped at either boundary. For example, an
    // anchor-31 period [Feb 28, Mar 31) must compare with [Jan 31, Feb 28), not
    // [Jan 28, Feb 28). Recover the larger anchor only when it reproduces the
    // persisted end; shortened transition windows deliberately keep their
    // persisted start anchor instead.
    const canonicalEnd = addMonthsClamped(
      periodStart,
      1,
      recoveredCanonicalAnchor,
    );
    const comparisonAnchor =
      canonicalEnd.getTime() === periodEnd.getTime()
        ? recoveredCanonicalAnchor
        : persistedStartAnchor;
    return {
      start: addMonthsClamped(periodStart, -1, comparisonAnchor),
      end: periodStart,
    };
  }

  return {
    start: new Date(
      periodStart.getTime() - (periodEnd.getTime() - periodStart.getTime()),
    ),
    end: periodStart,
  };
}

/**
 * Whether a subject's preference row turns `cadence` on. Digests are opt-in, so
 * a missing row (`null`) turns every scheduled cadence off. `ON_DEMAND` is
 * always on: a subject with no row can still request a digest.
 */
export function cadenceEnabled(
  cadence: DigestCadence,
  preference: { daily: boolean; weekly: boolean; monthly: boolean } | null,
): boolean {
  const effective = preference ?? {
    daily: false,
    weekly: false,
    monthly: false,
  };
  switch (cadence) {
    case 'DAILY':
      return effective.daily;
    case 'WEEKLY':
      return effective.weekly;
    case 'MONTHLY':
      return effective.monthly;
    case 'ON_DEMAND':
      return true;
  }
}
