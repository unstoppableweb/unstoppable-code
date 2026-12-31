import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import {
  RemoteControlPluginsConnectBanner,
  REMOTE_CONTROL_PLANS_HREF,
} from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { validateRemoteControlCatalogParam } from '@/components/remote-control/plugins/plugin-detail-params';
import {
  RemoteControlCloudPluginRelated,
  RemoteControlPluginDetail,
} from '@/components/remote-control/plugins/plugin-detail';
import { RemoteControlCloudPluginDetailPage } from '@/components/remote-control/plugins/public/remote-control-cloud-plugin-detail';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import { loadPublicMarketplacePluginDetail } from '@/lib/marketplace/marketplace-detail';
import type { RemoteControlCloudPlugin } from '@/lib/marketplace/remote-control-cloud-plugin-model';
import { RouteJsonLd } from '@/components/seo/json-ld';
import {
  buildMarketplacePluginSeo,
  buildMarketplacePluginMetadata,
} from '@/lib/marketplace/marketplace-metadata';
import { getRequestOrigin } from '@/lib/request-origin';
import { resolvePortalPluginsPrincipal } from '../../../plugins-access';

interface PageProps {
  params: Promise<{ marketplaceId: string; plugin: string }>;
}

type CloudPluginDetail = NonNullable<
  Awaited<ReturnType<typeof loadPublicMarketplacePluginDetail>>
>;

function cloudPlugin(cloud: CloudPluginDetail): RemoteControlCloudPlugin {
  if (cloud.source === 'catalog') {
    return { source: 'catalog', model: cloud.detail };
  }
  const { manifest } = cloud;
  return {
    source: 'curated',
    entry: {
      catalogKey: manifest.key,
      name: manifest.name,
      ...(manifest.authorName ? { author: manifest.authorName } : {}),
      description: manifest.shortDescription,
      ...(manifest.tryNowPrompt !== undefined
        ? { tryNowPrompt: manifest.tryNowPrompt }
        : {}),
      ...(manifest.logoUrl ? { logoUrl: manifest.logoUrl } : {}),
      categories: manifest.categories,
      components: {
        skills: manifest.skills.length,
        mcpServers: manifest.mcpServers.length,
        commands: 0,
        agents: 0,
      },
    },
  };
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const [{ marketplaceId, plugin }, brand, origin] = await Promise.all([
    params,
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  const validMarketplaceId = validateRemoteControlCatalogParam(marketplaceId, {
    allowNamespace: true,
  });
  const validPluginName = validateRemoteControlCatalogParam(plugin);
  return buildMarketplacePluginMetadata(
    { brand, origin },
    validMarketplaceId ?? '',
    validPluginName ?? '',
  );
}

export default async function PortalPluginDetailRoutePage({
  params,
}: PageProps) {
  const { marketplaceId, plugin: pluginParam } = await params;
  const validMarketplaceId = validateRemoteControlCatalogParam(marketplaceId, {
    allowNamespace: true,
  });
  const validPluginName = validateRemoteControlCatalogParam(pluginParam);
  if (validMarketplaceId === null || validPluginName === null) {
    notFound();
  }

  const [principal, brand] = await Promise.all([
    resolvePortalPluginsPrincipal(),
    getBrandForCurrentRequest(),
  ]);
  const cloud = await loadPublicMarketplacePluginDetail(
    brand.id,
    validMarketplaceId,
    validPluginName,
  );
  const plugin = cloud ? cloudPlugin(cloud) : undefined;
  const seo = cloud
    ? await buildMarketplacePluginSeo(
        { brand, origin: await getRequestOrigin() },
        validMarketplaceId,
        validPluginName,
      )
    : null;
  const structuredData = <RouteJsonLd entities={[seo?.itemJsonLd]} />;

  if (principal.kind === 'guest') {
    if (!plugin) notFound();
    return (
      <>
        {structuredData}
        <RemoteControlCloudPluginDetailPage
          plugin={plugin}
          brandName={brand.displayName}
        />
      </>
    );
  }
  if (!principal.remoteControlEntitled) {
    if (!plugin) notFound();
    return (
      <>
        {structuredData}
        <RemoteControlCloudPluginDetailPage
          plugin={plugin}
          brandName={brand.displayName}
          addHref={REMOTE_CONTROL_PLANS_HREF}
          banner={
            <RemoteControlPluginsConnectBanner remoteControlEntitled={false} />
          }
        >
          <RemoteControlCloudPluginRelated plugin={plugin} />
        </RemoteControlCloudPluginDetailPage>
      </>
    );
  }

  const marketplaceSourcesEnabled = await isCloudPluginMarketplacesEnabled();
  return (
    <>
      {structuredData}
      <RemoteControlPluginDetail
        cloudFallback={plugin}
        brandName={brand.displayName}
        marketplaceSourcesEnabled={marketplaceSourcesEnabled}
      />
    </>
  );
}
