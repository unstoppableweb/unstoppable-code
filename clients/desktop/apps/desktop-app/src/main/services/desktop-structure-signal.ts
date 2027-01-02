import {
  requestDesktopSessionSnapshotInvalidation,
  type StructuralStaleSource,
} from './desktop-session-snapshot-invalidation';
import { notifyDesktopInventoryChanged } from './desktop-inventory-sync-signals';

export function scheduleDesktopStructureChanged(
  source: StructuralStaleSource,
): void {
  requestDesktopSessionSnapshotInvalidation(source);
  notifyDesktopInventoryChanged(['pipelines']);
}
