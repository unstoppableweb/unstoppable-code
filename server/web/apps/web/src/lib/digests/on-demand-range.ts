const DAY_MS = 24 * 60 * 60 * 1_000;

export interface OnDemandDigestRange {
  periodStart: Date;
  /**
   * Exclusive UTC end; the submitted endDate itself is included.
   *
   * May sit a few hours in the future when the range ends today: the
   * covered period is then still in progress and the digest reports
   * everything from midnight UTC through generation time.
   */
  periodEnd: Date;
}

function utcStartOfDay(value: Date): Date {
  return new Date(
    Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()),
  );
}

/**
 * Validate a 1-90 day calendar-date range ending no later than today. Takes
 * already-validated `YYYY-MM-DD` dates; returns the error message otherwise.
 *
 * The range may still be in progress: an end of today yields a `periodEnd`
 * in the future. Every downstream SQL window is `lt: periodEnd`, so that
 * simply reads as "everything so far" — but two readers had to be taught the
 * period may be partial rather than merely tolerating it: `buildDigestRollup`
 * derives the previous-period comparison from elapsed rather than nominal
 * length, and the narrative prompt names the real coverage. See `generatedAt`
 * on `BuildDigestRollupInput` and `buildDigestNarrativePrompt`.
 */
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
