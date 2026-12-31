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

/**
 * Whether one Add also installs native copies for the harnesses the item
 * can't serve (CAN-9832), only from verified official marketplaces
 * (`isCompanionSource`), and leaves those harnesses to the copy instead of
 * converting the item for them. The item's uninstall removes them again
 * (`UNINSTALL_REMOVES_COMPANIONS`), except a copy another item links.
 */
export const AUTOMATIC_COMPANION_INSTALLS: boolean = true;

/**
 * The catalog as the companion rule reads it: each listing's harness rows
 * read the way the renderer's catalog does (`projectDesktopMarketplaceInventory`),
 * so main and the Works with promise pass the rule the same rows. Pass the
 * served snapshot (records included).
 */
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

/** What one Add of a plugin does about native copies, from one snapshot. */
export interface CompanionDecision {
  /** The copies the Add would install or link (`pluginCompanionCandidates`). */
  readonly candidates: readonly ItemHarnessCompanion[];
  /** The harnesses a copy serves instead of the item (`companionServedHarnesses`). */
  readonly served: ReadonlySet<HarnessCompatibilityHarness>;
}

/**
 * Main's reading of the shared rule for one plugin, so every Add installs
 * the same copies (CAN-9832): the candidates and the harnesses they serve
 * instead of the item (fix 2), both from the served snapshot and saved
 * links the Works with promise reads.
 */
export function companionDecisionFromCatalog(
  marketplaces: readonly MarketplaceInfo[],
  item: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
  records: Readonly<Record<string, ItemHarnessInstalls>>,
): CompanionDecision {
  const catalog = companionCatalog(marketplaces);
  const index = companionCatalogIndex(catalog);
  const linkedCopies = companionKeysLinkedElsewhere(
    undefined,
    Object.entries(records).map(
      ([key, record]): ItemCompanionLinks => [
        key,
        companionLinkKeys(record.companions),
      ],
    ),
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

/**
 * The record keys whose rows the decision for `item` reads: the item's own
 * and every listing of the same integration (`companionNameKey`). Only
 * these are served (outside changes read from disk), so one decision never
 * reads every record's files.
 */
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
