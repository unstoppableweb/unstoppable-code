import {
  sanitizeDesignerViewSnapshot,
  type DesignerViewPersistence,
  type DesignerViewSnapshot,
} from '@canopy/ui-app/workflows/designer';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

type StoragePort = Pick<Storage, 'getItem' | 'setItem'>;
const STORAGE_KEY_PREFIX = 'canopy.workflows.designerView.v1:';

function storageFor(storage: StoragePort | undefined): StoragePort | null {
  if (storage) return storage;
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
}

export function createDesignerViewPersistence(
  storage?: StoragePort,
): DesignerViewPersistence {
  return {
    load(key: string): Promise<DesignerViewSnapshot | null> {
      try {
        const raw = storageFor(storage)?.getItem(`${STORAGE_KEY_PREFIX}${key}`);
        if (raw === null || raw === undefined) return Promise.resolve(null);
        const parsed: unknown = JSON.parse(raw);
        return Promise.resolve(sanitizeDesignerViewSnapshot(parsed));
      } catch (error) {
        reportClientAppError(error);
        return Promise.resolve(null);
      }
    },
    save(key: string, snapshot: DesignerViewSnapshot): void {
      try {
        storageFor(storage)?.setItem(
          `${STORAGE_KEY_PREFIX}${key}`,
          JSON.stringify(snapshot),
        );
      } catch (error) {
        reportClientAppError(error);
      }
    },
  };
}

export const desktopDesignerViewPersistence: DesignerViewPersistence =
  createDesignerViewPersistence();
