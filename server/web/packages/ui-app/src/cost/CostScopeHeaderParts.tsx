'use client';

import type { JSX } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { CostScopeStore } from '@canopy/app-state/cost';
import {
  CostFreshness,
  formatCostTotalIn,
  useCostCurrency,
} from '@canopy/ui-shared/components/cost';
import { withCostCoverage } from './cost-coverage';

export function useCostScopeTotalText(store: CostScopeStore): string | null {
  const currency = useCostCurrency();
  return store(
    useShallow((state) =>
      state.value === null
        ? null
        : withCostCoverage(
            formatCostTotalIn(state.value.totals, currency),
            state.value.coverageStart,
          ),
    ),
  );
}

export function CostScopeTotalLabel({
  store,
}: {
  readonly store: CostScopeStore;
}): JSX.Element | null {
  const total = useCostScopeTotalText(store);
  if (total === null) return null;
  return (
    <span data-testid="cost-section-total" className="tabular-nums">
      {total}
    </span>
  );
}

export function CostScopeRefreshAction({
  store,
}: {
  readonly store: CostScopeStore;
}): JSX.Element {
  const { refresh, completedManual, requestRefresh } = store(
    useShallow((state) => ({
      refresh: state.refresh,
      completedManual: state.refresh.completedManual,
      requestRefresh: state.requestRefresh,
    })),
  );
  return (
    <CostFreshness
      updatedAt={null}
      refreshing={refresh.status === 'refreshing'}
      completedRefreshes={completedManual}
      onRefresh={() => void requestRefresh('manual')}
      testId="cost-section-freshness"
    />
  );
}
