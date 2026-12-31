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

const INVITE_ACTION_SIZE = 'lg';

interface InviteOpenInAppButtonProps {
  scheme: string;
  navigate?: DesktopLaunchNavigate;
}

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

function organizationsDeepLink(scheme: string): string | null {
  try {
    return buildDesktopOrganizationsSettingsDeepLink(scheme);
  } catch {
    return null;
  }
}
