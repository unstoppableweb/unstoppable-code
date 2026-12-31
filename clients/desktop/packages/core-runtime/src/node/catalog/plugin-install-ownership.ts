import {
  canonicalInstalledItemRef,
  installedItemKey,
  type InstalledItemRef,
} from '@canopy/protocol/installed-items';
import {
  harnessInstallItemKey,
  type ItemHarnessCompanion,
  type ItemHarnessInstalls,
  type MarketplaceInfo,
} from '@canopy/protocol/plugins';
import type { HarnessInstallRecordStore } from './harness-install-record-store';

export interface InstallTarget {
  readonly marketplaceId: string;
  readonly pluginName: string;
}

export interface PluginOwnershipPort {
  /** From the preference authority, never a second preferences file reader. */
  pendingUninstalls(): Promise<
    readonly { readonly target: InstalledItemRef }[]
  >;
  readonly records: Pick<
    HarnessInstallRecordStore<ItemHarnessInstalls>,
    'read' | 'update'
  >;
  /** Shared with the companion claim coordinator. Fence even an in-flight Add. */
  noteDirectPluginAdd(key: string): void;
}

export async function uninstallPending(
  ownership: PluginOwnershipPort,
  marketplaces: readonly MarketplaceInfo[],
  target: InstallTarget,
): Promise<boolean> {
  const pending = await ownership.pendingUninstalls();
  if (!pending.length) return false;
  const key = (item: InstalledItemRef): string =>
    installedItemKey(canonicalInstalledItemRef(item, marketplaces));
  const requested = key({
    kind: 'plugin',
    marketplaceId: target.marketplaceId,
    pluginName: target.pluginName,
  });
  return pending.some(
    (entry) =>
      entry.target.kind === 'plugin' && key(entry.target) === requested,
  );
}

/** A direct install takes ownership of a copy under every name it is known
 * by (the listing name and, when the copy renames it, the installed manifest
 * name). Advance each name's direct-add fence first, so an in-flight claim
 * under either generation is refused, then drop matching links through the
 * existing cross-process record fence, rechecking inside the update. */
export async function releasePluginCompanions(
  ownership: PluginOwnershipPort,
  targets: readonly InstallTarget[],
): Promise<void> {
  const keys = new Set(
    targets.map((target) =>
      harnessInstallItemKey({
        kind: 'plugin',
        marketplaceId: target.marketplaceId,
        pluginName: target.pluginName,
      }),
    ),
  );
  for (const key of keys) ownership.noteDirectPluginAdd(key);
  const owned = (link: ItemHarnessCompanion): boolean =>
    keys.has(harnessInstallItemKey(link.item));
  const records = await ownership.records.read();
  for (const [parent, record] of Object.entries(records)) {
    if (keys.has(parent) || !record.companions?.some(owned)) continue;
    await ownership.records.update(parent, (current) => {
      if (!current?.companions) return current;
      const companions = current.companions.filter((link) => !owned(link));
      if (companions.length === current.companions.length) return current;
      if (!companions.length && !Object.keys(current.harnesses).length)
        return undefined;
      return {
        ...current,
        companions: companions.length ? companions : undefined,
      };
    });
  }
}
