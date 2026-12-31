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
