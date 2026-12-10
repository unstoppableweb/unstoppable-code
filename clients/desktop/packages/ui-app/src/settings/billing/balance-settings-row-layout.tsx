'use client';

import type { JSX, ReactNode } from 'react';
import type { CreditsSummary } from '@canopy/protocol/settings/billing';
import { ProgressBar } from '@canopy/ui-shared/components';
import { formatCredits, formatMonthDay } from '@canopy/ui-shared/lib';

/**
 * The Billing page's balance as it draws once the wallet is known: the
 * figure at the leading edge with `actions` at the trailing one, then the
 * period's usage as a bar against the period's included credits, with the
 * usage in words under it and when the next monthly credits arrive. A plan
 * that includes no credits draws the bar empty, with `usedLabel` under it. `BalanceSurface` and the
 * balance's loading skeleton both draw through this; it mounts nothing that
 * reads or pays.
 */
export function BalanceSettingsRowLayout({
  summary,
  usedLabel,
  actions,
  testId,
  children,
}: {
  readonly summary: Pick<
    CreditsSummary,
    | 'balanceCredits'
    | 'allotmentTotalCredits'
    | 'usedThisCycleCredits'
    | 'nextAllotmentAt'
  >;
  /** The period's usage in words (`creditsUsedThisPeriodLabel`). */
  readonly usedLabel: string | null;
  readonly actions: ReactNode;
  readonly testId?: string;
  readonly children?: ReactNode;
}): JSX.Element {
  const included = summary.allotmentTotalCredits;
  const used = Math.max(0, summary.usedThisCycleCredits);
  const usedText =
    included > 0
      ? `${formatCredits(used)} of ${formatCredits(included)} used this period`
      : usedLabel;
  const arrives =
    summary.nextAllotmentAt === null
      ? null
      : `Monthly credits arrive ${formatMonthDay(summary.nextAllotmentAt)}`;
  return (
    // The bottom padding sets the settings box well clear of the balance.
    <div className="flex flex-col gap-3 pb-5" data-testid={testId}>
      <div className="flex items-end justify-between gap-4">
        <span
          className="flex items-baseline gap-2"
          data-testid="billing-ai-credits-balance"
        >
          <span className="text-3xl font-medium fg-primary">
            {formatCredits(summary.balanceCredits)}
          </span>
          {/* The gap draws the space; this one is for the text itself, so it
              reads "100 credits left" to a screen reader and when copied. */}{' '}
          <span className="text-s fg-secondary">credits left</span>
        </span>
        <span className="flex shrink-0 items-center gap-2">{actions}</span>
      </div>
      {/* The bar always draws, empty when the plan includes no credits:
          a meter with nothing on it shows its real control at zero, not a
          gap (docs/design/feedback.md#empty-states; Daniil, 2026-11-30). */}
      <ProgressBar
        label="Used this period"
        hideLabel
        value={included > 0 ? (used / included) * 100 : 0}
        valueText={
          included > 0
            ? `${formatCredits(used)} of ${formatCredits(included)}`
            : 'No included credits'
        }
        dataTestId="billing-ai-credits-usage"
      />
      {usedText !== null || arrives !== null ? (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-caption fg-secondary">
          {usedText !== null ? <span>{usedText}</span> : null}
          {arrives !== null ? <span>{arrives}</span> : null}
        </div>
      ) : null}
      {children}
    </div>
  );
}
