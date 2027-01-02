import {
  marketplaceDisplayName,
  marketplacePublisherDisplayName,
} from '@canopy/ui-shared/lib/official-marketplace-products';
import {
  isValidGitHubRepoRef,
  normalizeGitHubRepoRef,
  serializeCodexPluginSource,
  serializeShareableSource,
  systemCatalogGithubRepo,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type {
  UnifiedBundledMcpServerInput,
  UnifiedMarketplaceInput,
  UnifiedMarketplacePluginInput,
} from './unifiedPluginEntries';

const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

const GITHUB_SSH_PATTERN = /^git@github\.com:([^/]*)\//i;

export function githubOwner(url: string | undefined): string | undefined {
  if (url === undefined || url === '') return undefined;
  const ssh = GITHUB_SSH_PATTERN.exec(url);
  if (ssh) {
    const owner = ssh[1];
    return owner !== undefined && GITHUB_OWNER_PATTERN.test(owner)
      ? owner
      : undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') {
    return undefined;
  }
  const owner = parsed.pathname.split('/')[1];
  if (owner === undefined || !GITHUB_OWNER_PATTERN.test(owner)) {
    return undefined;
  }
  return owner;
}

export function githubRepoRef(source: string | undefined): string | undefined {
  const trimmed = source?.trim();
  if (!trimmed) return undefined;
  const owner = githubOwner(trimmed);
  let ref = trimmed;
  if (owner !== undefined) {
    const path = GITHUB_SSH_PATTERN.test(trimmed)
      ? trimmed.slice(trimmed.indexOf(':') + 1)
      : new URL(trimmed).pathname.slice(1);
    ref = `${owner}/${path.split('/')[1]?.replace(/\.git$/i, '') ?? ''}`;
  }
  return isValidGitHubRepoRef(ref) ? normalizeGitHubRepoRef(ref) : undefined;
}

function catalogPluginKey(source: string, pluginName: string): string {
  return `${source}|${pluginName.trim().toLowerCase()}`;
}

export function shareRefCatalogKey(
  ref: ShareablePluginRef,
): string | undefined {
  if (ref.type === 'skill') return undefined;
  try {
    return catalogPluginKey(
      ref.type === 'codex_plugin'
        ? serializeCodexPluginSource(ref.marketplace)
        : serializeShareableSource(ref.marketplace),
      ref.plugin_name,
    );
  } catch {
    return undefined;
  }
}

export function marketplacePluginCatalogKeys(
  marketplace: Pick<UnifiedMarketplaceInput, 'id' | 'builtIn' | 'sourceUrl'>,
  pluginName: string,
): string[] {
  const repo =
    githubRepoRef(marketplace.sourceUrl) ??
    githubRepoRef(systemCatalogGithubRepo(marketplace.id));
  return [
    serializeCodexPluginSource({ type: 'codex-builtin', id: marketplace.id }),
    ...(marketplace.builtIn === true
      ? [serializeShareableSource({ type: 'builtin', id: 'app' })]
      : []),
    ...(repo ? [serializeShareableSource({ type: 'github', repo })] : []),
  ].map((source) => catalogPluginKey(source, pluginName));
}

function pluginExternalSourceUrl(
  plugin: Pick<
    UnifiedMarketplacePluginInput,
    'externalSource' | 'externalSourceUrl'
  >,
): string | undefined {
  return plugin.externalSourceUrl ?? plugin.externalSource?.url;
}

function nativeProvider(
  plugin: UnifiedMarketplacePluginInput,
): 'Claude' | 'Codex' | undefined {
  if (plugin.providerSupport?.claude === 'native') return 'Claude';
  if (plugin.providerSupport?.codex === 'native') return 'Codex';
  return undefined;
}

export function pluginSourceLabel(
  marketplace: UnifiedMarketplaceInput,
  plugin: UnifiedMarketplacePluginInput,
): string {
  const provider = nativeProvider(plugin);
  const name = marketplaceDisplayName(marketplace.name);
  if (provider === undefined) return name;
  const owner =
    githubOwner(pluginExternalSourceUrl(plugin)) ??
    githubOwner(marketplace.sourceUrl);
  if (owner !== undefined)
    return `${provider} · ${marketplacePublisherDisplayName(owner)}`;
  if (name.toLowerCase().startsWith(provider.toLowerCase())) {
    return name;
  }
  return `${provider} · ${name}`;
}

export function pluginPackageKey(
  plugin: Pick<
    UnifiedMarketplacePluginInput,
    'externalSource' | 'externalSourceUrl'
  >,
): string | undefined {
  const url = pluginExternalSourceUrl(plugin);
  if (url === undefined || url === '') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  return `${parsed.origin}${parsed.pathname}`
    .toLowerCase()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
}

export function bundledMcpServersOf(
  plugin: UnifiedMarketplacePluginInput,
): readonly UnifiedBundledMcpServerInput[] {
  return plugin.bundledMcpServers ?? plugin.details?.mcpServers ?? [];
}

export { mcpEndpointKey } from '@canopy/ui-shared';
