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

export function InstalledEntryStatusSection({
  entry,
  onUninstalled,
  headerOwnsRemoval = false,
  onManageSource,
  sourceName,
}: {
  sourceName?: string;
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
  onUninstalled: () => void;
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
  const removalPlan = useMemo(
    () => batchRemovalPlan(batch, entry, sourceName),
    [batch, entry, sourceName],
  );
  const pendingKeys = useMemo(
    () => batchPendingKeys(controller.pendingKeys, batch, state),
    [controller.pendingKeys, batch, state],
  );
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
