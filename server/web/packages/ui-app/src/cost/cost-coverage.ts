import { formatCostDay } from '@canopy/ui-shared/components/cost';

export function withCostCoverage(
  amountLabel: string,
  coverageStart: string | undefined,
): string {
  const day = coverageStart === undefined ? null : formatCostDay(coverageStart);
  return day === null ? amountLabel : `${amountLabel} since ${day}`;
}
