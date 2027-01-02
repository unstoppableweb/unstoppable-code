import {
  DEFAULT_DIGEST_PREFERENCES as SHARED_DEFAULT_DIGEST_PREFERENCES,
  DIGEST_DAILY_DESCRIPTION,
  digestMonthlyDescription,
  digestWeeklyDescription,
  type DigestPreferences,
} from '@canopy/protocol/digests';

export {
  digestPreferencesDescription,
  type DigestPreferencesScope,
} from '@canopy/protocol/digests';

export type DigestCadenceKey = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'ON_DEMAND';

export const DIGEST_CADENCES: ReadonlyArray<{
  key: Exclude<DigestCadenceKey, 'ON_DEMAND'>;
  field: 'daily' | 'weekly' | 'monthly';
  label: string;
  describe: (preferences: DigestPreferencesValue) => string;
}> = [
  {
    key: 'DAILY',
    field: 'daily',
    label: 'Daily',
    describe: () => DIGEST_DAILY_DESCRIPTION,
  },
  {
    key: 'WEEKLY',
    field: 'weekly',
    label: 'Weekly',
    describe: (preferences) =>
      digestWeeklyDescription(preferences.weeklyAnchorDay),
  },
  {
    key: 'MONTHLY',
    field: 'monthly',
    label: 'Monthly',
    describe: (preferences) =>
      digestMonthlyDescription(preferences.monthlyAnchorDay),
  },
];

export type DigestPreferencesValue = DigestPreferences;

export const DEFAULT_DIGEST_PREFERENCES: DigestPreferencesValue =
  SHARED_DEFAULT_DIGEST_PREFERENCES;

const CADENCE_LABELS: Readonly<Record<DigestCadenceKey, string>> = {
  DAILY: 'Daily',
  WEEKLY: 'Weekly',
  MONTHLY: 'Monthly',
  ON_DEMAND: 'On demand',
};

function isDigestCadenceKey(value: string): value is DigestCadenceKey {
  return Object.prototype.hasOwnProperty.call(CADENCE_LABELS, value);
}

export function cadenceLabel(cadence: string): string {
  return isDigestCadenceKey(cadence) ? CADENCE_LABELS[cadence] : cadence;
}

export function formatCredits(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  if (rounded === 0 && value > 0) return '<0.01 credits';
  const amount = Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(2);
  return `${amount} ${rounded === 1 ? 'credit' : 'credits'}`;
}

function formatUtcDay(iso: string, withYear: boolean): string {
  return new Date(iso).toLocaleDateString(undefined, {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    ...(withYear ? { year: 'numeric' } : {}),
  });
}

export function formatDigestPeriod(
  periodStart: string,
  periodEnd: string,
): string {
  const startDate = new Date(periodStart);
  const lastCoveredDay = new Date(new Date(periodEnd).getTime() - 1);
  const sameYear =
    startDate.getUTCFullYear() === lastCoveredDay.getUTCFullYear();
  const sameDay =
    sameYear &&
    startDate.getUTCMonth() === lastCoveredDay.getUTCMonth() &&
    startDate.getUTCDate() === lastCoveredDay.getUTCDate();

  if (sameDay) {
    return formatUtcDay(periodStart, true);
  }
  return `${formatUtcDay(periodStart, !sameYear)} – ${formatUtcDay(
    lastCoveredDay.toISOString(),
    true,
  )}`;
}
