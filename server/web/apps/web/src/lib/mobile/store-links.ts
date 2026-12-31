import type { BrandWebMobileApps } from '@canopy/protocol/brand';
import type { MobileAppStoreLink } from '@canopy/ui-shared/components/StoreBadgeLink';
import type { MobileVisitorPlatform } from '@/lib/visitor-platform';

export const WEB_STORE_BADGE_SRC = {
  'apple-app-store': '/store-badges/apple-app-store.svg',
  'google-play': '/store-badges/google-play.png',
} as const;

export function mobileStoreUrlFor(
  platform: MobileVisitorPlatform,
  mobileApps: BrandWebMobileApps | null | undefined,
): string | null {
  if (!mobileApps) {
    return null;
  }
  const url =
    platform === 'ios' ? mobileApps.appStoreUrl : mobileApps.playStoreUrl;
  return url && url.length > 0 ? url : null;
}

export function mobileStoreLinksFor(
  mobileApps: BrandWebMobileApps | null | undefined,
): MobileAppStoreLink[] {
  if (!mobileApps) {
    return [];
  }
  const links: MobileAppStoreLink[] = [];
  if (mobileApps.appStoreUrl) {
    links.push({
      store: 'apple-app-store',
      url: mobileApps.appStoreUrl,
      badgeSrc: WEB_STORE_BADGE_SRC['apple-app-store'],
    });
  }
  if (mobileApps.playStoreUrl) {
    links.push({
      store: 'google-play',
      url: mobileApps.playStoreUrl,
      badgeSrc: WEB_STORE_BADGE_SRC['google-play'],
    });
  }
  return links;
}
