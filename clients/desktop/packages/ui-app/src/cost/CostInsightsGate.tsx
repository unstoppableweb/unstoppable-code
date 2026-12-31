'use client';

import type { JSX, ReactNode } from 'react';
import { useCapabilities } from '@canopy/app-state';
import { EmptyState } from '@canopy/ui-shared/components';

export const COST_UNAVAILABLE_COPY = 'Cost is not available here.';

export function CostUnavailableState(): JSX.Element {
  return (
    <EmptyState
      testId="cost-unavailable"
      title={COST_UNAVAILABLE_COPY}
      tone="quiet"
      titleWeight="normal"
    />
  );
}

export function useCostInsightsEnabled(): boolean {
  return useCapabilities().costInsights === true;
}

export interface CostInsightsGateProps {
  readonly children: ReactNode;
  readonly fallback?: ReactNode;
}

export function CostInsightsGate({
  children,
  fallback,
}: CostInsightsGateProps): JSX.Element {
  const enabled = useCostInsightsEnabled();
  if (enabled) return <>{children}</>;
  return <>{fallback === undefined ? <CostUnavailableState /> : fallback}</>;
}
