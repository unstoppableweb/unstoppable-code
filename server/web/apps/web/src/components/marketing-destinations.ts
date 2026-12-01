'use client';

import { useBrandOptional } from './brand-provider';
import { hasMarketingSurface } from '@/lib/marketing-surface';

/**
 * Brand-owned outbound destinations for the landing surface.
 *
 * `chatUrl` is an intentional cross-origin handoff: the storefront that owns it
 * consumes `prompt`, `autosubmit`, and the specialist `agent` id. The hosted
 * app's own same-origin `/chat` is the protected developer workspace and is not
 * the destination for these agent composers.
 *
 * Both come from `brand.web.marketing` so a brand without a marketing surface
 * renders the composer inert rather than posting to another brand's storefront.
 */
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
