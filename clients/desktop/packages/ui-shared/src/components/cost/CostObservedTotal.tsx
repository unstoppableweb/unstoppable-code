import type { JSX } from 'react';
import { formatCostDay } from './cost-format';

export interface CostObservedTotalProps {
  readonly amountLabel: string;
  readonly coverageStart?: string;
  readonly size?: 'header' | 'inline';
  readonly testId?: string;
}

export function CostObservedTotal({
  amountLabel,
  coverageStart,
  size = 'header',
  testId = 'cost-total',
}: CostObservedTotalProps): JSX.Element {
  const coverageDay =
    coverageStart === undefined ? null : formatCostDay(coverageStart);
  const observedLabel =
    coverageDay === null ? 'observed' : `observed since ${coverageDay}`;

  return (
    <div data-testid={testId} className="flex items-baseline gap-1.5">
      <span
        data-testid={`${testId}-amount`}
        className={`${size === 'inline' ? 'text-s' : 'text-m'} font-medium tabular-nums fg-primary`}
      >
        {amountLabel}
      </span>
      <span className="text-xs fg-tertiary">{observedLabel}</span>
    </div>
  );
}
