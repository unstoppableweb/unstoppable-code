import { useEffect, useState } from 'react';
import type { MarketplaceInfo } from '@canopy/execution-engine/types/plugins';

export function useInstalledMarketplaces(): {
  marketplaces: MarketplaceInfo[];
  loading: boolean;
} {
  const [marketplaces, setMarketplaces] = useState<MarketplaceInfo[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const result = await window.plugins.loadMarketplaces();
        if (!cancelled && result.success && result.data) {
          setMarketplaces(result.data.marketplaces);
        }
      } catch {
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, []);
  return { marketplaces, loading };
}
