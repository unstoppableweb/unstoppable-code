import { type JSX } from 'react';
import { formatCredits, formatMonthDay } from '@canopy/ui-shared/lib';
import type { CreditsSummary } from '@canopy/protocol/settings/billing';

export interface CreditsUsedThisPeriodProps {
  summary: CreditsSummary;
  testId?: string;
}

export function CreditsUsedThisPeriod({
  summary,
  testId,
}: CreditsUsedThisPeriodProps): JSX.Element | null {
  const usedCredits = Math.max(0, summary.usedThisCycleCredits);
  if (usedCredits <= 0) {
    return null;
  }

  return (
    <p className="pt-3 text-xs fg-secondary" data-testid={testId}>
      {usageLabel(formatCredits(usedCredits), summary)}
    </p>
  );
}

export function creditsUsedThisPeriodLabel(
  summary: CreditsSummary,
): string | null {
  const usedCredits = Math.max(0, summary.usedThisCycleCredits);
  return usedCredits > 0
    ? usageLabel(formatCredits(usedCredits), summary)
    : null;
}

function usageLabel(amount: string, summary: CreditsSummary): string {
  const kind = summary.usagePeriodKind;
  switch (kind) {
    case 'rolling-30-days':
      return `${amount} credits used in the last 30 days`;
    case 'calendar-month':
      return `${amount} credits used this month`;
    case 'billing-cycle':
      return summary.usagePeriodEnd !== null
        ? `${amount} credits used this billing period (${formatMonthDay(
            summary.usagePeriodStart,
            { timeZone: 'UTC' },
          )} – ${formatMonthDay(summary.usagePeriodEnd, {
            timeZone: 'UTC',
          })})`
        : `${amount} credits used this billing period`;
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}
