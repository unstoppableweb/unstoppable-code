'use client';

import { useCallback, useState, type JSX } from 'react';
import Link from 'next/link';
import { buildDesktopOrganizationsSettingsDeepLink } from '@canopy/protocol';
import { Button, buttonClassName } from '@canopy/ui-shared/primitives/Button';
import {
  defaultDesktopLaunchNavigate,
  useDesktopLaunchProbe,
  type DesktopLaunchNavigate,
} from '@/components/share/use-desktop-launch-probe';
import { DESKTOP_APP_FALLBACK_WEB_PATH } from '@/lib/smart-links/registry';

// Matches the `lg` action row in `page.tsx` (one button family per surface).
const INVITE_ACTION_SIZE = 'lg';

interface InviteOpenInAppButtonProps {
  /** Brand deep-link scheme (`brand.internalName`), resolved per request host. */
  scheme: string;
  /** Navigation seam for tests (jsdom cannot stub `window.location`). */
  navigate?: DesktopLaunchNavigate;
}

/**
 * "Open in app" on the invite lander (CAN-5111). Opens desktop Settings →
 * Organizations, which lists pending invitations by the account's verified
 * emails, so the link carries no invite code. When the launch probe says the
 * app never opened, the page stays put: Accept on the web still works, so a
 * note offers the download instead of navigating to it. The note is hedged
 * because the probe guesses: a browser's "Open app?" prompt keeps the page
 * visible past the timer even when the app then opens.
 */
export function InviteOpenInAppButton({
  scheme,
  navigate = defaultDesktopLaunchNavigate,
}: InviteOpenInAppButtonProps): JSX.Element | null {
  const [launchFailed, setLaunchFailed] = useState(false);
  const { attempt } = useDesktopLaunchProbe({
    onLaunchFailed: (): void => {
      setLaunchFailed(true);
    },
    cancelOnInteraction: false,
    navigate,
  });
  const deepLink = organizationsDeepLink(scheme);
  const handleOpen = useCallback((): void => {
    if (deepLink === null) return;
    setLaunchFailed(false);
    attempt(deepLink);
  }, [attempt, deepLink]);

  if (deepLink === null) return null;

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size={INVITE_ACTION_SIZE}
        data-testid="invite-open-in-app"
        onClick={handleOpen}
      >
        Open in app
      </Button>
      {/* Mounted before the failure so the status region is announced. Last
          and full width so the note never splits the action row; the
          download is its own action because the marketing card restyles
          every link in it as a pill. */}
      <div role="status" className="order-last basis-full empty:hidden">
        {launchFailed && (
          <div
            data-testid="invite-open-in-app-unavailable"
            className="flex flex-col items-center gap-3"
          >
            <p className="text-s fg-secondary">
              If the app didn&apos;t open, you can accept here instead.
            </p>
            <Link
              href={DESKTOP_APP_FALLBACK_WEB_PATH}
              data-testid="invite-open-in-app-download"
              className={buttonClassName({
                variant: 'secondary',
                size: INVITE_ACTION_SIZE,
              })}
            >
              Get the desktop app
            </Link>
          </div>
        )}
      </div>
    </>
  );
}

/** `null` when the brand scheme cannot form a link; the button is hidden. */
function organizationsDeepLink(scheme: string): string | null {
  try {
    return buildDesktopOrganizationsSettingsDeepLink(scheme);
  } catch {
    return null;
  }
}
