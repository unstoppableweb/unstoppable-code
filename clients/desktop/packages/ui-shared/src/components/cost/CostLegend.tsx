import type { JSX } from 'react';
import {
  COST_NOT_PRICED_LABEL,
  formatCostSegmentIn,
  formatCostShare,
  type CostSegment,
} from './cost-format';
import { useCostCurrency } from './CostCurrencyContext';
import { Fact, FactList } from '../../primitives/FactList';
import { ValueRow, ValueRows } from '../settings/ValueRows';

export interface CostLegendProps {
  readonly segments: readonly CostSegment[];
  readonly showShare?: boolean;
  readonly layout?: 'inline' | 'list';
  readonly testId?: string;
}

export function CostLegend({
  segments,
  showShare = false,
  layout = 'inline',
  testId,
}: CostLegendProps): JSX.Element {
  const currency = useCostCurrency();
  const visibleSegments = segments.filter(
    (segment) => segment.value > 0 || isNotPricedSegment(segment),
  );
  const total = visibleSegments.reduce(
    (sum, segment) => sum + Math.max(segment.value, 0),
    0,
  );
  const amount = (segment: CostSegment): string =>
    isNotPricedSegment(segment)
      ? COST_NOT_PRICED_LABEL
      : formatCostSegmentIn(segment, currency);
  const share = (segment: CostSegment): string | undefined =>
    showShare && !isNotPricedSegment(segment)
      ? formatCostShare(segment.value, total)
      : undefined;

  if (layout === 'list') {
    return (
      <ValueRows dataTestId={testId}>
        {visibleSegments.map((segment) => (
          <ValueRow
            key={segment.key}
            swatch={segment.color}
            label={segment.label}
            value={amount(segment)}
            share={share(segment)}
          />
        ))}
      </ValueRows>
    );
  }

  return (
    <FactList
      layout="inline"
      rowGap="1"
      columnGap="3"
      labelTone="secondary"
      dataTestId={testId}
    >
      {visibleSegments.map((segment) => (
        <Fact
          key={segment.key}
          label={segment.label}
          swatch={segment.color}
          detail={share(segment)}
          numeric
        >
          {amount(segment)}
        </Fact>
      ))}
    </FactList>
  );
}

function isNotPricedSegment(segment: CostSegment): boolean {
  return segment.value <= 0 && (segment.notPricedCount ?? 0) > 0;
}
