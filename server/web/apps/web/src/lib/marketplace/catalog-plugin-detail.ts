import 'server-only';
import { cache } from 'react';
import {
  getSystemMarketplaceCatalog,
  getSystemMarketplacePlugin,
} from '@/lib/plugin-marketplaces/marketplace-catalog';
import {
  describeMarketplaceVariant,
  marketplacePackageGroup,
  officialMarketplaceProvider,
} from '@canopy/ui-shared/lib/unified-plugin-entry';
import { pluginHarnessCompatibility } from '@canopy/plugin-interop/harness-compatibility';
import { isPublicCatalogPluginKey } from '@/lib/plugin-marketplaces/public-system-ids';
import { loggerFor } from '@/lib/logger';
import { pluginShareCatalogRef } from './plugin-share-catalog-ref';
import {
  catalogPluginPath,
  publicCatalogPluginLogoUrl,
  type CatalogPluginDetailModel,
} from './catalog-plugin-detail-model';

const readSystemCatalog = cache(getSystemMarketplaceCatalog);
const readSystemListing = cache(getSystemMarketplacePlugin);

function alternateMarketplaceId(marketplaceId: string): string | undefined {
  const provider = officialMarketplaceProvider(marketplaceId);
  if (provider === 'Claude') return 'openai-curated';
  if (provider === 'Codex') return 'claude-plugins-official';
  return undefined;
}

export async function loadCatalogPluginDetail(
  brand: string,
  marketplaceId: string,
  pluginKey: string,
): Promise<CatalogPluginDetailModel | null> {
  if (!isPublicCatalogPluginKey(pluginKey)) return null;
  const alternateMarketplace = alternateMarketplaceId(marketplaceId);
  const [catalog, alternate] = await Promise.all([
    readSystemCatalog(brand, marketplaceId),
    alternateMarketplace
      ? readSystemListing(brand, alternateMarketplace, pluginKey).catch(
          () => null,
        )
      : null,
  ]);
  const plugin = catalog?.plugins.find((item) => item.pluginKey === pluginKey);
  if (!catalog || !plugin) return null;
  const alternateProvider =
    alternate && officialMarketplaceProvider(alternate.marketplaceId);
  const packageGroup = marketplacePackageGroup(
    plugin.pluginKey,
    plugin.sourceUrl ?? undefined,
  );
  const samePackage =
    alternate &&
    alternateProvider &&
    packageGroup !== undefined &&
    packageGroup ===
      marketplacePackageGroup(
        alternate.pluginKey,
        alternate.sourceUrl ?? undefined,
      );
  const others = catalog.plugins.filter((item) => item.pluginKey !== pluginKey);
  const matches = others.filter((item) =>
    item.categories.some((category) => plugin.categories.includes(category)),
  );
  const related = (matches.length ? matches : others)
    .sort((left, right) =>
      left.name < right.name
        ? -1
        : left.name > right.name
          ? 1
          : left.pluginKey < right.pluginKey
            ? -1
            : left.pluginKey > right.pluginKey
              ? 1
              : 0,
    )
    .slice(0, 6);
  // The desktop's rule, with the facet its row for this listing has: the
  // listing's own app. So the other app's Native, read from the repository's
  // other manifest, is dropped as the desktop replaces it with a converted
  // copy. The facet has no details: the public ones leave out hooks, so a
  // harness only they could rate shows no support label.
  const ownApp = officialMarketplaceProvider(marketplaceId);
  const harnessCompatibility =
    plugin.harnessCompatibility &&
    pluginHarnessCompatibility({
      facets:
        ownApp === 'Claude'
          ? { claude: { name: plugin.pluginKey } }
          : ownApp === 'Codex'
            ? { codex: { name: plugin.pluginKey } }
            : {},
      harnessCompatibility: plugin.harnessCompatibility,
    });
  return {
    marketplaceId,
    marketplaceName: catalog.name,
    pluginKey,
    name: plugin.name,
    description: plugin.description,
    ...(plugin.tryNowPrompt !== undefined
      ? { tryNowPrompt: plugin.tryNowPrompt }
      : {}),
    version: plugin.version,
    categories: plugin.categories,
    authorName: plugin.authorName ?? null,
    homepage: plugin.homepage ?? null,
    logoUrl: publicCatalogPluginLogoUrl(plugin),
    providerSupport: plugin.providerSupport,
    ...(harnessCompatibility ? { harnessCompatibility } : {}),
    details: plugin.details ?? {
      skills: [],
      commands: [],
      agents: [],
      hooks: [],
      mods: [],
      mcpServers: [],
      lspServers: [],
      hasReadme: false,
    },
    readme: plugin.readme ?? null,
    readmeTruncated: plugin.readmeTruncated ?? false,
    ...(samePackage && alternate && alternateProvider
      ? {
          alternatives: [
            {
              entryId: catalogPluginPath(
                alternate.marketplaceId,
                alternate.pluginKey,
              ),
              label: `${alternateProvider} marketplace`,
              ref: {
                type: 'marketplace-plugin',
                marketplaceId: alternate.marketplaceId,
                pluginName: alternate.pluginKey,
              },
              marketplaceVariant: describeMarketplaceVariant(
                alternateProvider,
                plugin.version,
                alternate.version,
              ),
            },
          ],
        }
      : {}),
    related: related.map((item) => ({
      pluginKey: item.pluginKey,
      name: item.name,
      description: item.description,
      logoUrl: publicCatalogPluginLogoUrl(item),
      href: catalogPluginPath(marketplaceId, item.pluginKey),
    })),
  };
}

/** Call only after a public share has been authorized. Misses are normal;
 * enrichment failures are diagnosed without exposing exception details. */
export async function loadPluginShareCatalogDetail(
  brand: string,
  ref: unknown,
): Promise<CatalogPluginDetailModel | null> {
  const mapped = pluginShareCatalogRef(ref);
  if (!mapped) return null;
  try {
    return await loadCatalogPluginDetail(
      brand,
      mapped.marketplaceId,
      mapped.pluginKey,
    );
  } catch {
    loggerFor('marketplace').warn('marketplace.plugin_enrichment_failed', {
      marketplaceId: mapped.marketplaceId,
      pluginKey: mapped.pluginKey,
    });
    return null;
  }
}
