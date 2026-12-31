import { type JSX, useCallback, useMemo } from 'react';
import { useCustomizeDiscoveryEnabled } from '@canopy/ui-app/capability';
import {
  batchOutcome,
  batchPendingKeys,
  batchRemovalPlan,
  batchStatusTargets,
  collectCopyMembers,
  copiesNotRemovedMessage,
  entryHasInstalledStatus,
  installedBatch,
  installedEntryStatusState,
  InstalledItemStatusRow,
  type InstalledItemMutationOutcome,
  type UnifiedPluginEntry,
} from '@canopy/ui-shared';
import type {
  InstalledItemStatus,
  InstalledItemTarget,
  InstalledItemUninstallTarget,
} from '@canopy/protocol/installed-items';
import { useDesktopInstalledItemStatuses } from '@/hooks/useDesktopInstalledItemStatuses';
import { addToast } from '@/stores/toastStore';

/**
 * The installed-item Status row for a desktop detail page (CAN-4255): status
 * picker, provider notices and Uninstall. Renders nothing for browse-only
 * entries and kinds without an installed status.
 *
 * A plugin's status change also runs on the installed copies its saved links
 * name (`alsoAvailableFrom` entries marked `addedWithItem`, CAN-7547). The
 * uninstall confirmation lists those copies, and the item's uninstall
 * removes them too (`UNINSTALL_REMOVES_COMPANIONS`, CAN-9832). With
 * `WORKS_WITH_SHOWS_LINKED_COMPANIONS` off no copy is marked, and the row
 * covers only the primary.
 */
export function InstalledEntryStatusSection({
  entry,
  onUninstalled,
  headerOwnsRemoval = false,
  onManageSource,
  sourceName,
}: {
  /** This listing's marketplace, named in a batch uninstall's list. */
  sourceName?: string;
  /** Opens the marketplace that owns this item. */
  onManageSource?: () => void;
  entry: Pick<UnifiedPluginEntry, 'state' | 'ref' | 'name' | 'integration'> &
    Partial<
      Pick<
        UnifiedPluginEntry,
        | 'alsoAvailableFrom'
        | 'installedHarnesses'
        | 'harnessRows'
        | 'sourceLabel'
      >
    >;
  /** Leaves the detail once the item is gone. */
  onUninstalled: () => void;
  /**
   * The detail's header ⋯ already removes the item (a skill's Delete or
   * Remove), so Status offers no second ⋯ with its own Uninstall.
   */
  headerOwnsRemoval?: boolean;
}): JSX.Element | null {
  const enabled = entryHasInstalledStatus({ ...entry, state: 'installed' });
  const controller = useDesktopInstalledItemStatuses(enabled);
  const { setStatus, uninstall } = controller;
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  const state = useMemo(
    () =>
      enabled
        ? installedEntryStatusState(
            entry.ref,
            controller.state,
            entry.integration?.connections,
          )
        : null,
    [enabled, entry.ref, entry.integration, controller.state],
  );
  const batch = useMemo(
    () =>
      installedBatch(
        state,
        enabled && discoveryEnabled
          ? collectCopyMembers(
              entry.ref,
              entry.alsoAvailableFrom,
              controller.state,
            )
          : [],
      ),
    [
      state,
      enabled,
      discoveryEnabled,
      entry.ref,
      entry.alsoAvailableFrom,
      controller.state,
    ],
  );
  // One plan names the copies the confirmation lists and the request sends
  // (CAN-9864), the same rule the Customize row's confirmation uses.
  const removalPlan = useMemo(
    () => batchRemovalPlan(batch, entry, sourceName),
    [batch, entry, sourceName],
  );
  const pendingKeys = useMemo(
    () => batchPendingKeys(controller.pendingKeys, batch, state),
    [controller.pendingKeys, batch, state],
  );
  // A lone copy takes the controller's own path, unbatched.
  const onSetStatus = useCallback(
    async (
      target: InstalledItemTarget,
      status: InstalledItemStatus,
    ): Promise<InstalledItemMutationOutcome> => {
      if (batch.length < 2) return setStatus(target, status);
      return batchOutcome(
        await Promise.all(
          batchStatusTargets(batch, target).map((each) =>
            setStatus(each, status),
          ),
        ),
      );
    },
    [batch, setStatus],
  );
  // The item's uninstall carries the copies the confirmation lists, and
  // main removes only those (CAN-9832). A copy it could not remove stays
  // installed as its own item; the page still closes, so a toast says so in
  // fixed copy.
  const removalCopies = removalPlan.companions;
  const itemName = entry.name;
  const onUninstall = useCallback(
    async (
      target: InstalledItemUninstallTarget,
    ): Promise<InstalledItemMutationOutcome> => {
      const outcome = await uninstall(target, removalCopies);
      if (outcome.ok && outcome.copiesNotRemoved !== undefined)
        addToast(copiesNotRemovedMessage(itemName), 'warning');
      return outcome;
    },
    [uninstall, itemName, removalCopies],
  );
  if (!state || !entryHasInstalledStatus(entry, controller.state)) return null;
  return (
    <InstalledItemStatusRow
      itemName={entry.name}
      state={state}
      pendingKeys={pendingKeys}
      onSetStatus={onSetStatus}
      onUninstall={headerOwnsRemoval ? undefined : onUninstall}
      onUninstalled={onUninstalled}
      removalScope={removalPlan.rows}
      onManageSource={onManageSource}
      testId="plugins-entry-detail-status"
    />
  );
}
