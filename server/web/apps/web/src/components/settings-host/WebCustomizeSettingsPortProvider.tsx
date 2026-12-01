'use client';

import { useRouter } from 'next/navigation';
import {
  createContext,
  useContext,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import type { DesktopInventoryKind } from '@canopy/protocol/desktop-inventory';
import {
  CustomizeSettingsPortProvider,
  type CustomizeSettingsPort,
} from '@canopy/ui-app/settings/customize';
import type { InstalledItemSnapshotState } from '@canopy/ui-shared/lib';
import { useSyncedDesktopInventory } from '@/components/remote-control/plugins/use-synced-desktop-inventory';
import { syncedInventoryPause } from '@/lib/desktop-inventory/synced-inventory-client';
import { customizeManagementPath } from '@/lib/marketplace/marketplace-params';

const LOADING: InstalledItemSnapshotState = { kind: 'loading' };
const NO_SYNCED_SNAPSHOT: InstalledItemSnapshotState = {
  kind: 'unsupported',
  reason: 'Connect your desktop to view installed items.',
};

/**
 * Whether the account may read the synced desktop inventory: Remote Control
 * availability plus entitlement, resolved by the account layout with the read
 * route's own gate (CAN-6037).
 */
const SyncedInventoryAvailableContext = createContext(false);

/**
 * Only the snapshot: a read of every kind is bounded, and pipeline documents
 * could push `installed_items` past its cut.
 */
const SYNCED_KINDS: readonly DesktopInventoryKind[] = ['installed_items'];

/**
 * A desktop's installed items, from the snapshot it synced as its
 * `installed_items` inventory document (CAN-6037). The live status read went
 * through a paired desktop's Portal session, retired with Portal (CAN-5986).
 * Read-only: the sections only count the snapshot's items.
 */
function useWebSnapshotState(): InstalledItemSnapshotState {
  const { phase } = useSyncedDesktopInventory({
    enabled: useContext(SyncedInventoryAvailableContext),
    kinds: SYNCED_KINDS,
  });
  if (phase.kind === 'ready' && phase.inventory.installedItems !== null) {
    // The synced computer has paused syncing, so the counts may be out of
    // date (CAN-7262).
    const syncPaused = syncedInventoryPause(phase.inventory);
    return {
      kind: 'ready',
      snapshot: phase.inventory.installedItems,
      ...(phase.inventory.installedItemsSyncedAt !== null
        ? { syncedAt: phase.inventory.installedItemsSyncedAt }
        : {}),
      ...(syncPaused !== null ? { syncPaused } : {}),
    };
  }
  if (phase.kind === 'loading') return LOADING;
  // A failed synced read, or one without the snapshot (an older desktop).
  return NO_SYNCED_SNAPSHOT;
}

/**
 * Fills the shared Plugins and MCP servers sections on web. It mounts around
 * every account page, so it holds a stable port and reads nothing itself.
 */
export function WebCustomizeSettingsPortProvider({
  syncedInventoryAvailable,
  children,
}: {
  readonly syncedInventoryAvailable: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const router = useRouter();
  const port = useMemo(
    (): CustomizeSettingsPort => ({
      useInstalledItemSnapshotState: useWebSnapshotState,
      openCustomize: (target): void => {
        router.push(customizeManagementPath(target));
      },
    }),
    [router],
  );
  return (
    <SyncedInventoryAvailableContext.Provider value={syncedInventoryAvailable}>
      <CustomizeSettingsPortProvider value={port}>
        {children}
      </CustomizeSettingsPortProvider>
    </SyncedInventoryAvailableContext.Provider>
  );
}
