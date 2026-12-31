'use client';

import { useId, useState, type JSX } from 'react';
import type { CostBillingBasis, CostSource } from '@canopy/protocol/cost-view';
import { UsageExpandableRow } from '../UsageIndicator';
import { useCostCurrency } from './CostCurrencyContext';
import { CostLegend } from './CostLegend';
import { CostSplitBar } from './CostSplitBar';
import { costSourceSegments, formatCostTotalIn } from './cost-format';

export interface UsageCostPreview {
  readonly usd: number;
  readonly notPricedCount: number;
  readonly bySource: Readonly<Record<CostSource, number>>;
  readonly byBilling?: Readonly<Record<CostBillingBasis, number>>;
}

export function UsageCostPreviewRow({
  preview,
}: {
  readonly preview: UsageCostPreview;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const currency = useCostCurrency();
  const segments = costSourceSegments(preview.bySource);
  return (
    <div className="flex flex-col gap-1.5">
      <UsageExpandableRow
        label="Cost"
        value={formatCostTotalIn(preview, currency)}
        open={open}
        onToggle={(): void => setOpen((value) => !value)}
        bodyId={detailsId}
        testId="usage-indicator-cost"
      />
      <CostSplitBar segments={segments} label="Cost by source" size="summary" />
      {open ? (
        <div id={detailsId}>
          <CostLegend
            layout="list"
            showShare
            segments={segments}
            testId="usage-indicator-cost-breakdown"
          />
        </div>
      ) : null}
    </div>
  );
}
