'use client';

import { useEffect, useRef } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCustomizeDiscoveryFilters } from '@canopy/ui-app/customize-discovery';
import type { MarketplaceTypeTabId } from '@canopy/ui-shared/lib';
import {
  CUSTOMIZE_ALSO_SHOW_PARAM,
  parseCustomizeAlsoShow,
} from '@/lib/marketplace/marketplace-params';

export function useCustomizeAlsoShowLanding(
  filter: MarketplaceTypeTabId,
): void {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { setFilters } = useCustomizeDiscoveryFilters();
  const alsoShow =
    filter === 'all'
      ? parseCustomizeAlsoShow(searchParams?.get(CUSTOMIZE_ALSO_SHOW_PARAM))
      : null;
  const applied = useRef<string | null>(null);
  useEffect(() => {
    if (alsoShow === null) {
      applied.current = null;
      return;
    }
    if (applied.current === alsoShow) return;
    applied.current = alsoShow;
    setFilters((current) => ({ ...current, [alsoShow]: true }));
    const kept = new URLSearchParams(searchParams?.toString());
    kept.delete(CUSTOMIZE_ALSO_SHOW_PARAM);
    router.replace(`${pathname}${kept.size > 0 ? `?${kept}` : ''}`);
  }, [alsoShow, pathname, router, searchParams, setFilters]);
}
