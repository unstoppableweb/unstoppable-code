'use client';

import type { JSX } from 'react';
import Link from 'next/link';
import {
  isSharedWorkflowRoutine,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import type { DesktopShareDeepLinkAudience } from '@canopy/protocol/share-deep-link';
import {
  SHARED_BOT_LANDING_COPY,
  SharedBotLandingCard,
} from '@canopy/ui-app/bots';
import { ControlButton } from '@canopy/ui-shared/components';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { TextLink } from '@canopy/ui-shared/primitives/TextLink';
import { BrandLogo } from '@/components/canopy-logo';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import { PROFILE_PUBLIC_PATH } from '@/lib/account-api-contracts';
import { LEGAL_ROUTES } from '@/lib/legal-routes';
import { DESKTOP_APP_FALLBACK_WEB_PATH } from '@/lib/smart-links/registry';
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
 * A shared Bot's web page (CAN-9526) as a compact landing (CAN-10052): the
 * brand mark, one centered card with Add (its deep link, handoff beacon and
 * download fallback) and a Download line under it, without the portal's
 * navigation. Public, team and organization shares look the same; the route
 * decides who may read which. An older desktop app refuses a Bot with a
 * workflow routine whole (CAN-9550), so the card says which app adds it.
 */
export function SharedBotDetailPage({
  bot,
  authorUsername,
  externalId,
  audience,
  showDesktopCta,
  brand,
}: SharedBotDetailPageProps): JSX.Element {
  const addLabel = `Add to ${brand.displayName}`;
  const byline =
    authorUsername !== null ? (
      <Link
        href={PROFILE_PUBLIC_PATH(authorUsername)}
        className="hover:underline"
      >
        by @{authorUsername}
      </Link>
    ) : audience === 'TEAM' ? (
      SHARED_BOT_LANDING_COPY.sharedWithTeam
    ) : audience === 'ORGANIZATION' ? (
      SHARED_BOT_LANDING_COPY.sharedWithOrganization
    ) : undefined;
  return (
    <Surface
      as="main"
      variant="page"
      className="items-center"
      // Replay (CAN-9526): everything a shared Bot shows is Bot content, and
      // an unlisted Bot's page is its link, so the web recorder hides the
      // whole page.
      data-dd-privacy="hidden"
      data-testid="bot-share-page"
    >
      <div className="flex w-full max-w-md flex-col items-center gap-6 px-4 pb-16 pt-10">
        <Link
          href="/"
          className="flex items-center gap-2 text-lg font-semibold fg-primary"
          data-testid="bot-share-brand"
        >
          <BrandLogo size={24} className="fg-accent" />
          {brand.displayName}
        </Link>
        <SharedBotLandingCard
          document={bot}
          byline={byline}
          {...(showDesktopCta
            ? {
                actionLabel: addLabel,
                termsHref: LEGAL_ROUTES.terms,
                action: (
                  <OpenInAppCta
                    entity="bot"
                    externalId={externalId}
                    scheme={brand.internalName}
                    appName={brand.displayName}
                    apiNamespace={brand.web.apiNamespace}
                    audience={audience}
                    intent="install"
                    label={addLabel}
                    // Adding a Bot needs an account (Sergii, 2026-12-07): the
                    // CTA asks a guest to log in first, as on every other
                    // share kind.
                    renderAction={(onOpen) => (
                      <ControlButton
                        type="button"
                        data-testid="open-in-app-cta"
                        onClick={onOpen}
                        presentation="share-lander-primary"
                      >
                        {addLabel}
                      </ControlButton>
                    )}
                  />
                ),
              }
            : { action: <RemoteControlDesktopAppLink /> })}
          actionNotice={
            bot.routines.some(isSharedWorkflowRoutine) ? (
              <p
                className="text-xs fg-secondary"
                data-testid="bot-share-needs-latest-app"
              >
                Adding this Bot needs the latest version of the desktop app,
                because it has a workflow routine.
              </p>
            ) : undefined
          }
        />
        {showDesktopCta && (
          <p className="text-s fg-secondary">
            Don’t have {brand.displayName}?{' '}
            <TextLink
              variant="inline"
              data-testid="open-in-app-download-link"
              data-dd-action-name="Get the desktop app"
              href={DESKTOP_APP_FALLBACK_WEB_PATH}
            >
              Download
            </TextLink>
          </p>
        )}
      </div>
    </Surface>
  );
}
