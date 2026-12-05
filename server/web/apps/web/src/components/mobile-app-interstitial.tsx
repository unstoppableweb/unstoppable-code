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

/**
 * Delay before the sheet arms. Long enough that it never races first paint or
 * a tap already in flight — sliding a panel up under a thumb mid-gesture is the
 * one way a non-blocking promo can still feel like a trap.
 */
const ARMING_DELAY_MS = 1200;

/** The `/download` page is already a store surface; promoting there is noise. */
const DOWNLOAD_PATH = '/download';

/** Share artifacts and share-route deep links are explicitly out of scope. */
const SHARE_PATH = '/share';

/**
 * `/chat` pins its composer to the true viewport bottom inside a fixed-height,
 * `overflow-hidden` shell, and this sheet is `fixed bottom-0 z-50` in that same
 * shell — so on a phone it lands directly on top of the input and send button.
 * Suppressing the route is the right fix rather than offsetting the composer:
 * someone already remote-controlling from the browser is the least useful
 * audience for an "install the app" nudge.
 */
const CHAT_PATH = '/chat';

/** The store a visitor's own device can actually install from. */
const STORE_FOR_PLATFORM: Record<MobileVisitorPlatform, MobileAppStore> = {
  ios: 'apple-app-store',
  android: 'google-play',
};

export interface MobileAppInterstitialProps {
  brandDisplayName: string;
  /** Brand store listings, when the brand declares any. */
  mobileApps?: BrandWebMobileApps | null;
  /**
   * Whether this account already registered a mobile device. Server-resolved
   * and threaded through `AppShell`; `undefined` (signed-out / unknown) is
   * treated as "not activated", which is the safe default — the prompt is
   * dismissible and snoozes itself.
   */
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

/**
 * Bottom-sheet prompt inviting a phone visitor to install the brand's mobile
 * app (CAN-1939).
 *
 * Deliberately **not** a blocking overlay: it is a `fixed` panel pinned to the
 * bottom edge that leaves the rest of the page tappable. It cannot strand
 * someone mid-conversation because `/chat` is a suppressed route — the panel
 * shares the bottom edge with that route's pinned composer, so leaving the rest
 * of the page tappable is not on its own enough. See {@link CHAT_PATH}.
 * Dismissing it snoozes the prompt for a day; showing it marks the session so a
 * reload does not re-present it.
 *
 * Hydration: the visible state starts `false` and is only ever flipped from an
 * effect, so the server render and the first client paint are both `null` and
 * the markup matches. Do NOT "optimize" this into a `useState` lazy initializer
 * under `suppressHydrationWarning` — see the comment in
 * `hero-download-button.tsx`: React skips patching mismatched server output, so
 * the client value never reaches the DOM.
 */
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
      // A client navigation to a suppressed route or a freshly resolved
      // activation must close an already-open sheet, not merely prevent a
      // future timer.
      // Defer the state cleanup because the render guard below hides it
      // immediately; an async callback also avoids a cascading effect render.
      const clearTimer = setTimeout(() => setPlatform(null), 0);
      return () => clearTimeout(clearTimer);
    }
    // Everything below is browser-only by construction: this effect never runs
    // on the server, so `navigator` and the storage helpers are safe here.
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

  // Only the visitor's own store: an iPhone has no use for a Play badge, and a
  // single badge keeps the sheet to one compact row.
  const store = STORE_FOR_PLATFORM[platform];
  const links: MobileAppStoreLink[] = mobileStoreLinksFor(mobileApps).filter(
    (link) => link.store === store,
  );
  if (links.length === 0) return null;

  // Elevated surface: shadow only, no border — `brand:validate`'s theme token
  // check rejects combining the two.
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
            // Web keeps the workspace vocabulary until its own rename slice lands.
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
