import type { RemoteInventorySyncChange } from '../remote-control/remote-control-service';
import type {
  DesktopInventoryDeleteHooks,
  DesktopInventoryDeleteStatus,
  DesktopInventoryUploadStatus,
} from './desktop-inventory-sync-service';

export interface InventorySyncGateInputs {
  allowIncoming: boolean;
  inventorySyncEnabled: boolean;
}

interface InventorySyncGatedService {
  setGateOpen(open: boolean): void;
  setUploadStatus(status: DesktopInventoryUploadStatus): void;
}

export function inventoryUploadStatus(
  inputs: InventorySyncGateInputs,
): DesktopInventoryUploadStatus {
  if (!inputs.inventorySyncEnabled) return 'off';
  return inputs.allowIncoming ? 'syncing' : 'paused';
}

export function applyInventorySyncGate(
  inputs: InventorySyncGateInputs,
  service: InventorySyncGatedService,
): void {
  service.setGateOpen(inputs.allowIncoming && inputs.inventorySyncEnabled);
  service.setUploadStatus(inventoryUploadStatus(inputs));
}

export interface InventorySyncRemoteControl {
  inventoryAccountKeys(): readonly string[];
  clearInventoryDeletePending(accountKeys: readonly string[]): Promise<void>;
  setInventoryDeleteStatus(status: DesktopInventoryDeleteStatus): void;
}

export function inventorySyncDeleteHooks(
  remoteControl: () => InventorySyncRemoteControl | null,
): DesktopInventoryDeleteHooks {
  return {
    currentAccountKeys: (): readonly string[] =>
      remoteControl()?.inventoryAccountKeys() ?? [],
    onDeleteSucceeded: async (
      accountKeys: readonly string[],
    ): Promise<void> => {
      await remoteControl()?.clearInventoryDeletePending(accountKeys);
    },
    onDeleteStatusChanged: (status): void => {
      remoteControl()?.setInventoryDeleteStatus(status);
    },
  };
}

interface InventorySyncSettingTarget extends InventorySyncGatedService {
  restorePendingDelete(accountKeys: readonly string[]): void;
  optIn(keepDeleteFor: readonly string[]): Promise<void>;
  optOut(accountKeys: readonly string[]): Promise<void>;
}

export function applyInventorySyncSettingChange(
  change: RemoteInventorySyncChange,
  inventory: InventorySyncSettingTarget,
  logError: (message: string, error: unknown) => void,
): void {
  if (change.cause === 'loaded') {
    applyInventorySyncGate(change, inventory);
    inventory.restorePendingDelete(change.deletePendingForUserIds);
    return;
  }
  if (change.inventorySyncEnabled) {
    void inventory
      .optIn(change.deletePendingForUserIds)
      .catch((error: unknown) => {
        logError('Inventory sync could not resume', error);
      });
    return;
  }
  void inventory
    .optOut(change.deletePendingForUserIds)
    .catch((error: unknown) => {
      logError('Inventory sync opt-out failed', error);
    });
}
