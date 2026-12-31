import type { SystemMarketplacePlugin } from '@/lib/plugin-marketplaces/public-catalog-model';
import type { UnifiedMarketplacePluginInput } from '@canopy/ui-app/capability';
import type {
  HarnessCompatibility,
  PluginDetails,
} from '@canopy/protocol/plugins';
import type { UnifiedEntryAlternative } from '@canopy/ui-shared/lib/unified-plugin-entry';
import { backendApiUrl } from '@/lib/backend-api/base';
import { LOCAL_BACKEND_API_BASE } from '@/lib/backend-api/config';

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
