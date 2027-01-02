import { claudeMarketplaceNames } from '@canopy/execution-engine/lib/claude-marketplace-names';

export { claudeMarketplaceNames };

export interface PluginRefKey {
  marketplaceId: string;
  pluginName: string;
}

export interface InheritedPluginRef extends PluginRefKey {
  installPath: string;
}

export interface InheritedPluginCandidate {
  name: string;
}

export interface InheritedPluginMarketplace {
  id: string;
  name?: string;
  providerStatus?: {
    claude?: {
      marketplaceName?: string;
    };
  };
  plugins: readonly InheritedPluginCandidate[];
}

function refKey(ref: PluginRefKey): string {
  return `${ref.marketplaceId}\u0000${ref.pluginName.toLowerCase()}`;
}

function claudeInstallOf(
  claudeEnabled: ReadonlyMap<string, string>,
  marketplaceNames: readonly string[],
  pluginName: string,
): { key: string; installPath: string } | undefined {
  for (const marketplaceName of marketplaceNames) {
    const key = `${pluginName}@${marketplaceName}`;
    const installPath = claudeEnabled.get(key);
    if (installPath !== undefined) return { key, installPath };
  }
  return undefined;
}

export function inheritedClaudePluginRefs(
  marketplaces: readonly InheritedPluginMarketplace[],
  effective: { pluginRefs: readonly PluginRefKey[] },
  tombstones: { pluginRefs?: readonly PluginRefKey[] } | undefined,
  claudeEnabled: ReadonlyMap<string, string> | null,
  disabledPluginRefs: readonly PluginRefKey[] = [],
): InheritedPluginRef[] {
  if (!claudeEnabled) return [];
  const excluded = new Set<string>();
  for (const ref of effective.pluginRefs) excluded.add(refKey(ref));
  for (const ref of tombstones?.pluginRefs ?? []) excluded.add(refKey(ref));
  for (const ref of disabledPluginRefs) excluded.add(refKey(ref));
  const refs: InheritedPluginRef[] = [];
  const covered = new Set<string>();
  const namesById = new Map<string, readonly string[]>();
  for (const marketplace of marketplaces) {
    if (!namesById.has(marketplace.id))
      namesById.set(marketplace.id, claudeMarketplaceNames(marketplace));
  }
  for (const ref of [
    ...effective.pluginRefs,
    ...(tombstones?.pluginRefs ?? []),
    ...disabledPluginRefs,
  ]) {
    for (const name of namesById.get(ref.marketplaceId) ?? [
      ref.marketplaceId,
    ]) {
      for (const key of Array.from(claudeEnabled.keys())) {
        if (
          key.toLowerCase().startsWith(`${ref.pluginName.toLowerCase()}@`) &&
          key.slice(key.lastIndexOf('@') + 1) === name
        )
          covered.add(key);
      }
    }
  }
  for (const marketplace of marketplaces) {
    const marketplaceNames =
      namesById.get(marketplace.id) ?? claudeMarketplaceNames(marketplace);
    for (const plugin of marketplace.plugins) {
      const install = claudeInstallOf(
        claudeEnabled,
        marketplaceNames,
        plugin.name,
      );
      if (install === undefined || covered.has(install.key)) continue;
      covered.add(install.key);
      const ref = { marketplaceId: marketplace.id, pluginName: plugin.name };
      const key = refKey(ref);
      if (excluded.has(key)) continue;
      excluded.add(key);
      refs.push({ ...ref, installPath: install.installPath });
    }
  }
  return refs;
}
