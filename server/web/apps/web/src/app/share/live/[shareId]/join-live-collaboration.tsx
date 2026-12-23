'use client';

import { useEffect, useMemo, useState, type JSX } from 'react';
import Link from 'next/link';
import { buildDesktopLiveCollaborationDeepLink } from '@canopy/protocol';
import { LIVE_COLLABORATION_SECTION_LABEL } from '@canopy/ui-app/sharing/live-collaboration-copy';
import {
  Button,
  Stack,
  StatusIllustration,
  buttonClassName,
} from '@canopy/ui-shared/components';
import { UserGroupIcon } from '@canopy/ui-shared/icons/AppIcons';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { useBrand } from '@/components/brand-provider';
import {
  defaultDesktopLaunchNavigate,
  useDesktopLaunchProbe,
  type DesktopLaunchNavigate,
} from '@/components/share/use-desktop-launch-probe';
import { DESKTOP_APP_FALLBACK_WEB_PATH } from '@/lib/smart-links/registry';

interface JoinLiveCollaborationProps {
  /** Brand deep-link scheme (`brand.internalName`), resolved per request host. */
  readonly scheme: string;
  readonly shareId: string;
  /** Navigation seam for tests (jsdom cannot stub `window.location`). */
  readonly navigate?: DesktopLaunchNavigate;
}

/**
 * Opens the invite in the desktop app as the page loads, with Open in app
 * to try again. When the app evidently didn't open, the page says how to
 * get there; it stays put, since a browser's "Open app?" prompt can keep it
 * visible even when the app then opens. Live collaboration is desktop only
 * until the web can show a shared entry (CAN-10167).
 */
export function JoinLiveCollaboration({
  scheme,
  shareId,
  navigate = defaultDesktopLaunchNavigate,
}: JoinLiveCollaborationProps): JSX.Element {
  const brand = useBrand();
  const productName = brand.web.title || brand.displayName;
  const [launchFailed, setLaunchFailed] = useState(false);
  const { attempt } = useDesktopLaunchProbe({
    onLaunchFailed: (): void => {
      setLaunchFailed(true);
    },
    cancelOnInteraction: false,
    navigate,
  });
  const deepLink = useMemo((): string | null => {
    try {
      return buildDesktopLiveCollaborationDeepLink(scheme, shareId);
    } catch {
      return null;
    }
  }, [scheme, shareId]);
  useEffect((): void => {
    if (deepLink !== null) attempt(deepLink);
  }, [attempt, deepLink]);

  return (
    <div
      className="flex min-h-full flex-1 flex-col items-center justify-center gap-6 px-6 py-12 text-center"
      data-testid="live-collaboration-join"
    >
      <StatusIllustration tone="neutral">
        <UserGroupIcon size="xl" className="fg-secondary" />
      </StatusIllustration>
      <Stack gap="inline">
        <Heading level={1} variant="page">
          Join live collaboration
        </Heading>
        <p className="max-w-sm text-s fg-secondary">
          {productName} opens it under {LIVE_COLLABORATION_SECTION_LABEL}.
        </p>
      </Stack>
      {deepLink !== null && (
        <Button
          type="button"
          variant="primary"
          data-testid="live-collaboration-join-open"
          onClick={(): void => {
            setLaunchFailed(false);
            attempt(deepLink);
          }}
        >
          Open in app
        </Button>
      )}
      {/* Mounted before the failure so the status region is announced. */}
      <div role="status" className="empty:hidden">
        {launchFailed && (
          <div
            className="flex flex-col items-center gap-3"
            data-testid="live-collaboration-join-unavailable"
          >
            <p className="max-w-sm text-s fg-secondary">
              If the app didn&apos;t open, install {productName}, log in with
              the email address that got the invitation, and find it under{' '}
              {LIVE_COLLABORATION_SECTION_LABEL}.
            </p>
            <Link
              href={DESKTOP_APP_FALLBACK_WEB_PATH}
              data-testid="live-collaboration-join-download"
              className={buttonClassName({ variant: 'secondary' })}
            >
              Get the desktop app
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
