import { useEffect } from 'react';
import type { AgentProviderType } from '@canopy/desktop-shared/types';
import { requestProviderUsageRefresh } from './usageAutoRefresh';

export function useUsageRefreshOnOpen(
  provider: AgentProviderType,
  enabled = true,
): void {
  useEffect(() => {
    if (!enabled) return;
    requestProviderUsageRefresh(provider);
  }, [enabled, provider]);
}
