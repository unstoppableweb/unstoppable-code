import {
  ExclusiveMaintenanceRefusedError,
  withExclusiveOfflineMaintenance,
  type ExclusiveMaintenanceOptions,
} from './exclusive-window';

export class ItemStoreMaintenanceRefusedError extends ExclusiveMaintenanceRefusedError {
  constructor(refusal: ExclusiveMaintenanceRefusedError) {
    super(refusal.reason, {
      cause: refusal.underlying,
      peers: refusal.peers,
      held: refusal.held,
    });
    this.name = 'ItemStoreMaintenanceRefusedError';
  }
}

export function createItemStoreQuiesce(
  options: ExclusiveMaintenanceOptions,
): <T>(op: () => Promise<T>) => Promise<T> {
  const frozen: ExclusiveMaintenanceOptions = Object.freeze({
    ...options,
    targets: Object.freeze([...options.targets]),
  });
  return async <T>(op: () => Promise<T>): Promise<T> => {
    try {
      return await withExclusiveOfflineMaintenance(frozen, () => op());
    } catch (error) {
      if (
        error instanceof ExclusiveMaintenanceRefusedError &&
        !(error instanceof ItemStoreMaintenanceRefusedError)
      )
        throw new ItemStoreMaintenanceRefusedError(error);
      throw error;
    }
  };
}
