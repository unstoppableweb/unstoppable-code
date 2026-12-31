'use client';

import type { JSX, ReactNode } from 'react';
import type { CreditsSummary } from '@canopy/protocol/settings/billing';
import { ProgressBar } from '@canopy/ui-shared/components';
import { formatCredits, formatMonthDay } from '@canopy/ui-shared/lib';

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
    <div className="flex flex-col gap-3 pb-5" data-testid={testId}>
      <div className="flex items-end justify-between gap-4">
        <span
          className="flex items-baseline gap-2"
          data-testid="billing-ai-credits-balance"
        >
          <span className="text-3xl font-medium fg-primary">
            {formatCredits(summary.balanceCredits)}
          </span>{' '}
          <span className="text-s fg-secondary">credits left</span>
        </span>
        <span className="flex shrink-0 items-center gap-2">{actions}</span>
      </div>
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
