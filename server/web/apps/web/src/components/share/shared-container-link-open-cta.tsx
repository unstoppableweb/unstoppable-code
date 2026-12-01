'use client';

import { useCallback, useState, type JSX } from 'react';
import Link from 'next/link';
import { buildDesktopShareDeepLink } from '@canopy/protocol';
import { DESKTOP_APP_FALLBACK_WEB_PATH } from '@/lib/smart-links/registry';
import { OpenInAppCta } from './open-in-app-cta';
import {
  SHARE_CTA_PRIMARY_CLASS,
  SHARE_NOTICE_CLASS,
} from './share-cta-styles';
import {
  defaultDesktopLaunchNavigate,
  useDesktopLaunchProbe,
  type DesktopLaunchNavigate,
} from './use-desktop-launch-probe';
import { ControlButton } from '@canopy/ui-shared/components';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

interface SharedContainerLinkOpenCtaProps {
  /** The link token; the desktop app claims it after the hand-off. */
  token: string;
  /** Brand deep-link scheme (`brand.internalName`), resolved per request host. */
  scheme: string;
  /** Brand app display name (`brand.displayName`). */
  appName: string;
  /** Brand API namespace (`brand.web.apiNamespace`). */
  apiNamespace: string;
  /**
   * False on phones and tablets: the mobile app has no share handler, so the
   * page skips the launch attempt and shows the "get the app" guidance
   * directly.
   */
  desktop: boolean;
  /** Navigation seam for tests (jsdom cannot stub `window.location`). */
  navigate?: DesktopLaunchNavigate;
}

/**
 * Primary action for the shared-container link lander.
 *
 * Tries the desktop app first. When the launch probe says the app never
 * opened, the lander stays put and explains what to do instead of navigating
 * to /download: the visitor needs the app, an account, and then this same
 * link, so leaving the page would lose the one thing they came with.
 */
export function SharedContainerLinkOpenCta({
  token,
  scheme,
  appName,
  apiNamespace,
  desktop,
  navigate = defaultDesktopLaunchNavigate,
}: SharedContainerLinkOpenCtaProps): JSX.Element {
  const [launchFailed, setLaunchFailed] = useState(false);
  const handleLaunchFailed = useCallback((): void => {
    setLaunchFailed(true);
  }, []);
  // A retry keeps the guidance on screen: if the app opens, the page hides;
  // if it still does not, there is nothing new to say.
  const { attempt } = useDesktopLaunchProbe({
    onLaunchFailed: (): void => undefined,
    cancelOnInteraction: false,
    navigate,
  });
  const handleRetry = useCallback((): void => {
    attempt(
      buildDesktopShareDeepLink({
        scheme,
        entity: 'shared-container',
        externalId: token,
      }),
    );
  }, [attempt, scheme, token]);

  if (desktop && !launchFailed) {
    return (
      <OpenInAppCta
        entity="shared-container"
        externalId={token}
        scheme={scheme}
        appName={appName}
        apiNamespace={apiNamespace}
        label={`Open in ${appName}`}
        autoFallbackToDownload={false}
        onLaunchFailed={handleLaunchFailed}
        navigate={navigate}
      />
    );
  }

  return (
    <section
      data-testid="shared-container-link-get-app"
      aria-labelledby="shared-container-link-get-app-title"
      className={SHARE_NOTICE_CLASS}
    >
      <Heading
        level={2}
        variant="section"
        id="shared-container-link-get-app-title"
      >
        {desktop ? 'Get the app first' : 'Open this link on your computer'}
      </Heading>
      <p className="pt-2">
        {`To open this, you need the ${appName} app on your computer.`}
      </p>
      <ol
        className="pt-3 list-decimal flex flex-col gap-1 pl-5"
        data-testid="shared-container-link-get-app-steps"
      >
        <li>Download and install.</li>
        <li>Sign in.</li>
        <li>Come back here and click Open again.</li>
      </ol>
      <div className="pt-4 flex flex-wrap items-center gap-3">
        <Link
          href={DESKTOP_APP_FALLBACK_WEB_PATH}
          data-testid="shared-container-link-download"
          className={SHARE_CTA_PRIMARY_CLASS}
        >
          {`Download ${appName}`}
        </Link>
        {desktop && (
          <ControlButton
            type="button"
            data-testid="shared-container-link-retry"
            onClick={handleRetry}
            presentation="share-lander-secondary"
          >
            Try opening again
          </ControlButton>
        )}
      </div>
    </section>
  );
}
