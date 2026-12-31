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
    // Storage blocked: the width default applies and choices last the visit.
    reportClientAppError(error);
    return null;
  }
}

/** Renderer-local preference, never metadata in a workflow's worktree. */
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
        // An unreadable entry counts as no choice: the width default applies.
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
        // Quota and privacy failures never undo an in-memory choice.
        reportClientAppError(error);
      }
    },
  };
}

export const desktopDesignerViewPersistence: DesignerViewPersistence =
  createDesignerViewPersistence();
