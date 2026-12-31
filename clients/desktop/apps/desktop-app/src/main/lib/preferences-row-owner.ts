import { dirname } from 'node:path';
import type { PreferencesDocument } from '@canopy/core-runtime/node/preferences';
import { assertRowWritable } from '@canopy/core-runtime/node/pipeline/store';

export function assertPreferencesRowWritable(filePath: string): Promise<void> {
  return assertRowWritable(dirname(filePath), 'preferences', 'electron_main');
}

export function withPreferencesOwnerCheck(
  document: PreferencesDocument,
): PreferencesDocument {
  const check = (): Promise<void> => assertPreferencesRowWritable(document.key);
  return {
    ...document,
    async install(slot, content): Promise<void> {
      await check();
      await document.install(slot, content);
    },
    async ensureFolder(): Promise<void> {
      await check();
      await document.ensureFolder();
    },
    async installBackup(location, content): Promise<void> {
      await check();
      await document.installBackup(location, content);
    },
    async pruneBackups(): Promise<void> {
      await check();
      await document.pruneBackups();
    },
  };
}
