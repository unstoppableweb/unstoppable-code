'use client';

import {
  RemoteControlSharedResourceMoreMenu,
  type RemoteControlSharedResourceUnshare,
} from './remote-control-shared-unshare-action';
import { RemoteControlSharedByYou } from './remote-control-shared-by-you';
import type { RemoteControlSharedByYouResource } from './shared-detail-unshare';
import {
  marketplaceShareLink,
  marketplaceLinkAccess,
} from '@canopy/ui-app/sharing';

import { useSyncExternalStore, type JSX } from 'react';
import type {
  SharedAutomationDocument,
  SharedAutomationSummary,
} from '@canopy/protocol/automations';
import type { CuratedAutomationSummary } from '@canopy/protocol/automation-catalog';
import {
  AutomationReadDetail,
  CustomizeEntryLogo,
  CustomizePublisher,
  DetailActionBar,
} from '@canopy/ui-shared/components';
import { describeFiveFieldCron } from '@canopy/ui-shared/lib/cron-description';
import {
  curatedAutomationEntry,
  customizeDiscoveryIdentity,
  customizeWorkflowSource,
  sharedAutomationEntry,
} from '@canopy/ui-app/capability';
import { useCustomizeDiscoveryEnabled } from '@canopy/ui-app/customize-discovery';
import { WebMcpServerLogo } from './remote-control-plugins-page';
import { RemoteControlDesktopAppLink } from './remote-control-desktop-app-link';
import { RemoteControlTileAddAction } from './remote-control-tile-add-action';
import { RemoteControlRelatedProvider } from './remote-control-customize-related';
import { AutomationDefinitionSummary } from '@canopy/ui-shared/components/AutomationDefinitionSummary';
import { DescriptionMarkdown } from '@canopy/ui-shared/components/DescriptionMarkdown';
import { hasMarkdownDescriptionText } from '@canopy/ui-shared/lib/markdown-plain-text';
import {
  MarketplaceDetailPageShell,
  useResourceContext,
} from '@canopy/ui-app/capability';
import { useBrand } from '@/components/brand-provider';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import {
  REMOTE_CONTROL_MARKETPLACE_HEADING,
  RemoteControlMarketplaceDetailBreadcrumbs,
} from './marketplace-detail-breadcrumbs';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

export const AUTOMATIONS_TAB_PATH = '/portal/plugins/workflows';

/**
 * How this automation reaches the desktop app, which is where automations
 * run. Team shares and curated entries both hand off through typed desktop
 * deep links, with the curated namespace explicit for its non-UUID key.
 */
export type RemoteControlAutomationInstall =
  | {
      kind: 'share';
      /** Team-share id the desktop resolves. */
      externalId: string;
      /** Pins the handoff to the document rendered on this page. */
      contentHash: string;
      audience: 'TEAM' | 'ORGANIZATION';
    }
  | {
      kind: 'curated';
      /** Stable curated catalog key the desktop resolves. */
      key: string;
      /** Pins the handoff to the document rendered on this page. */
      contentHash: string;
    };

export interface RemoteControlAutomationDetailPageProps {
  name: string;
  origin?: string;
  unshare?: RemoteControlSharedResourceUnshare;
  sharedByYou?: RemoteControlSharedByYouResource;
  /** Markdown for a team share; plain text for a curated entry. */
  description: string;
  /** Who it comes from, when known: "Shared by Ada · Platform". */
  attribution: string | null;
  /** Who else can see a team share; absent for the curated catalog. */
  visibilityNote?: string;
  automation: SharedAutomationDocument;
  install: RemoteControlAutomationInstall;
  /**
   * False on mobile browsers: the mobile app has no share handler, so the
   * handoff button would lead nowhere.
   */
  showDesktopCta: boolean;
  /**
   * The list row this page stands for (the share or catalog entry it reads),
   * so New Customize's page wears the tile's identity.
   */
  listing?:
    | { readonly kind: 'shared'; readonly summary: SharedAutomationSummary }
    | { readonly kind: 'curated'; readonly summary: CuratedAutomationSummary };
}

/**
 * The source's own schedule, which whoever adds it may change. A one-time
 * run's date and time are the reader's local ones, so the server renders
 * "One time" and the browser adds them once hydrated.
 */
function suggestedSchedule(
  automation: SharedAutomationDocument,
  hydrated: boolean,
): string {
  const { trigger } = automation;
  if (trigger.kind === 'cron')
    return describeFiveFieldCron(trigger.expression) ?? trigger.expression;
  return hydrated
    ? `One time · ${new Date(trigger.runAt).toLocaleString()}`
    : 'One time';
}

const subscribeNothing = (): (() => void) => () => undefined;

/** False on the server and during hydration, true afterwards. */
function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribeNothing,
    () => true,
    () => false,
  );
}

/**
 * Signed-in Marketplace detail for a team-shared or curated automation: what
 * it does, what it needs, and the way to add it on the desktop.
 */
