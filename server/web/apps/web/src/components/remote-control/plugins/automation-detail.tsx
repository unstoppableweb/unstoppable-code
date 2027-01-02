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
import { useBotsLabsEnabled } from '@/components/bots/bots-labs';
import { useBrand } from '@/components/brand-provider';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import {
  REMOTE_CONTROL_MARKETPLACE_HEADING,
  RemoteControlMarketplaceDetailBreadcrumbs,
} from './marketplace-detail-breadcrumbs';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

export const AUTOMATIONS_TAB_PATH = '/portal/plugins/workflows';

export type RemoteControlAutomationInstall =
  | {
      kind: 'share';
      externalId: string;
      contentHash: string;
      audience: 'TEAM' | 'ORGANIZATION';
    }
  | {
      kind: 'curated';
      key: string;
      contentHash: string;
    };

export interface RemoteControlAutomationDetailPageProps {
  name: string;
  origin?: string;
  unshare?: RemoteControlSharedResourceUnshare;
  sharedByYou?: RemoteControlSharedByYouResource;
  description: string;
  attribution: string | null;
  visibilityNote?: string;
  automation: SharedAutomationDocument;
  install: RemoteControlAutomationInstall;
  showDesktopCta: boolean;
  listing?:
    | { readonly kind: 'shared'; readonly summary: SharedAutomationSummary }
    | { readonly kind: 'curated'; readonly summary: CuratedAutomationSummary };
}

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

function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribeNothing,
    () => true,
    () => false,
  );
}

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
  const botsOn = useBotsLabsEnabled();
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
          privateTitle
        />
        <MarketplaceDetailPageShell
          title={tile.name}
          privateTitle
          headerActions={moreMenu}
        >
          <RemoteControlRelatedProvider subject={tile}>
            <AutomationReadDetail
              botsOn={botsOn}
              name={tile.name}
              description={tile.description}
              logo={
                <CustomizeEntryLogo
                  entry={tile}
                  McpServerLogoComponent={WebMcpServerLogo}
                />
              }
              publisher={<CustomizePublisher entry={tile} />}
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
            <AutomationDefinitionSummary
              automation={automation}
              botsOn={botsOn}
            />
          </div>
        </div>
        {sharedByYou && (
          <RemoteControlSharedByYou resource={{ ...sharedByYou, origin }} />
        )}
      </MarketplaceDetailPageShell>
    </main>
  );
}
