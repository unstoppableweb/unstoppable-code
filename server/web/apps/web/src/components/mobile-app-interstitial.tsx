'use client';

import { Surface } from '@canopy/ui-shared/primitives/Surface';

import { useCallback, useEffect, useState, type JSX } from 'react';
import { usePathname } from 'next/navigation';
import type { BrandWebMobileApps } from '@canopy/protocol/brand';
import { MobileAppPromo } from '@canopy/ui-shared/components/MobileAppPromo';
import type {
  MobileAppStore,
  MobileAppStoreLink,
} from '@canopy/ui-shared/components/StoreBadgeLink';
import {
  mobileStoreLinksFor,
  mobileStoreUrlFor,
} from '@/lib/mobile/store-links';
import {
  hasShownMobileAppPrompt,
  isMobileAppPromptSnoozed,
  markMobileAppPromptShown,
  snoozeMobileAppPrompt,
} from '@/lib/mobile-app-prompt-snooze';
import {
  detectBrowserVisitorPlatform,
  isMobileVisitorPlatform,
  type MobileVisitorPlatform,
} from '@/lib/visitor-platform';

const ARMING_DELAY_MS = 1200;

const DOWNLOAD_PATH = '/download';

const SHARE_PATH = '/share';

const CHAT_PATH = '/chat';

const STORE_FOR_PLATFORM: Record<MobileVisitorPlatform, MobileAppStore> = {
  ios: 'apple-app-store',
  android: 'google-play',
};

export interface MobileAppInterstitialProps {
  brandDisplayName: string;
  mobileApps?: BrandWebMobileApps | null;
  hasMobileActivation?: boolean;
}

function isSuppressedRoute(pathname: string | null): boolean {
  if (!pathname) return false;
  const path = pathname.split('?')[0];
  return (
    path === DOWNLOAD_PATH ||
    path === SHARE_PATH ||
    path.startsWith(`${SHARE_PATH}/`) ||
    path === CHAT_PATH ||
    path.startsWith(`${CHAT_PATH}/`)
  );
}

export function MobileAppInterstitial({
  brandDisplayName,
  mobileApps,
  hasMobileActivation = false,
}: MobileAppInterstitialProps): JSX.Element | null {
  const pathname = usePathname();
  const [platform, setPlatform] = useState<MobileVisitorPlatform | null>(null);
  const suppressed = hasMobileActivation || isSuppressedRoute(pathname);

  useEffect(() => {
    if (suppressed) {
      const clearTimer = setTimeout(() => setPlatform(null), 0);
      return () => clearTimeout(clearTimer);
    }
    const detected = detectBrowserVisitorPlatform();
    if (!isMobileVisitorPlatform(detected)) return;
    if (mobileStoreUrlFor(detected, mobileApps) === null) return;
    if (isMobileAppPromptSnoozed()) return;
    if (hasShownMobileAppPrompt()) return;

    const timer = setTimeout(() => {
      markMobileAppPromptShown();
      setPlatform(detected);
    }, ARMING_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [suppressed, mobileApps]);

  const handleDismiss = useCallback(() => {
    snoozeMobileAppPrompt();
    setPlatform(null);
  }, []);

  if (suppressed || platform === null) return null;

  const store = STORE_FOR_PLATFORM[platform];
  const links: MobileAppStoreLink[] = mobileStoreLinksFor(mobileApps).filter(
    (link) => link.store === store,
  );
  if (links.length === 0) return null;

  return (
    <Surface
      variant="floating"
      corner="none"
      data-testid="mobile-app-interstitial"
      role="region"
      aria-label={`${brandDisplayName} mobile app`}
      className="fixed inset-x-0 bottom-0 z-50"
    >
      <div className="pb-[env(safe-area-inset-bottom)]">
        <div className="mx-auto w-full max-w-md px-4 py-4">
          <MobileAppPromo
            description="Monitor your agents, review activity, and manage your workspaces from your phone."
            brandDisplayName={brandDisplayName}
            links={links}
            activation={{ kind: 'anchor' }}
            variant="inline"
            onDismiss={handleDismiss}
          />
        </div>
      </div>
    </Surface>
  );
}
