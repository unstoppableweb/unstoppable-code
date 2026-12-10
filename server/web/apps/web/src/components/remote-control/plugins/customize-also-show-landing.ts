'use client';

import { useEffect, useRef } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCustomizeDiscoveryFilters } from '@canopy/ui-app/customize-discovery';
import type { MarketplaceTypeTabId } from '@canopy/ui-shared/lib';
import {
  CUSTOMIZE_ALSO_SHOW_PARAM,
  parseCustomizeAlsoShow,
} from '@/lib/marketplace/marketplace-params';

/**
 * Customize (CAN-6809): an old Agents or Collections link may land on All
 * as `?show=…`. Turn that filter on (agents shown, or Only collections), then
 * drop only that param, so a reload or Back does not repeat it and the
 * route, `page`, `installed` and `section` stay as the link had them
 * (CAN-9812). Other tabs leave `show` alone: Only collections is All's
 * filter, and a legacy kind route keeps its own list.
 */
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
  // Applied once per landing, even while the search changes under it.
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
