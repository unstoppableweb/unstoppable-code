import {
  PLUGIN_HARNESSES,
  pluginInfoHarnessRows,
} from '@canopy/plugin-interop/harness-support';
import {
  ITEM_INSTALL_HARNESSES,
  companionKeysLinkedElsewhere,
  companionLinkKeys,
  harnessInstallItemKey,
  parseHarnessCompatibility,
  type HarnessCompatibilityHarness,
  type HarnessInstallItemRef,
  type ItemCompanionLinks,
  type ItemHarnessCompanion,
  type ItemHarnessInstalls,
  type MarketplaceInfo,
} from '@canopy/protocol/plugins';
import {
  companionCatalogIndex,
  companionNameKey,
  companionServedHarnesses,
  pluginCompanionCandidates,
  type CompanionCatalogMarketplace,
} from '@canopy/ui-shared/lib/plugin-companions';
import { pluginNeedsInstall } from '@canopy/ui-shared/lib/plugin-install-status';

export const AUTOMATIC_COMPANION_INSTALLS: boolean = true;

function companionCatalog(
  marketplaces: readonly MarketplaceInfo[],
): CompanionCatalogMarketplace[] {
  return marketplaces.map((marketplace) => ({
    ...marketplace,
    plugins: marketplace.plugins.map((plugin) => ({
      name: plugin.name,
      ...(plugin.displayName !== undefined
        ? { displayName: plugin.displayName }
        : {}),
      ...(plugin.externalSource !== undefined
        ? { externalSource: plugin.externalSource }
        : {}),
      harnessRows: pluginInfoHarnessRows(
        plugin,
        PLUGIN_HARNESSES,
        true,
        false,
        pluginNeedsInstall(plugin),
        parseHarnessCompatibility(plugin.harnessCompatibility),
      ),
    })),
  }));
}

export interface CompanionDecision {
  readonly candidates: readonly ItemHarnessCompanion[];
  readonly served: ReadonlySet<HarnessCompatibilityHarness>;
}

export function companionDecisionFromCatalog(
  marketplaces: readonly MarketplaceInfo[],
  item: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
  records: Readonly<Record<string, ItemHarnessInstalls>>,
): CompanionDecision {
  const catalog = companionCatalog(marketplaces);
  const index = companionCatalogIndex(catalog);
  const linkedCopies = companionKeysLinkedElsewhere(
    undefined,
    Object.entries(records).map(([key, record]): ItemCompanionLinks => [
      key,
      companionLinkKeys(record.companions),
    ]),
  );
  return {
    candidates: pluginCompanionCandidates(
      catalog,
      item,
      ITEM_INSTALL_HARNESSES,
      index,
    ),
    served: companionServedHarnesses(
      catalog,
      item,
      ITEM_INSTALL_HARNESSES,
      linkedCopies,
      index,
    ),
  };
}

export function companionRelatedKeys(
  marketplaces: readonly MarketplaceInfo[],
  item: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
): Set<string> {
  const owner = marketplaces
    .find((entry) => entry.id === item.marketplaceId)
    ?.plugins.find(
      (entry) => entry.name.toLowerCase() === item.pluginName.toLowerCase(),
    );
  const keys = new Set<string>();
  if (owner === undefined) return keys;
  const key = companionNameKey(owner);
  for (const marketplace of marketplaces)
    for (const plugin of marketplace.plugins)
      if (companionNameKey(plugin) === key)
        keys.add(
          harnessInstallItemKey({
            kind: 'plugin',
            marketplaceId: marketplace.id,
            pluginName: plugin.name,
          }),
        );
  return keys;
}
