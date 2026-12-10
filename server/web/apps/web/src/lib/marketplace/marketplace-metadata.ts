import 'server-only';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import {
  buildMarketplaceItemJsonLd,
  type JsonLdObject,
} from '@/lib/seo/structured-data';
import { appCanonicalOrigin } from '@/lib/seo/site-origin';
import type { Metadata } from 'next';
import { publicCatalogPluginLogoUrl } from './catalog-plugin-detail-model';
import {
  buildBrandMetadata,
  type BuildBrandMetadataOptions,
} from '@/lib/metadata';
import {
  loadPublicMarketplaceDetail,
  loadPublicMarketplacePlugin,
} from './marketplace-detail';
import {
  marketplaceListPath,
  marketplaceSharePath,
  normalizeMarketplaceParams,
  type MarketplaceShareKind,
  type MarketplaceSearchParams,
} from './marketplace-params';

type Context = Pick<BuildBrandMetadataOptions, 'brand' | 'origin'>;

/** Individual pages opt in; protected layouts keep their default noindex. */
export function buildMarketplaceListMetadata(
  context: Context,
  tab: string,
  params: MarketplaceSearchParams,
): Metadata {
  const normalized = normalizeMarketplaceParams(tab, params);
  const appContext = { ...context, canonicalScope: 'app' as const };
  if (!normalized)
    return buildBrandMetadata({ ...appContext, index: false, follow: false });
  const url = new URL(
    marketplaceListPath(normalized.tab, normalized.query, normalized.page, {
      discover: normalized.discover,
    }),
    appCanonicalOrigin(),
  );
  return {
    ...buildBrandMetadata({
      ...appContext,
      title: CUSTOMIZE_LABEL,
      url,
      index: normalized.query === '',
      follow: true,
    }),
    alternates: { canonical: url.href },
  };
}

/** Public reads only: never redirects or discloses member-scoped metadata. */
export async function buildMarketplaceShareSeo(
  context: Context,
  kind: MarketplaceShareKind,
  id: string,
): Promise<{ metadata: Metadata; itemJsonLd: JsonLdObject | undefined }> {
  const appContext = { ...context, canonicalScope: 'app' as const };
  const detail = await loadPublicMarketplaceDetail(kind, id, context.brand.id);
  if (!detail)
    return {
      metadata: buildBrandMetadata({
        ...appContext,
        index: false,
        follow: false,
      }),
      itemJsonLd: undefined,
    };
  let title: string;
  let description: string | undefined;
  let logoUrl: string | null = null;
  switch (detail.kind) {
    case 'skill':
    case 'pipeline':
      title = detail.data.pinnedName;
      description = detail.data.pinnedDescription;
      break;
    case 'plugin':
      title = detail.data.name;
      description = detail.data.description?.trim()
        ? detail.data.description
        : (detail.catalogDetail?.description ?? undefined);
      logoUrl = detail.catalogDetail?.logoUrl ?? null;
      break;
    case 'agent':
      title = detail.data.agent.name;
      break;
    case 'automation':
      title = detail.data.automation.name;
      description = detail.data.automation.description;
      break;
    case 'collection':
      title = detail.data.collection.name;
      description = detail.data.collection.description;
      break;
    case 'blueprint':
      title = detail.data.template.name;
      description = detail.data.template.description;
      break;
    case 'bot':
      title = detail.data.bot.name;
      description = detail.data.bot.description ?? undefined;
      break;
  }
  const origin =
    kind === 'blueprint' ? new URL(appCanonicalOrigin()) : context.origin;
  const url = new URL(marketplaceSharePath(kind, detail.itemId), origin);
  return {
    itemJsonLd: buildMarketplaceItemJsonLd({
      public: true,
      canonicalPath: marketplaceSharePath(kind, detail.itemId),
      origin,
      name: title,
      description,
      type: 'CreativeWork',
    }),
    metadata: {
      ...buildBrandMetadata({
        ...appContext,
        title,
        description,
        ...(logoUrl
          ? { images: [new URL(logoUrl, appCanonicalOrigin()).href] }
          : {}),
        url,
        // A Bot's "Anyone with the link" share is handed out, not published:
        // keep its link preview but out of search (CAN-9526).
        index: kind !== 'bot',
        follow: kind !== 'bot',
      }),
      alternates: { canonical: url.href },
    },
  };
}

/** Retained metadata interface uses the same authorized projection as JSON-LD. */
export async function buildMarketplaceShareMetadata(
  context: Context,
  kind: MarketplaceShareKind,
  id: string,
): Promise<Metadata> {
  return (await buildMarketplaceShareSeo(context, kind, id)).metadata;
}

/** A desktop-only plugin gets no public metadata even for a signed-in visitor. */
export async function buildMarketplacePluginSeo(
  context: Context,
  marketplaceId: string,
  pluginKey: string,
): Promise<{ metadata: Metadata; itemJsonLd: JsonLdObject | undefined }> {
  const appContext = { ...context, canonicalScope: 'app' as const };
  const detail = await loadPublicMarketplacePlugin(
    context.brand.id,
    marketplaceId,
    pluginKey,
  );
  if (!detail)
    return {
      metadata: buildBrandMetadata({
        ...appContext,
        index: false,
        follow: false,
      }),
      itemJsonLd: undefined,
    };
  const plugin = detail.source === 'curated' ? detail.manifest : detail.plugin;
  const description =
    detail.source === 'curated'
      ? detail.manifest.shortDescription
      : detail.plugin.description;
  const logoUrl =
    detail.source === 'system'
      ? publicCatalogPluginLogoUrl(detail.plugin)
      : null;
  const url = new URL(
    `/portal/plugins/marketplace/${encodeURIComponent(marketplaceId)}/${encodeURIComponent(pluginKey)}`,
    appCanonicalOrigin(),
  );
  return {
    itemJsonLd: buildMarketplaceItemJsonLd({
      public: true,
      canonicalPath: url.pathname,
      name: plugin.name,
      description: description ?? undefined,
      type: 'CreativeWork',
    }),
    metadata: {
      ...buildBrandMetadata({
        ...appContext,
        title: plugin.name,
        description,
        ...(logoUrl
          ? { images: [new URL(logoUrl, appCanonicalOrigin()).href] }
          : {}),
        url,
        index: true,
        follow: true,
      }),
      alternates: { canonical: url.href },
    },
  };
}

export async function buildMarketplacePluginMetadata(
  context: Context,
  marketplaceId: string,
  pluginKey: string,
): Promise<Metadata> {
  return (await buildMarketplacePluginSeo(context, marketplaceId, pluginKey))
    .metadata;
}
