import { useEffect } from 'react';
import { selectWeeklyLimitUsedPercent } from '@canopy/desktop-shared/lib/provider-usage-windows';
import { resolveRuntimeModel } from '@canopy/desktop-shared/types';
import { useObservabilityStore } from '@/stores/observabilityStore';
import type { PlanAccountProvider } from './PlanAccountUsage';
import { useProviderUsageAutoRefresh } from './usageAutoRefresh';

export function useWeeklyLimitUsedPercent(
  provider: PlanAccountProvider | undefined,
  model: string | undefined,
  turnActive = false,
): number | undefined {
  const initialize = useObservabilityStore((state) => state.initialize);
  const providerUsage = useObservabilityStore((state) =>
    provider === undefined
      ? undefined
      : state.usage.providers.find((entry) => entry.provider === provider),
  );
  useEffect(() => {
    if (provider !== undefined) void initialize();
  }, [initialize, provider]);
  useProviderUsageAutoRefresh(
    providerUsage?.authState === 'authenticated' ? provider : undefined,
    turnActive,
  );
  if (
    provider === undefined ||
    model === undefined ||
    providerUsage?.authState !== 'authenticated'
  ) {
    return undefined;
  }
  return selectWeeklyLimitUsedPercent(
    provider,
    providerUsage.rateLimits,
    resolveRuntimeModel(model) ?? model,
  );
}
