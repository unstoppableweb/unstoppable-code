import { dirname } from 'node:path';

import type { StorageOwnershipRow } from '../../storage/writer-authority';
import { isDaemonPreferencesWriter } from './daemon-writer-row';
import {
  logPreferencesWarning,
  type PreferencesDocument,
  type PreferencesLog,
} from './document';
import { readPreferencesGeneration } from './generation';
import {
  findFlipBackupRestore,
  type FlipBackupRestore,
} from './silent-restore';

export interface DowngradeResetRestoreOptions {
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly log: PreferencesLog;
}

export type DowngradeResetRestore = (
  document: PreferencesDocument,
  stored: string,
) => Promise<string>;

export function createDowngradeResetRestore(
  options: DowngradeResetRestoreOptions,
): DowngradeResetRestore {
  const restores = !isDaemonPreferencesWriter(options.ownership);
  const served = new Map<string, FlipBackupRestore>();
  const logged = new Set<string>();
  return async (document, stored) => {
    if (!restores) return stored;
    const restore = await findFlipBackupRestore({
      directory: dirname(document.key),
      backupPrefix: 'preferences.backup-',
      primaryText: stored,
      readGeneration: () => readPreferencesGeneration(document),
      served: served.get(document.key),
    });
    if (restore === null) return stored;
    served.set(document.key, restore);
    if (!logged.has(restore.backupPath)) {
      logged.add(restore.backupPath);
      logPreferencesWarning(
        options.log,
        'Preferences reset by an older version were restored from their backup.',
        { backupPath: restore.backupPath, generation: restore.generation },
      );
    }
    return restore.text;
  };
}
