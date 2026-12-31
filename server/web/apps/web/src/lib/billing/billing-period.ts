import type { BillingInterval } from '../../../generated/client';

export interface PeriodBounds {
  start: Date;
  end: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function daysInUtcMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

export function anchorDayOf(date: Date): number {
  return date.getUTCDate();
}

export function addMonthsClamped(
  date: Date,
  months: number,
  anchorDay: number,
): Date {
  const totalMonths = date.getUTCMonth() + months;
  const year = date.getUTCFullYear() + Math.floor(totalMonths / 12);
  const monthIndex = ((totalMonths % 12) + 12) % 12;
  const day = Math.min(anchorDay, daysInUtcMonth(year, monthIndex));
  return new Date(
    Date.UTC(
      year,
      monthIndex,
      day,
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
}

export function nextPeriodBounds(input: {
  periodStart: Date;
  interval: BillingInterval;
  anchorDay: number;
}): PeriodBounds {
  const months = input.interval === 'YEAR' ? 12 : 1;
  return {
    start: input.periodStart,
    end: addMonthsClamped(input.periodStart, months, input.anchorDay),
  };
}

export interface PeriodBoundsCoveringResult {
  bounds: PeriodBounds;
  intervalsSkipped: number;
}

const MAX_PERIOD_ADVANCE_MONTHS = 1200;

export function periodBoundsCovering(input: {
  periodStart: Date;
  interval: BillingInterval;
  anchorDay: number;
  now: Date;
}): PeriodBoundsCoveringResult {
  const monthsPerInterval = input.interval === 'YEAR' ? 12 : 1;
  const nowMs = input.now.getTime();
  let intervalsSkipped = 0;
  let bounds = nextPeriodBounds({
    periodStart: input.periodStart,
    interval: input.interval,
    anchorDay: input.anchorDay,
  });
  while (bounds.end.getTime() <= nowMs) {
    intervalsSkipped += 1;
    const advanced = intervalsSkipped * monthsPerInterval;
    if (advanced > MAX_PERIOD_ADVANCE_MONTHS) {
      throw new Error(
        `periodBoundsCovering exceeded ${MAX_PERIOD_ADVANCE_MONTHS} months advancing ` +
          `from periodStart=${input.periodStart.toISOString()} ` +
          `(interval=${input.interval}, anchorDay=${input.anchorDay}) ` +
          `to cover now=${input.now.toISOString()}`,
      );
    }
    bounds = nextPeriodBounds({
      periodStart: addMonthsClamped(
        input.periodStart,
        advanced,
        input.anchorDay,
      ),
      interval: input.interval,
      anchorDay: input.anchorDay,
    });
  }
  return { bounds, intervalsSkipped };
}

export function intervalsBetween(
  from: Date | null,
  to: Date,
  interval: BillingInterval,
): number {
  if (from === null || to.getTime() <= from.getTime()) {
    return 0;
  }
  let months =
    (to.getUTCFullYear() - from.getUTCFullYear()) * 12 +
    (to.getUTCMonth() - from.getUTCMonth());
  const gridDay = Math.min(
    from.getUTCDate(),
    daysInUtcMonth(to.getUTCFullYear(), to.getUTCMonth()),
  );
  if (to.getUTCDate() < gridDay) {
    months -= 1;
  }
  const monthsPerInterval = interval === 'YEAR' ? 12 : 1;
  return Math.max(0, Math.floor(months / monthsPerInterval));
}

export function hasRenewalAnchorDay(
  metadata: unknown,
): metadata is { renewalAnchorDay: number } {
  if (
    metadata === null ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata) ||
    !('renewalAnchorDay' in metadata)
  ) {
    return false;
  }
  const value: unknown = Reflect.get(metadata, 'renewalAnchorDay');
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 31
  );
}

export function readRenewalAnchorDay(
  metadata: unknown,
  fallback: Date,
): number {
  if (hasRenewalAnchorDay(metadata)) {
    return metadata.renewalAnchorDay;
  }
  return fallback.getUTCDate();
}

const MAX_PLAUSIBLE_EPOCH_SECONDS = 4_102_444_800;

export function sameEpochSecond(a: Date, b: Date): boolean {
  return Math.floor(a.getTime() / 1000) === Math.floor(b.getTime() / 1000);
}

export function hasRenewalPendingPeriodStart(
  metadata: unknown,
): metadata is { renewalPendingPeriodStart: number } {
  if (
    metadata === null ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata) ||
    !('renewalPendingPeriodStart' in metadata)
  ) {
    return false;
  }
  const value: unknown = Reflect.get(metadata, 'renewalPendingPeriodStart');
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_PLAUSIBLE_EPOCH_SECONDS
  );
}

export function hasRenewalPendingPeriodStartKey(metadata: unknown): boolean {
  return (
    metadata !== null &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    'renewalPendingPeriodStart' in metadata
  );
}

export function readRenewalPendingPeriodStart(metadata: unknown): Date | null {
  if (!hasRenewalPendingPeriodStart(metadata)) {
    return null;
  }
  return new Date(metadata.renewalPendingPeriodStart * 1000);
}

export function nextPaydayRetryAt(now: Date, minGapDays: number): Date {
  const threshold = now.getTime() + minGapDays * DAY_MS;
  const year = now.getUTCFullYear();
  const monthIndex = now.getUTCMonth();
  for (let offset = 0; offset <= 2; offset += 1) {
    for (const day of [1, 15]) {
      const candidate = new Date(Date.UTC(year, monthIndex + offset, day));
      if (candidate.getTime() >= threshold) {
        return candidate;
      }
    }
  }
  return new Date(Date.UTC(year, monthIndex + 3, 1));
}
