import { shell } from 'electron';
import type { PlatformTrashServices } from '@canopy/core-runtime';

export const electronTrashServices: PlatformTrashServices = Object.freeze({
  trashItem: (path: string): Promise<void> => shell.trashItem(path),
});
