import type {
  PluginProviderSupport,
  PluginsCache,
} from '@canopy/execution-engine/types/plugins';
import type {
  AgentProviderType,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import {
  PLUGIN_PROVIDER_SUPPORT_INDEX_MAX_FALLBACK_AGE_MS,
  PLUGIN_PROVIDER_SUPPORT_INDEX_TTL_MS,
} from './constants';

export type PluginProviderSupportIndex = Map<string, PluginProviderSupport>;

let cachedPluginProviderSupportIndex: PluginProviderSupportIndex | null = null;

let cachedPluginProviderSupportIndexLoadedAt = 0;

let loadingPluginProviderSupportIndex: Promise<PluginProviderSupportIndex | null> | null =
  null;

export function pluginProviderSupportKey(
  marketplaceId: string,
  pluginName: string,
): string {
  return `${marketplaceId}\u0000${pluginName.toLowerCase()}`;
}

export function buildPluginProviderSupportIndex(
  cache: PluginsCache,
): PluginProviderSupportIndex {
  const index: PluginProviderSupportIndex = new Map();
  for (const marketplace of cache.marketplaces) {
    for (const plugin of marketplace.plugins) {
      index.set(
        pluginProviderSupportKey(plugin.marketplaceId, plugin.name),
        plugin.providerSupport,
      );
    }
  }
  return index;
}

export function getCachedPluginProviderSupportIndex(): PluginProviderSupportIndex | null {
  return cachedPluginProviderSupportIndex;
}

export function getFreshEnoughPluginProviderSupportIndex(): PluginProviderSupportIndex | null {
  if (!cachedPluginProviderSupportIndex) return null;
  const age = Date.now() - cachedPluginProviderSupportIndexLoadedAt;
  return age <= PLUGIN_PROVIDER_SUPPORT_INDEX_MAX_FALLBACK_AGE_MS
    ? cachedPluginProviderSupportIndex
    : null;
}

let pluginProviderSupportLoadGeneration = 0;

export function getPluginProviderSupportLoadGeneration(): number {
  return pluginProviderSupportLoadGeneration;
}

export function invalidatePluginProviderSupportIndexLoad(
  expectedGeneration?: number,
): void {
  if (
    expectedGeneration !== undefined &&
    expectedGeneration !== pluginProviderSupportLoadGeneration
  ) {
    return;
  }
  pluginProviderSupportLoadGeneration += 1;
  loadingPluginProviderSupportIndex = null;
}

export async function loadPluginProviderSupportIndex(): Promise<PluginProviderSupportIndex | null> {
  if (
    cachedPluginProviderSupportIndex &&
    Date.now() - cachedPluginProviderSupportIndexLoadedAt <
      PLUGIN_PROVIDER_SUPPORT_INDEX_TTL_MS
  ) {
    return cachedPluginProviderSupportIndex;
  }

  if (loadingPluginProviderSupportIndex) {
    return loadingPluginProviderSupportIndex;
  }

  if (
    typeof window === 'undefined' ||
    typeof window.plugins?.loadMarketplaces !== 'function'
  ) {
    return null;
  }

  const generation = pluginProviderSupportLoadGeneration;
  const isCurrent = (): boolean =>
    generation === pluginProviderSupportLoadGeneration;

  const load: Promise<PluginProviderSupportIndex | null> = window.plugins
    .loadMarketplaces()
    .then((result) => {
      if (!result.success || !result.data) {
        return null;
      }
      if (!isCurrent()) {
        return null;
      }
      const index = buildPluginProviderSupportIndex(result.data);
      cachedPluginProviderSupportIndex = index;
      cachedPluginProviderSupportIndexLoadedAt = Date.now();
      return index;
    })
    .catch(() => null)
    .finally(() => {
      if (loadingPluginProviderSupportIndex === load) {
        loadingPluginProviderSupportIndex = null;
      }
    });

  loadingPluginProviderSupportIndex = load;
  return load;
}

export function providerAllowsPluginSupport(
  support: PluginProviderSupport,
  providerType: AgentProviderType | undefined,
): boolean {
  if (!providerType) return true;
  if (providerType === 'codex') {
    return support.codex !== 'none';
  }
  return support.claude === 'native';
}

export function sanitizePluginSelectionsForProvider(
  selections: ChatTabPluginSelections | undefined,
  providerType: AgentProviderType | undefined,
  supportIndex: PluginProviderSupportIndex | null,
): ChatTabPluginSelections | undefined {
  if (!selections || !supportIndex || selections.pluginRefs.length === 0) {
    return selections;
  }

  const removedPluginKeys = new Set<string>();
  const pluginRefs = selections.pluginRefs.filter((ref) => {
    const key = pluginProviderSupportKey(ref.marketplaceId, ref.pluginName);
    const support = supportIndex.get(key);
    if (!support || providerAllowsPluginSupport(support, providerType)) {
      return true;
    }
    removedPluginKeys.add(key);
    return false;
  });

  if (removedPluginKeys.size === 0) {
    return selections;
  }

  const mcpHttpAuthPreferences = selections.mcpHttpAuthPreferences?.filter(
    (preference) => {
      const { target } = preference;
      return (
        target.kind !== 'plugin' ||
        !removedPluginKeys.has(
          pluginProviderSupportKey(target.marketplaceId, target.pluginName),
        )
      );
    },
  );

  const nextSelections: ChatTabPluginSelections = {
    ...selections,
    pluginRefs,
  };
  if (mcpHttpAuthPreferences && mcpHttpAuthPreferences.length > 0) {
    nextSelections.mcpHttpAuthPreferences = mcpHttpAuthPreferences;
  } else {
    delete nextSelections.mcpHttpAuthPreferences;
  }
  return nextSelections;
}

export function sanitizePluginSelectionsWithCachedSupport(
  selections: ChatTabPluginSelections | undefined,
  providerType: AgentProviderType | undefined,
): ChatTabPluginSelections | undefined {
  return sanitizePluginSelectionsForProvider(
    selections,
    providerType,
    getCachedPluginProviderSupportIndex(),
  );
}
