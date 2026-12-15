import type {
  InstalledItemStatus,
  InstalledItemTarget,
  InstalledItemUninstallTarget,
} from '@canopy/protocol/installed-items';
import {
  installedItemTargetKey,
  type InstalledEntryStatusStates,
  type InstalledItemStatusController,
} from '@canopy/ui-shared/lib';

interface MarketplaceMutationTargets {
  readonly status: ReadonlySet<string>;
  readonly remove: ReadonlySet<string>;
}

/** Project the targets the current ready rows expose to Marketplace mutations. */
export function marketplaceMutationTargets(
  entryStatusStates: InstalledEntryStatusStates,
  canUninstall: boolean,
  hasDesktopProof: boolean,
): MarketplaceMutationTargets {
  const status = new Set<string>();
  const remove = new Set<string>();
  for (const state of Object.values(entryStatusStates)) {
    if (state.kind !== 'ready') continue;
    status.add(installedItemTargetKey(state.item.target));
    for (const item of state.configurations)
      status.add(installedItemTargetKey(item.target));
    if (
      canUninstall &&
      state.item.removable &&
      state.item.uninstallTarget !== undefined &&
      (hasDesktopProof || state.item.uninstallTarget.kind === 'account-mcp')
    )
      remove.add(installedItemTargetKey(state.item.uninstallTarget));
  }
  return { status, remove };
}

interface MarketplaceCommandBinding extends MarketplaceMutationTargets {
  readonly scope: object;
  readonly removalScopeFor: (target: InstalledItemUninstallTarget) => object;
  readonly uninstallInstalled: InstalledItemStatusController['uninstall'];
}

/** Dispatch only against the current committed authority for the row. */
export function dispatchMarketplaceStatus(
  authorized: MarketplaceCommandBinding,
  current: MarketplaceCommandBinding | null,
  setInstalledStatus: InstalledItemStatusController['setStatus'],
  onDispatch: () => void,
  target: InstalledItemTarget,
  status: InstalledItemStatus,
): ReturnType<InstalledItemStatusController['setStatus']> {
  if (
    current?.scope !== authorized.scope ||
    !current.status.has(installedItemTargetKey(target))
  )
    return Promise.resolve({ ok: false, notices: [] });
  onDispatch();
  return setInstalledStatus(target, status);
}

/**
 * Dispatch only against the current committed authority for the row. The
 * `companions` are the linked copies the confirmation listed (CAN-9864):
 * they fold under the item's row and have no row of their own here, so the
 * computer alone guards them, removing only copies the item still links.
 */
export function dispatchMarketplaceUninstall(
  authorized: MarketplaceCommandBinding,
  current: MarketplaceCommandBinding | null,
  onDispatch: () => void,
  target: InstalledItemUninstallTarget,
  companions?: Parameters<InstalledItemStatusController['uninstall']>[1],
): ReturnType<InstalledItemStatusController['uninstall']> {
  if (
    current?.scope !== authorized.scope ||
    current.removalScopeFor(target) !== authorized.removalScopeFor(target) ||
    !current.remove.has(installedItemTargetKey(target))
  )
    return Promise.resolve({ ok: false, notices: [] });
  onDispatch();
  return current.uninstallInstalled(target, companions);
}
