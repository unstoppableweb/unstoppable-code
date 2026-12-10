import type { JSX } from 'react';
import type { SharedBotDocument } from '@canopy/protocol/bots';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import type { DesktopShareDeepLinkAudience } from '@canopy/protocol/share-deep-link';
import { SharedBotPreview } from '@canopy/ui-app/bots';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import { RemoteControlDesktopAppLink } from '../remote-control-desktop-app-link';

export interface SharedBotDetailPageProps {
  readonly bot: SharedBotDocument;
  readonly authorUsername: string | null;
  /** The id the desktop opens: the public share's, or the Bot's for a team or organization. */
  readonly externalId: string;
  readonly audience: DesktopShareDeepLinkAudience;
  /** False on mobile browsers, which have no share handler. */
  readonly showDesktopCta: boolean;
  readonly brand: Pick<WebBrandRuntime, 'internalName' | 'displayName' | 'web'>;
}

/**
 * A shared Bot's web page (CAN-9526): the shared preview, with Add to the
 * desktop app (its deep link, handoff beacon and download fallback).
 * Public, team and organization shares look the same; the route decides who
 * may read which.
 */
export function SharedBotDetailPage({
  bot,
  authorUsername,
  externalId,
  audience,
  showDesktopCta,
  brand,
}: SharedBotDetailPageProps): JSX.Element {
  // The CTA brings its own "Get the desktop app" link beside Add.
  const actions = showDesktopCta ? (
    <OpenInAppCta
      entity="bot"
      externalId={externalId}
      scheme={brand.internalName}
      appName={brand.displayName}
      apiNamespace={brand.web.apiNamespace}
      audience={audience}
      intent="install"
      label={`Add to ${brand.displayName}`}
      // Adding a Bot needs an account (Sergii, 2026-12-07): the CTA asks a
      // guest to log in first, as on every other share kind.
    />
  ) : (
    <RemoteControlDesktopAppLink />
  );
  return (
    <main
      className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6 lg:px-8"
      data-testid="bot-share-page"
    >
      <SharedBotPreview
        document={bot}
        authorUsername={authorUsername}
        variant="page"
        actions={actions}
      />
    </main>
  );
}
