import {
  DEFAULT_LAYOUT_TIER,
  type LayoutTier,
} from '@canopy/ui-shared/lib/layout-tier';

export function isMobileUserAgent(userAgent: string | null): boolean {
  return userAgent !== null && /android|iphone|ipad|ipod/i.test(userAgent);
}

export function layoutTierForUserAgent(userAgent: string | null): LayoutTier {
  if (userAgent === null) {
    return DEFAULT_LAYOUT_TIER;
  }
  if (/iphone|ipod/i.test(userAgent)) {
    return 'phone';
  }
  if (/ipad/i.test(userAgent)) {
    return 'tablet';
  }
  if (/android/i.test(userAgent)) {
    return /mobile/i.test(userAgent) ? 'phone' : 'tablet';
  }
  return DEFAULT_LAYOUT_TIER;
}
