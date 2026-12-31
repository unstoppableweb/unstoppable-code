import type { CanopyCloudAccountPublicState } from '@canopy/desktop-shared/types';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { isCanopyCloudConnected } from './canopy-cloud';
import type { MobileAppStoreLink } from '@canopy/ui-shared/components/StoreBadgeLink';
import {
  APPLE_APP_STORE_BADGE_DATA_URI,
  GOOGLE_PLAY_BADGE_DATA_URI,
} from '@canopy/ui-shared/assets/store-badges';
import { getBrandMobileApps } from './brand';

export interface MobileAppPromoState {
  links: MobileAppStoreLink[];
  signedIn: boolean;
  activated: boolean;
  showPermanent: boolean;
  showPromotional: boolean;
}

export interface ResolveMobileAppPromoInput {
  account: CanopyCloudAccountPublicState | null;
  activated: boolean;
  activationResolved?: boolean;
  dismissed: boolean | null;
}

export function isMobileAppPromoEligibleAccount(
  account: CanopyCloudAccountPublicState | null,
): boolean {
  return isCanopyCloudConnected(account) && !isGuestAccount(account);
}

export function resolveMobileAppPromo({
  account,
  activated,
  activationResolved = true,
  dismissed,
}: ResolveMobileAppPromoInput): MobileAppPromoState {
  const mobileApps = getBrandMobileApps();
  const links: MobileAppStoreLink[] = [];
  if (mobileApps?.appStoreUrl) {
    links.push({
      store: 'apple-app-store',
      url: mobileApps.appStoreUrl,
      badgeSrc: APPLE_APP_STORE_BADGE_DATA_URI,
    });
  }
  if (mobileApps?.playStoreUrl) {
    links.push({
      store: 'google-play',
      url: mobileApps.playStoreUrl,
      badgeSrc: GOOGLE_PLAY_BADGE_DATA_URI,
    });
  }

  const signedIn = isMobileAppPromoEligibleAccount(account);
  const declared = links.length > 0;

  return {
    links,
    signedIn,
    activated,
    showPermanent: declared && signedIn,
    showPromotional:
      declared &&
      signedIn &&
      activationResolved &&
      !activated &&
      dismissed === false,
  };
}
