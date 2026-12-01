'use client';

import { useMemo, type JSX } from 'react';
import { useRouter } from 'next/navigation';
import { DetailEntityTypeProvider } from '@canopy/ui-shared/components';
import type { RemoteControlCloudPlugin } from '@/lib/marketplace/remote-control-cloud-plugin-model';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { useBrand } from '@/components/brand-provider';
import {
  RemoteControlPluginsConnectBanner,
  RemoteControlPluginsConnectPrompt,
} from './remote-control-plugins-connect-prompt';
import { useRemoteControlMarketplaceSourceLink } from './use-remote-control-marketplace-source-link';
import {
  RemoteControlCatalogPluginDetailSection,
  RemoteControlCloudPluginSummary,
} from './public/remote-control-cloud-plugin-detail';
import { RemoteControlMarketplaceDetailPageFrame } from './marketplace-detail-page-frame';
import { useRemoteControlRelatedSection } from './remote-control-customize-related';
import {
  useMarketplacePluginInstall,
  type MarketplacePluginInstall,
  type MarketplacePluginTarget,
} from './use-marketplace-plugin-install';

export function RemoteControlCloudPluginRelated({
  plugin,
}: {
  plugin: RemoteControlCloudPlugin;
}): JSX.Element | null {
  const brand = useBrand();
  const related = useRemoteControlRelatedSection(
    plugin.source === 'catalog'
      ? {
          id: `mkt:${plugin.model.marketplaceId}/${plugin.model.pluginKey}`,
          kind: 'plugin',
          categories: plugin.model.categories,
          publisher: plugin.model.authorName ?? plugin.model.marketplaceName,
          marketplaceSourceName: plugin.model.marketplaceName,
        }
      : {
          id: `curated:${plugin.entry.catalogKey ?? plugin.entry.name}`,
          kind: 'plugin',
          categories: [...plugin.entry.categories],
          publisher: plugin.entry.author ?? brand.displayName,
        },
  );
  if (related === null) return null;
  if (plugin.source === 'catalog') return <>{related}</>;
  return (
    <div className="mx-auto w-full max-w-7xl px-4 pb-8 sm:px-6 lg:px-8">
      {related}
    </div>
  );
}

/** What the selected computer installs for this plugin (CAN-7442). */
function useCloudPluginTarget(
  plugin: RemoteControlCloudPlugin,
): MarketplacePluginTarget | null {
  const marketplaceId =
    plugin.source === 'catalog' ? plugin.model.marketplaceId : null;
  const pluginName =
    plugin.source === 'catalog'
      ? plugin.model.pluginKey
      : (plugin.entry.catalogKey ?? null);
  return useMemo((): MarketplacePluginTarget | null => {
    if (pluginName === null) return null;
    return marketplaceId === null
      ? { kind: 'curated', pluginName }
      : { kind: 'catalog', marketplaceId, pluginName };
  }, [marketplaceId, pluginName]);
}

/**
 * The cloud catalog's account of a plugin: a catalog plugin renders its rich
 * detail under the page's Marketplace heading; a curated one keeps its
 * summary. With a live computer selected, Add installs there (CAN-7442);
 * otherwise it leads to pairing.
 */
function CloudPluginFallback({
  plugin,
  brandName,
  marketplaceSourcesEnabled,
  liveInstall,
}: {
  plugin: RemoteControlCloudPlugin;
  brandName: string;
  marketplaceSourcesEnabled: boolean;
  liveInstall: MarketplacePluginInstall | null;
}): JSX.Element {
  const router = useRouter();
  const onOpenSource = useRemoteControlMarketplaceSourceLink({
    marketplaceId:
      plugin.source === 'catalog' ? plugin.model.marketplaceId : '',
    enabled: marketplaceSourcesEnabled && plugin.source === 'catalog',
  });
  const onAdd = (): void => router.push(`${CHAT_PAGE}?pair=1`);
  return (
    <div data-testid="remote-control-plugin-detail-cloud-fallback">
      {plugin.source === 'catalog' ? (
        <RemoteControlCatalogPluginDetailSection
          model={plugin.model}
          brandName={brandName}
          onAdd={onAdd}
          titleAs="h2"
          onOpenSource={onOpenSource}
          related={<RemoteControlCloudPluginRelated plugin={plugin} />}
          liveInstall={liveInstall}
        />
      ) : (
        <>
          <RemoteControlCloudPluginSummary
            entry={plugin.entry}
            onAdd={onAdd}
            liveInstall={liveInstall}
          />
          <RemoteControlCloudPluginRelated plugin={plugin} />
        </>
      )}
    </div>
  );
}

/**
 * The Marketplace plugin detail page. The paired desktop's own detail came
 * over its Portal session, which is retired (CAN-5986): the page shows the
 * cloud catalog's account of the plugin when it has one, and otherwise
 * offers to connect a desktop. With a live computer selected, the plugin
 * installs there and the connect banner is hidden (CAN-7442). A plugin only
 * the computer knows keeps the connect prompt.
 */
export function RemoteControlPluginDetail({
  cloudFallback,
  brandName,
  marketplaceSourcesEnabled = false,
}: {
  /** The cloud marketplace flag: without it no source page exists to open. */
  marketplaceSourcesEnabled?: boolean;
  /**
   * The cloud catalog's account of this plugin, when it has one. Absent for
   * a desktop-only plugin, which is not visible without its desktop.
   */
  cloudFallback?: RemoteControlCloudPlugin;
  /** Named by the rich fallback's own copy. */
  brandName: string;
}): JSX.Element {
  return cloudFallback ? (
    <CloudPluginDetail
      plugin={cloudFallback}
      brandName={brandName}
      marketplaceSourcesEnabled={marketplaceSourcesEnabled}
    />
  ) : (
    <DetailEntityTypeProvider kind="plugin">
      <RemoteControlMarketplaceDetailPageFrame>
        <div
          className="flex flex-col items-center gap-6 py-10"
          data-testid="remote-control-plugin-detail-connect"
        >
          <RemoteControlPluginsConnectPrompt remoteControlEntitled />
        </div>
      </RemoteControlMarketplaceDetailPageFrame>
    </DetailEntityTypeProvider>
  );
}

function CloudPluginDetail({
  plugin,
  brandName,
  marketplaceSourcesEnabled,
}: {
  plugin: RemoteControlCloudPlugin;
  brandName: string;
  marketplaceSourcesEnabled: boolean;
}): JSX.Element {
  const target = useCloudPluginTarget(plugin);
  const liveInstall = useMarketplacePluginInstall(
    target,
    plugin.source === 'catalog' ? plugin.model.name : plugin.entry.name,
  );
  return (
    <DetailEntityTypeProvider kind="plugin">
      <RemoteControlMarketplaceDetailPageFrame
        banner={
          liveInstall === null ? (
            <RemoteControlPluginsConnectBanner remoteControlEntitled />
          ) : undefined
        }
      >
        <CloudPluginFallback
          plugin={plugin}
          brandName={brandName}
          marketplaceSourcesEnabled={marketplaceSourcesEnabled}
          liveInstall={liveInstall}
        />
      </RemoteControlMarketplaceDetailPageFrame>
    </DetailEntityTypeProvider>
  );
}
