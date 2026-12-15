import type { SystemMarketplacePlugin } from '@/lib/plugin-marketplaces/public-catalog-model';
import type { UnifiedMarketplacePluginInput } from '@canopy/ui-app/capability';
import type {
  HarnessCompatibility,
  PluginDetails,
} from '@canopy/protocol/plugins';
import type { UnifiedEntryAlternative } from '@canopy/ui-shared/lib/unified-plugin-entry';
import { backendApiUrl } from '@/lib/backend-api/base';
import { LOCAL_BACKEND_API_BASE } from '@/lib/backend-api/config';

/** Browser-safe wire model. Enrichment describes the current eligible catalog,
 * while installation must continue to use the original share reference. */
export interface CatalogPluginDetailModel {
  marketplaceId: string;
  marketplaceName: string;
  pluginKey: string;
  name: string;
  description: string;
  tryNowPrompt?: string;
  version: string | null;
  categories: string[];
  authorName: string | null;
  homepage: string | null;
  logoUrl: string | null;
  providerSupport: { claude: boolean; codex: boolean };
  /** How a desktop session loads the plugin (`pluginHarnessCompatibility`). */
  harnessCompatibility?: HarnessCompatibility;
  details: PluginDetails;
  readme: string | null;
  readmeTruncated: boolean;
  alternatives?: UnifiedEntryAlternative[];
  related: Array<{
    pluginKey: string;
    name: string;
    description: string;
    logoUrl: string | null;
    href: string;
  }>;
}

export function catalogPluginPath(
  marketplaceId: string,
  pluginKey: string,
): string {
  return `/portal/plugins/marketplace/${encodeURIComponent(marketplaceId)}/${encodeURIComponent(pluginKey)}`;
}
export function catalogPluginLogoUrl(
  marketplaceId: string,
  pluginKey: string,
  sha256: string,
): string {
  return `${backendApiUrl(`/v1/marketplace/plugins/${encodeURIComponent(marketplaceId)}/${encodeURIComponent(pluginKey)}/logo`)}?v=${encodeURIComponent(sha256)}`;
}
export function catalogPluginFileUrl(
  marketplaceId: string,
  pluginKey: string,
  path: string,
): string {
  return `${backendApiUrl(`/v1/marketplace/plugins/${encodeURIComponent(marketplaceId)}/${encodeURIComponent(pluginKey)}/files`)}?path=${encodeURIComponent(path)}`;
}

/**
 * True for a URL this module's own logo builder produced: the first-party,
 * eligibility-gated logo route under the configured backend origin. Such a URL
 * is same-origin-relative in the default deployment, so the external-image
 * policy (absolute public HTTPS only) cannot be the check that admits it.
 *
 * Both `/api` and the current base are accepted: server renders build URLs
 * from the env switch (`/api` while it is off) while the browser may have been
 * moved to the gateway prefix by the rollout flag.
 */
export function isCatalogPluginLogoUrl(value: string): boolean {
  const route = '/v1/marketplace/plugins/';
  const prefix = [
    backendApiUrl(route),
    `${LOCAL_BACKEND_API_BASE}${route}`,
  ].find((candidate) => value.startsWith(candidate));
  if (!prefix) return false;
  const [path, query = ''] = value.slice(prefix.length).split('?');
  return (
    /^[^/?#\\]+\/[^/?#\\]+\/logo$/.test(path) &&
    !path.split('/').some((segment) => segment === '..' || segment === '.') &&
    /^v=[0-9a-f]{64}$/.test(query)
  );
}

/** Public fallback shared by model/SEO; bundled client logos remain host-owned. */
export function publicCatalogPluginLogoUrl(
  plugin: SystemMarketplacePlugin,
): string | null {
  if (!plugin.logo) return null;
  return plugin.logo.type === 'url'
    ? plugin.logo.url
    : catalogPluginLogoUrl(
        plugin.marketplaceId,
        plugin.pluginKey,
        plugin.logo.sha256,
      );
}

/** The fields the paired detail needs to compare the two public listings. */
export function marketplaceComparisonPlugin(
  plugin: SystemMarketplacePlugin,
): UnifiedMarketplacePluginInput {
  return {
    name: plugin.pluginKey,
    displayName: plugin.name,
    description: plugin.description,
    ...(plugin.version ? { version: plugin.version } : {}),
    ...(plugin.sourceUrl ? { externalSourceUrl: plugin.sourceUrl } : {}),
    marketplaceId: plugin.marketplaceId,
    providerSupport: {
      claude: plugin.providerSupport.claude ? 'native' : 'none',
      codex: plugin.providerSupport.codex ? 'native' : 'none',
    },
    ...(plugin.harnessCompatibility
      ? { harnessCompatibility: plugin.harnessCompatibility }
      : {}),
    installed: false,
  };
}
