const DAY_MS = 24 * 60 * 60 * 1_000;

export interface OnDemandDigestRange {
  periodStart: Date;
  periodEnd: Date;
}

function utcStartOfDay(value: Date): Date {
  return new Date(
    Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()),
  );
}

export function onDemandDigestRange(
  startDate: string,
  endDate: string,
  now: Date,
): OnDemandDigestRange | { error: string } {
  const periodStart = new Date(`${startDate}T00:00:00.000Z`);
  const inclusiveEnd = new Date(`${endDate}T00:00:00.000Z`);
  if (inclusiveEnd < periodStart) {
    return { error: 'endDate must be on or after startDate' };
  }
  const periodEnd = new Date(inclusiveEnd.getTime() + DAY_MS);
  if (periodEnd.getTime() - periodStart.getTime() > 90 * DAY_MS) {
    return { error: 'Digest range cannot exceed 90 days' };
  }
  if (inclusiveEnd > utcStartOfDay(now)) {
    return { error: 'Digest range cannot end after today' };
  }
  return { periodStart, periodEnd };
}
