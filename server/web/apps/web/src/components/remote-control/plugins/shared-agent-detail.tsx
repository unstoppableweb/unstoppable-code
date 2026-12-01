'use client';

import type { JSX, ReactNode } from 'react';
import {
  describeAgentBaseModel,
  type SharedAgentDetail,
} from '@canopy/protocol/agents';
import {
  AgentReadDetail,
  CustomizeEntryLogo,
  CustomizePublisher,
  DetailActionBar,
  sharedAgentDetailItems,
} from '@canopy/ui-shared/components';
import {
  MarketplaceDetailPageShell,
  customizeDiscoveryIdentity,
  sharedAgentEntry,
  useResourceContext,
} from '@canopy/ui-app/capability';
import { useCustomizeDiscoveryEnabled } from '@canopy/ui-app/customize-discovery';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { useBrand } from '@/components/brand-provider';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import {
  REMOTE_CONTROL_MARKETPLACE_HEADING,
  RemoteControlMarketplaceDetailBreadcrumbs,
} from './marketplace-detail-breadcrumbs';
import { RemoteControlDesktopAppLink } from './remote-control-desktop-app-link';
import { RemoteControlSharedByYou } from './remote-control-shared-by-you';
import { RemoteControlSharedResourceMoreMenu } from './remote-control-shared-unshare-action';
import { WebMcpServerLogo } from './remote-control-plugins-page';
import { RemoteControlTileAddAction } from './remote-control-tile-add-action';
import { RemoteControlRelatedProvider } from './remote-control-customize-related';
import {
  RemoteControlSharedResourceDetailPage,
  sharedResourceCopyTarget,
  type RemoteControlSharedResourceDetailPageProps,
} from './shared-resource-detail';

export interface RemoteControlSharedAgentDetailPageProps extends Omit<
  RemoteControlSharedResourceDetailPageProps,
  'kind'
> {
  /** The share this page reads, which its tile is built from. */
  agent: SharedAgentDetail;
  /** The package summary, kept in New Customize's Settings. */
  packageSummary?: ReactNode;
}

/**
 * A team-shared agent on the Portal. New Customize draws it on the shared
 * agent layout with the tile's identity and Add, as desktop does; otherwise
 * it is the shared resource page every other share uses.
 */
export function RemoteControlSharedAgentDetailPage({
  agent,
  packageSummary,
  ...page
}: RemoteControlSharedAgentDetailPageProps): JSX.Element {
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  const brand = useBrand();
  const { personalOrganizationId } = useResourceContext();
  const listed = discoveryEnabled ? sharedAgentEntry(agent) : undefined;
  if (!listed)
    return <RemoteControlSharedResourceDetailPage kind="agent" {...page} />;
  const tile = customizeDiscoveryIdentity(listed);
  const { install, origin, sharedByYou, showDesktopCta } = page;
  // The tile's Add, opened in the desktop app, where agents run. Without a
  // handoff from this browser, Add keeps the tile's place with its reason,
  // and Get the desktop app sits beside it.
  const actions =
    install !== null && showDesktopCta ? (
      <DetailActionBar
        primary={
          <OpenInAppCta
            entity={install.entity}
            externalId={install.externalId}
            scheme={brand.internalName}
            appName={brand.displayName}
            apiNamespace={brand.web.apiNamespace}
            audience={install.audience}
            intent="install"
            label="Install"
            renderAction={(onAdd) => (
              <RemoteControlTileAddAction
                tile={tile}
                noun="model preset"
                add={onAdd}
              />
            )}
          />
        }
      />
    ) : (
      <DetailActionBar
        secondary={<RemoteControlDesktopAppLink />}
        primary={<RemoteControlTileAddAction tile={tile} noun="model preset" />}
      />
    );
  return (
    <main
      className="mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8"
      data-testid="remote-control-shared-agent-detail-page"
    >
      <Heading level={1} variant="page" className="sr-only">
        {REMOTE_CONTROL_MARKETPLACE_HEADING}
      </Heading>
      <RemoteControlMarketplaceDetailBreadcrumbs
        kind="agent"
        title={tile.name}
        // An agent's name is its author's own.
        privateTitle
      />
      <MarketplaceDetailPageShell
        title={tile.name}
        privateTitle
        headerActions={
          <RemoteControlSharedResourceMoreMenu
            name={tile.name}
            unshare={page.unshare}
            audienceFacts={sharedByYou?.facts}
            origin={origin}
            copy={sharedResourceCopyTarget({
              kind: 'agent',
              origin,
              install,
              sharedByYou,
              personalOrganizationId,
            })}
          />
        }
      >
        <RemoteControlRelatedProvider subject={tile}>
          <AgentReadDetail
            dataTestId="shared-agent-marketplace-detail"
            name={tile.name}
            description={tile.description}
            logo={
              <CustomizeEntryLogo
                entry={tile}
                McpServerLogoComponent={WebMcpServerLogo}
              />
            }
            publisher={<CustomizePublisher entry={tile} />}
            actions={actions}
            source={tile.sourceLabel}
            baseModel={describeAgentBaseModel(agent.agent.baseModel)}
            items={sharedAgentDetailItems(agent.agent.plugins)}
            instructions={agent.agent.instructions}
            settings={
              <div className="flex flex-col gap-4 empty:hidden">
                {packageSummary}
                {sharedByYou && (
                  <RemoteControlSharedByYou
                    resource={{ ...sharedByYou, origin }}
                  />
                )}
              </div>
            }
          />
        </RemoteControlRelatedProvider>
      </MarketplaceDetailPageShell>
    </main>
  );
}
