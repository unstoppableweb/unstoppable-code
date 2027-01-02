import { useCallback, useState } from 'react';
import { newestUsageUpdate } from '@canopy/ui-shared';
import { useObservabilityStore } from '@/stores/observabilityStore';
import {
  refreshAccountProxyStatus,
  useAccountProxyStore,
} from '@/stores/accountProxyStore';
import {
  refreshAiCreditsUsage,
  useAiCreditsUsage,
} from '@/hooks/useAiCreditsUsage';
import { selectAccountProviderUsageSummaries } from './account-provider-usage';

export async function refreshAllUsage(isActive: () => boolean): Promise<void> {
  refreshAiCreditsUsage();
  const { initialize } = useObservabilityStore.getState();
  await initialize();
  if (!isActive()) {
    return;
  }
  const { usage, refreshProviderUsage } = useObservabilityStore.getState();
  const reads: Promise<unknown>[] = selectAccountProviderUsageSummaries(
    usage,
  ).map((provider) => refreshProviderUsage(provider.provider));
  if (usage.openCodeAccounts) {
    reads.push(refreshProviderUsage('opencode'));
  }
  reads.push(refreshProviderUsage('antigravity'));
  if (useAccountProxyStore.getState().status !== null) {
    reads.push(refreshAccountProxyStatus());
  }
  await Promise.allSettled(reads);
}

export interface UsageRefreshState {
  readonly updatedAt: number | null;
  readonly refreshing: boolean;
  readonly refresh: () => void;
}

export function useUsageRefresh({
  includeAiCredits,
}: {
  includeAiCredits: boolean;
}): UsageRefreshState {
  const usage = useObservabilityStore((s) => s.usage);
  const aiCreditsRefreshing = useAiCreditsUsage(undefined, {
    enabled: includeAiCredits,
  }).refreshing;
  const providerRefreshing = useObservabilityStore(
    (s) => s.refreshingProviders.size > 0,
  );
  const proxyRefreshedAt = useAccountProxyStore(
    (state) => state.status?.refreshedAt ?? null,
  );
  const [pending, setPending] = useState(false);

  const refresh = useCallback((): void => {
    setPending(true);
    void refreshAllUsage(() => true)
      .catch(() => undefined)
      .finally(() => setPending(false));
  }, []);

  return {
    updatedAt: newestUsageUpdate([
      ...usage.providers.map((provider) => provider.lastUpdatedAt),
      usage.openCodeAccounts?.updatedAt,
      proxyRefreshedAt,
    ]),
    refreshing: pending || providerRefreshing || aiCreditsRefreshing,
    refresh,
  };
}
