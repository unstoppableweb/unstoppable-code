/**
 * Presentation formatting helpers for the transactional email templates.
 *
 * Every value is formatted deterministically and in UTC so a `RenderedEmail`
 * is identical regardless of the worker host's locale or timezone:
 *  - USD money always renders with exactly two decimals.
 *  - Period dates render as `Jul 29, 2026`.
 *  - Retry timestamps render as `Jul 29, 2026 at 4:00 PM UTC`.
 */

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

/** Format a non-negative USD amount with two decimals (e.g. `$0.00`, `$120.00`). */
export function formatUsd(amountUsd: number): string {
  return USD_FORMAT.format(amountUsd);
}

/** Format a count with deterministic en-US thousands grouping. */
export function formatCount(value: number): string {
  return COUNT_FORMAT.format(Math.round(value));
}

/** Format an exact-scale credit amount without padding unused decimals. */
export function formatCredits(value: number): string {
  return CREDIT_FORMAT.format(value);
}

export type EmailTrendDirection = 'up' | 'down' | 'flat';

export interface EmailTrend {
  direction: EmailTrendDirection;
  label: string;
}

/**
 * Compute the email-safe subset of the web trend helper. This small duplicate
 * keeps the standalone worker independent while preserving the digest rule:
 * no chip without a positive prior baseline.
 */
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

/** Format an ISO-8601 timestamp as a UTC calendar date (e.g. `Jul 29, 2026`). */
export function formatPeriodDate(iso: string): string {
  return PERIOD_DATE_FORMAT.format(new Date(iso));
}
