import { useEffect, useState } from 'react';
import type {
  ProviderCarryoverProvider,
  ProviderCarryoverSummary,
} from '@canopy/desktop-shared/types';

export function useProviderCarryover(
  provider: ProviderCarryoverProvider,
  enabled: boolean,
  refreshKey = 0,
): ProviderCarryoverSummary | null {
  const [summary, setSummary] = useState<ProviderCarryoverSummary | null>(null);
  useEffect(() => {
    setSummary(null);
    if (!enabled) return;
    let cancelled = false;
    let read: Promise<ProviderCarryoverSummary | null>;
    try {
      read = window.api.getProviderCarryover(provider);
    } catch {
      read = Promise.resolve(null);
    }
    void read
      .catch((): null => null)
      .then((next) => {
        if (!cancelled) setSummary(next);
      });
    return (): void => {
      cancelled = true;
    };
  }, [provider, enabled, refreshKey]);
  return enabled && summary?.provider === provider ? summary : null;
}
