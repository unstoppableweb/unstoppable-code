export const DIGEST_SHARE_PATH_PREFIX = '/share/digests';

export function digestSharePath(shareSlug: string): string {
  return `${DIGEST_SHARE_PATH_PREFIX}/${encodeURIComponent(shareSlug)}`;
}

export interface DigestPreferences {
  daily: boolean;
  weekly: boolean;
  monthly: boolean;
  weeklyAnchorDay: number;
  monthlyAnchorDay: number;
}

export const DEFAULT_DIGEST_PREFERENCES: DigestPreferences = {
  daily: false,
  weekly: false,
  monthly: false,
  weeklyAnchorDay: 1,
  monthlyAnchorDay: 1,
};

export const DIGEST_WEEKDAY_LABELS: readonly string[] = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];

export function digestWeekdayLabel(anchorDay: number): string {
  const index = Math.min(Math.max(Math.trunc(anchorDay), 1), 7) - 1;
  return DIGEST_WEEKDAY_LABELS[index] ?? DIGEST_WEEKDAY_LABELS[0];
}

export function digestOrdinalDay(day: number): string {
  const value = Math.min(Math.max(Math.trunc(day), 1), 31);
  const remainderHundred = value % 100;
  if (remainderHundred >= 11 && remainderHundred <= 13) return `${value}th`;
  switch (value % 10) {
    case 1:
      return `${value}st`;
    case 2:
      return `${value}nd`;
    case 3:
      return `${value}rd`;
    default:
      return `${value}th`;
  }
}

export type DigestPreferencesScope =
  | { readonly kind: 'account'; readonly productName: string }
  | { readonly kind: 'organization' };

export function digestPreferencesDescription(
  scope: DigestPreferencesScope,
): string {
  return scope.kind === 'account'
    ? `A periodic summary of your recent work, generated from your ${scope.productName} activity and emailed to you. Off until you turn it on. Each digest is billed to your AI Credits based on usage.`
    : "A periodic summary of the organization's recent work, emailed to every owner and admin. Off until you turn it on. Each digest is billed to the organization's AI Credits based on usage.";
}

export const DIGEST_DAILY_DESCRIPTION =
  'Every morning, covering the previous day.';

export function digestWeeklyDescription(anchorDay: number): string {
  return `Every ${digestWeekdayLabel(anchorDay)}, covering the previous week.`;
}

export function digestMonthlyDescription(anchorDay: number): string {
  const base = `On the ${digestOrdinalDay(anchorDay)}, covering the previous calendar month.`;
  return anchorDay > 28 ? `${base} Shorter months use their last day.` : base;
}

export interface DigestPreferencesPatch {
  daily: boolean;
  weekly: boolean;
  monthly: boolean;
  weeklyAnchorDay?: number;
  monthlyAnchorDay?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseDigestPreferencesPatch(
  value: unknown,
): DigestPreferencesPatch | null {
  if (!isRecord(value)) return null;
  const { daily, weekly, monthly } = value;
  if (
    typeof daily !== 'boolean' ||
    typeof weekly !== 'boolean' ||
    typeof monthly !== 'boolean'
  ) {
    return null;
  }
  const weeklyAnchorDay = value.weeklyAnchorDay;
  const monthlyAnchorDay = value.monthlyAnchorDay;
  if (
    weeklyAnchorDay !== undefined &&
    (typeof weeklyAnchorDay !== 'number' ||
      !Number.isInteger(weeklyAnchorDay) ||
      weeklyAnchorDay < 1 ||
      weeklyAnchorDay > 7)
  ) {
    return null;
  }
  if (
    monthlyAnchorDay !== undefined &&
    (typeof monthlyAnchorDay !== 'number' ||
      !Number.isInteger(monthlyAnchorDay) ||
      monthlyAnchorDay < 1 ||
      monthlyAnchorDay > 31)
  ) {
    return null;
  }
  return {
    daily,
    weekly,
    monthly,
    ...(weeklyAnchorDay === undefined ? {} : { weeklyAnchorDay }),
    ...(monthlyAnchorDay === undefined ? {} : { monthlyAnchorDay }),
  };
}

export function parseDigestPreferences(
  value: unknown,
): DigestPreferences | null {
  const patch = parseDigestPreferencesPatch(value);
  if (patch === null) return null;
  return {
    daily: patch.daily,
    weekly: patch.weekly,
    monthly: patch.monthly,
    weeklyAnchorDay:
      patch.weeklyAnchorDay ?? DEFAULT_DIGEST_PREFERENCES.weeklyAnchorDay,
    monthlyAnchorDay:
      patch.monthlyAnchorDay ?? DEFAULT_DIGEST_PREFERENCES.monthlyAnchorDay,
  };
}
