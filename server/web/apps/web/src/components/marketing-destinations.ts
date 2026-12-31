'use client';

import { useBrandOptional } from './brand-provider';
import { hasMarketingSurface } from '@/lib/marketing-surface';

export function useMarketingDestinations(): {
  demoUrl: string | null;
  chatUrl: string | null;
} {
  const brand = useBrandOptional();
  if (brand === null || !hasMarketingSurface(brand)) {
    return { demoUrl: null, chatUrl: null };
  }
  return {
    demoUrl: brand.web.marketing.demoUrl,
    chatUrl: brand.web.marketing.chatUrl,
  };
}
