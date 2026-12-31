const USD_FORMAT = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const COUNT_FORMAT = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 0,
});

const CREDIT_FORMAT = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 6,
});

const PERIOD_DATE_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

export function formatUsd(amountUsd: number): string {
  return USD_FORMAT.format(amountUsd);
}

export function formatCount(value: number): string {
  return COUNT_FORMAT.format(Math.round(value));
}

export function formatCredits(value: number): string {
  return CREDIT_FORMAT.format(value);
}

export type EmailTrendDirection = 'up' | 'down' | 'flat';

export interface EmailTrend {
  direction: EmailTrendDirection;
  label: string;
}

export function computeEmailTrend(
  current: number,
  previous: number | null,
): EmailTrend | null {
  if (previous === null || previous <= 0) return null;
  const deltaPct = ((current - previous) / Math.abs(previous)) * 100;
  const direction: EmailTrendDirection =
    deltaPct > 0.05 ? 'up' : deltaPct < -0.05 ? 'down' : 'flat';
  const sign = deltaPct > 0 ? '+' : '';
  return { direction, label: `${sign}${deltaPct.toFixed(1)}%` };
}

export function formatPeriodDate(iso: string): string {
  return PERIOD_DATE_FORMAT.format(new Date(iso));
}
