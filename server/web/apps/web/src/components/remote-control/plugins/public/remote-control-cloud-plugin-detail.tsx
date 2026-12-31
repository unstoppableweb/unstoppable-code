'use client';

import type { JSX, ReactNode } from 'react';
import type {
  RemoteControlCloudPlugin,
  RemoteControlCloudPluginEntry,
} from '@/lib/marketplace/remote-control-cloud-plugin-model';
import type { CatalogPluginDetailModel } from '@/lib/marketplace/catalog-plugin-detail-model';
import {
  MarketplaceDetailPageShell,
  PluginCatalogDetail,
} from '@canopy/ui-app/capability';
import { buildTryItPrompt } from '@canopy/protocol/try-it';
import { useCustomizeDiscoveryEnabled } from '@canopy/ui-app/customize-discovery';
import { CLOUD_CURATED_PLUGIN_MARKETPLACE_ID } from '@/lib/capabilities/cloud-capability-ids';
import {
  DetailEntityTypeProvider,
  DetailPageActions,
} from '@canopy/ui-shared/components';
import { useRouter } from 'next/navigation';
import { useGuestGate } from '@/components/guest-gate';
import { currentGuestReturnPath } from '@/components/remote-control/sidebar/guest-sign-in';
import { RemoteControlMarketplaceDetailBreadcrumbs } from '../marketplace-detail-breadcrumbs';
import { RemoteControlMarketplaceDetailPageFrame } from '../marketplace-detail-page-frame';
import { WebMcpServerLogo } from '../remote-control-plugins-page';
import { RemoteControlCatalogPluginDetail } from './remote-control-catalog-plugin-detail';
import { WebTryItPrimaryCta } from '../web-try-it-primary-cta';
import type { MarketplacePluginInstall } from '../use-marketplace-plugin-install';

const ADD_SIGN_IN_PROMPT = {
  title: 'Log in to add this plugin',
  body: 'Adding a plugin needs an account and the desktop app.',
} as const;

function useAddAction(onAdd: (() => void) | undefined): () => void {
  const guestGate = useGuestGate();
  return (
    onAdd ??
    ((): void => {
      guestGate.interceptSignIn({
        ...ADD_SIGN_IN_PROMPT,
        callbackUrl: currentGuestReturnPath(),
      });
    })
  );
}

function liveInstallCtaProps(
  liveInstall: MarketplacePluginInstall | null | undefined,
  add: () => void,
): {
  installation: 'catalog' | MarketplacePluginInstall['installation'];
  onInstall: () => void;
  installBusy?: boolean;
  installDisabled?: boolean;
} {
  if (!liveInstall) return { installation: 'catalog', onInstall: add };
  if (liveInstall.installation === 'installed')
    return {
      installation: 'catalog',
      onInstall: liveInstall.install,
      installDisabled: true,
    };
  return {
    installation: liveInstall.installation,
    onInstall: liveInstall.install,
    installBusy: liveInstall.busy,
  };
}

export function RemoteControlCloudPluginSummary({
  entry,
  onAdd,
  liveInstall,
}: {
  entry: RemoteControlCloudPluginEntry;
  onAdd?: () => void;
  liveInstall?: MarketplacePluginInstall | null;
}): JSX.Element {
  const add = useAddAction(onAdd);
  const catalogId = entry.catalogKey ?? entry.name;
  return (
    <div data-testid="remote-control-cloud-plugin-detail">
      <RemoteControlMarketplaceDetailBreadcrumbs
        kind="plugin"
        title={entry.name}
      />
      <MarketplaceDetailPageShell title={entry.name}>
        <DetailPageActions
          primary={
            <WebTryItPrimaryCta
              capability={{
                kind: 'plugin',
                sourceId: CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
                catalogId,
                name: entry.name,
              }}
              prompt={buildTryItPrompt({
                kind: 'plugin',
                name: entry.name,
                description: entry.description,
                tryNowPrompt: entry.tryNowPrompt,
              })}
              runtimeSelections={
                entry.catalogKey
                  ? {
                      skillRefs: [],
                      pluginRefs: [
                        {
                          marketplaceId: CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
                          pluginName: entry.catalogKey,
                        },
                      ],
                    }
                  : undefined
              }
              {...liveInstallCtaProps(liveInstall, add)}
            />
          }
        />
        <PluginCatalogDetail
          entry={entry}
          McpServerLogoComponent={WebMcpServerLogo}
        />
      </MarketplaceDetailPageShell>
    </div>
  );
}

export function RemoteControlCatalogPluginDetailSection({
  model,
  brandName,
  onAdd,
  titleAs,
  onOpenSource,
  related,
  liveInstall,
}: {
  model: CatalogPluginDetailModel;
  brandName: string;
  onAdd?: () => void;
  titleAs: 'h1' | 'h2';
  onOpenSource?: () => void;
  related?: ReactNode;
  liveInstall?: MarketplacePluginInstall | null;
}): JSX.Element {
  const add = useAddAction(onAdd);
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  return (
    <div data-testid="remote-control-cloud-plugin-detail">
      <RemoteControlMarketplaceDetailBreadcrumbs
        kind="plugin"
        title={model.name}
      />
      <MarketplaceDetailPageShell title={model.name} contentOwnsTitle>
        <RemoteControlCatalogPluginDetail
          model={model}
          brandName={brandName}
          titleAs={titleAs}
          onOpenSource={onOpenSource}
          relatedContent={discoveryEnabled ? related : undefined}
          installed={liveInstall?.installation === 'installed'}
          primaryAction={
            <WebTryItPrimaryCta
              capability={{
                kind: 'plugin',
                sourceId: model.marketplaceId,
                catalogId: model.pluginKey,
                name: model.name,
              }}
              prompt={buildTryItPrompt({
                kind: 'plugin',
                name: model.name,
                description: model.description,
                tryNowPrompt: model.tryNowPrompt,
              })}
              runtimeSelections={{
                skillRefs: [],
                pluginRefs: [
                  {
                    marketplaceId: model.marketplaceId,
                    pluginName: model.pluginKey,
                  },
                ],
              }}
              harnessSupport={model.providerSupport}
              {...liveInstallCtaProps(liveInstall, add)}
            />
          }
        />
      </MarketplaceDetailPageShell>
    </div>
  );
}

export function RemoteControlCloudPluginDetailPage({
  plugin,
  addHref,
  banner,
  brandName,
  children,
}: {
  plugin: RemoteControlCloudPlugin;
  addHref?: string;
  banner?: ReactNode;
  brandName: string;
  children?: ReactNode;
}): JSX.Element {
  const router = useRouter();
  const onAdd = addHref ? (): void => router.push(addHref) : undefined;
  return (
    <DetailEntityTypeProvider kind="plugin">
      <RemoteControlMarketplaceDetailPageFrame
        banner={banner}
        headingAs={plugin.source === 'catalog' ? 'p' : 'h1'}
      >
        {plugin.source === 'catalog' ? (
          <RemoteControlCatalogPluginDetailSection
            model={plugin.model}
            brandName={brandName}
            onAdd={onAdd}
            titleAs="h1"
            related={children}
          />
        ) : (
          <>
            <RemoteControlCloudPluginSummary
              entry={plugin.entry}
              onAdd={onAdd}
            />
            {children}
          </>
        )}
      </RemoteControlMarketplaceDetailPageFrame>
    </DetailEntityTypeProvider>
  );
}
