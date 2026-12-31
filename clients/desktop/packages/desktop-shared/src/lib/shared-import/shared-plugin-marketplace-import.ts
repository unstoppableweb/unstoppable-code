import { SHARED_PLUGIN_PIN_UNAVAILABLE, type SharedImportPort } from './port';
import type {
  MarketplaceInfo,
  PluginsCache,
} from '@canopy/execution-engine/types/plugins';
import { isBuiltInPluginMarketplaceId } from '@canopy/execution-engine/types/plugins';
import {
  normalizeGitHubRepoRef,
  sharedPluginRow,
  type ShareableDynamicPluginRef,
  type ShareableGitHubSource,
  type ShareablePluginRef,
  type ShareablePluginSource,
} from '@canopy/execution-engine/plugin-refs';
import { parseGitHubRepo } from '../github-repo';

export interface ImportedSharedPluginRef {
  marketplaceId: string;
  pluginName: string;
  installed: boolean;
}

function isAlreadyAddedError(message: string | undefined): boolean {
  return (message ?? '').toLowerCase().includes('already');
}

export function findMarketplaceByRepo(
  cache: PluginsCache | null | undefined,
  repo: string,
): MarketplaceInfo | null {
  if (!cache) return null;
  let target: string;
  try {
    target = normalizeGitHubRepoRef(repo);
  } catch {
    return null;
  }
  for (const marketplace of cache.marketplaces) {
    const parsedRepo = parseGitHubRepo(marketplace.sourceUrl);
    if (!parsedRepo) continue;
    try {
      if (normalizeGitHubRepoRef(parsedRepo) === target) {
        return marketplace;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function findBuiltInMarketplace(
  cache: PluginsCache | null | undefined,
): MarketplaceInfo | null {
  if (!cache) return null;
  return (
    cache.marketplaces.find(
      (marketplace) =>
        marketplace.builtIn === true ||
        isBuiltInPluginMarketplaceId(marketplace.id),
    ) ?? null
  );
}

function findPlugin(
  marketplace: MarketplaceInfo,
  pluginName: string,
): MarketplaceInfo['plugins'][number] | null {
  return sharedPluginRow(marketplace.plugins, pluginName) ?? null;
}

export async function recordSharedHostedPlugin(
  port: SharedImportPort,
  ref: Extract<ShareablePluginRef, { type: 'plugin' | 'claude_plugin' }>,
  marketplaceId: string,
  plugin: Pick<MarketplaceInfo['plugins'][number], 'name' | 'externalSource'>,
): Promise<void> {
  if (ref.marketplace.type !== 'github' || plugin.externalSource !== undefined)
    return;
  const result = await port.plugins.installSharedPlugin(
    ref,
    marketplaceId,
    plugin.name,
    '',
  );
  if (!result.success)
    throw Object.assign(
      new Error(result.error ?? "This plugin isn't installed."),
      { appError: result.appError },
    );
}

export async function importSharedMarketplacePlugin(
  port: SharedImportPort,
  marketplace: ShareablePluginSource,
  pluginName: string,
  options: {
    onProgress?: (label: string) => void;
    revision?: string;
  } = {},
): Promise<ImportedSharedPluginRef> {
  const { revision, ...rest } = options;
  if (marketplace.type === 'builtin') {
    if (revision !== undefined) throw new Error(SHARED_PLUGIN_PIN_UNAVAILABLE);
    return importBuiltInMarketplacePlugin(port, pluginName, rest);
  }
  return importGitHubMarketplacePlugin(
    port,
    {
      type: 'plugin',
      marketplace,
      plugin_name: pluginName,
      ...(revision === undefined ? {} : { revision }),
    },
    rest,
  );
}

async function importBuiltInMarketplacePlugin(
  port: SharedImportPort,
  pluginName: string,
  options: { onProgress?: (label: string) => void },
): Promise<ImportedSharedPluginRef> {
  options.onProgress?.('Locating built-in plugin…');
  const initial = await port.plugins.loadMarketplaces();
  if (!initial.success || !initial.data) {
    throw new Error(initial.error ?? 'Failed to load marketplaces.');
  }

  let cache: PluginsCache = initial.data;
  let marketplace = findBuiltInMarketplace(cache);
  let plugin = marketplace ? findPlugin(marketplace, pluginName) : null;

  if (!marketplace || !plugin) {
    const refreshed = await port.plugins.refreshMarketplaces('always');
    if (!refreshed.success || !refreshed.data) {
      throw new Error(
        refreshed.error ?? 'Failed to refresh the built-in marketplace.',
      );
    }
    cache = refreshed.data;
    marketplace = findBuiltInMarketplace(cache);
    plugin = marketplace ? findPlugin(marketplace, pluginName) : null;
  }

  if (!marketplace || !plugin) {
    throw new Error(
      `Built-in plugin "${pluginName}" was not found in the local catalog.`,
    );
  }

  return {
    marketplaceId: marketplace.id,
    pluginName: plugin.name,
    installed: false,
  };
}

async function importGitHubMarketplacePlugin(
  port: SharedImportPort,
  ref: ShareableDynamicPluginRef & {
    marketplace: ShareableGitHubSource;
    revision?: string;
  },
  options: { onProgress?: (label: string) => void },
): Promise<ImportedSharedPluginRef> {
  const repo = ref.marketplace.repo;
  const pluginName = ref.plugin_name;
  const initial = await port.plugins.loadMarketplaces();
  if (!initial.success || !initial.data) {
    throw new Error(initial.error ?? 'Failed to load marketplaces.');
  }

  let marketplace = findMarketplaceByRepo(initial.data, repo);
  const recordedByAdd = !marketplace;
  let cache = initial.data;
  let installed = false;
  if (!marketplace) {
    options.onProgress?.('Adding marketplace…');
    const addResult = await port.plugins.addMarketplace(repo, ref);
    installed = addResult.success;
    if (!addResult.success && !isAlreadyAddedError(addResult.error)) {
      throw Object.assign(
        new Error(addResult.error ?? `Failed to add marketplace "${repo}".`),
        { appError: addResult.appError },
      );
    }
    const refreshed = await port.plugins.refreshMarketplaces();
    if (!refreshed.success || !refreshed.data) {
      throw new Error(
        refreshed.error ??
          `Failed to refresh marketplaces after adding "${repo}".`,
      );
    }
    cache = refreshed.data;
    marketplace = findMarketplaceByRepo(cache, repo);
  }

  if (!marketplace) {
    throw new Error(`Marketplace "${repo}" did not appear after registration.`);
  }

  let plugin = findPlugin(marketplace, pluginName);
  if (!plugin) {
    const refreshed = await port.plugins.refreshMarketplaces('always');
    if (!refreshed.success || !refreshed.data) {
      throw new Error(
        refreshed.error ?? `Failed to refresh marketplace "${repo}".`,
      );
    }
    cache = refreshed.data;
    marketplace = findMarketplaceByRepo(cache, repo);
    plugin = marketplace ? findPlugin(marketplace, pluginName) : null;
  }

  if (!marketplace || !plugin) {
    throw new Error(`Plugin "${pluginName}" was not found in "${repo}".`);
  }

  if (!recordedByAdd || ref.revision !== undefined)
    await recordSharedHostedPlugin(port, ref, marketplace.id, plugin);

  if (plugin.externalSource?.url) {
    options.onProgress?.('Installing plugins…');
    const installResult = await port.plugins.installSharedPlugin(
      ref,
      marketplace.id,
      plugin.name,
      plugin.externalSource.url,
    );
    if (!installResult.success) {
      throw Object.assign(
        new Error(
          installResult.error ?? `Failed to install plugin "${plugin.name}".`,
        ),
        { appError: installResult.appError },
      );
    }
    installed = true;
    const after = await port.plugins.loadMarketplacesCacheOnly();
    const current =
      after.success && after.data
        ? findMarketplaceByRepo(after.data, repo)
        : null;
    const row = current ? findPlugin(current, pluginName) : null;
    if (current && row) {
      marketplace = current;
      plugin = row;
    }
  }

  return {
    marketplaceId: marketplace.id,
    pluginName: plugin.name,
    installed,
  };
}