export function RemoteControlAutomationDetailPage({
  name,
  origin,
  unshare,
  sharedByYou,
  description,
  attribution,
  visibilityNote,
  automation,
  install,
  showDesktopCta,
  listing,
}: RemoteControlAutomationDetailPageProps): JSX.Element {
  const brand = useBrand();
  const { personalOrganizationId } = useResourceContext();
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  const hydrated = useHydrated();
  const moreMenu = (
    <RemoteControlSharedResourceMoreMenu
      name={name}
      unshare={unshare}
      audienceFacts={sharedByYou?.facts}
      origin={origin}
      copy={(() => {
        if (install.kind !== 'share') return null;
        const link = marketplaceShareLink(
          origin,
          'automation',
          install.externalId,
        );
        const access = sharedByYou
          ? marketplaceLinkAccess(sharedByYou.facts, personalOrganizationId)
          : {
              audience:
                install.audience === 'TEAM'
                  ? ('team' as const)
                  : ('organization' as const),
            };
        return link && access ? { link, access } : null;
      })()}
    />
  );
  const tile =
    discoveryEnabled && listing
      ? customizeDiscoveryIdentity(
          listing.kind === 'shared'
            ? sharedAutomationEntry(listing.summary)
            : curatedAutomationEntry(listing.summary),
        )
      : undefined;
  const addCta = showDesktopCta ? (
    <OpenInAppCta
      entity="automation"
      externalId={install.kind === 'share' ? install.externalId : install.key}
      scheme={brand.internalName}
      appName={brand.displayName}
      apiNamespace={brand.web.apiNamespace}
      audience={install.kind === 'share' ? install.audience : undefined}
      automationSource={install.kind === 'curated' ? 'curated' : undefined}
      intent="install"
      label="Install"
      expectedAutomationContentHash={install.contentHash}
      // New Customize: the tile's Add, opened in the desktop app, which is
      // where automations run.
      {...(tile
        ? {
            renderAction: (onAdd: () => void) => (
              <RemoteControlTileAddAction
                tile={tile}
                noun="automation"
                add={onAdd}
              />
            ),
          }
        : {})}
    />
  ) : null;
  if (tile && listing) {
    const source = customizeWorkflowSource(tile);
    return (
      <main
        className="mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8"
        data-testid="remote-control-automation-detail-page"
      >
        <Heading level={1} variant="page" className="sr-only">
          {REMOTE_CONTROL_MARKETPLACE_HEADING}
        </Heading>
        <RemoteControlMarketplaceDetailBreadcrumbs
          kind="automation"
          title={tile.name}
          // An automation's name is its author's own.
          privateTitle
        />
        <MarketplaceDetailPageShell
          title={tile.name}
          privateTitle
          headerActions={moreMenu}
        >
          <RemoteControlRelatedProvider subject={tile}>
            <AutomationReadDetail
              name={tile.name}
              description={tile.description}
              logo={
                <CustomizeEntryLogo
                  entry={tile}
                  McpServerLogoComponent={WebMcpServerLogo}
                />
              }
              publisher={<CustomizePublisher entry={tile} />}
              // Without a handoff from this browser, Add keeps the tile's place
              // with its reason, and Get the desktop app sits beside it.
              actions={
                addCta ? (
                  <DetailActionBar primary={addCta} />
                ) : (
                  <DetailActionBar
                    secondary={<RemoteControlDesktopAppLink />}
                    primary={
                      <RemoteControlTileAddAction
                        tile={tile}
                        noun="automation"
                      />
                    }
                  />
                )
              }
              {...(source ? { source } : {})}
              schedule={{
                value:
                  listing.kind === 'curated'
                    ? (describeFiveFieldCron(listing.summary.cronExpression) ??
                      listing.summary.cronExpression)
                    : suggestedSchedule(automation, hydrated),
                suggested: true,
              }}
              definition={automation}
              settings={
                visibilityNote !== undefined || sharedByYou ? (
                  <div className="flex flex-col gap-4">
                    {visibilityNote !== undefined && (
                      <p className="text-s fg-secondary" role="note">
                        {visibilityNote}
                      </p>
                    )}
                    {sharedByYou && (
                      <RemoteControlSharedByYou
                        resource={{ ...sharedByYou, origin }}
                      />
                    )}
                  </div>
                ) : undefined
              }
            />
          </RemoteControlRelatedProvider>
        </MarketplaceDetailPageShell>
      </main>
    );
  }
  return (
    <main
      className="mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8"
      data-testid="remote-control-automation-detail-page"
    >
      {/* Screen-reader only: the breadcrumb already names Customize. */}
      <Heading level={1} variant="page" className="sr-only">
        {REMOTE_CONTROL_MARKETPLACE_HEADING}
      </Heading>
      <RemoteControlMarketplaceDetailBreadcrumbs
        kind="automation"
        title={name}
      />
      <MarketplaceDetailPageShell
        title={name}
        contentOwnsTitle
        headerActions={moreMenu}
      >
        <div className="flex flex-col gap-8">
          <div className="flex flex-col gap-6">
            <header className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Heading level={2} variant="page" id="plugin-detail-title">
                  {name}
                </Heading>
                {attribution !== null && (
                  <p
                    className="text-s fg-secondary"
                    data-testid="remote-control-automation-attribution"
                  >
                    {attribution}
                  </p>
                )}
              </div>
              {hasMarkdownDescriptionText(description) && (
                <DescriptionMarkdown dataTestId="remote-control-automation-description">
                  {description}
                </DescriptionMarkdown>
              )}
              {visibilityNote !== undefined && (
                <p className="text-s fg-secondary" role="note">
                  {visibilityNote}
                </p>
              )}
            </header>

            <div
              className="empty:hidden"
              data-testid="remote-control-automation-install-area"
            >
              {addCta}
            </div>
          </div>
          <div>
            <AutomationDefinitionSummary automation={automation} />
          </div>
        </div>
        {sharedByYou && (
          <RemoteControlSharedByYou resource={{ ...sharedByYou, origin }} />
        )}
      </MarketplaceDetailPageShell>
    </main>
  );
}
