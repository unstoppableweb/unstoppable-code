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

/*
 * The silent restore for Electron main while it writes preferences (CAN-8422):
 * a build up to v1.16.1 resets a version 2 file to version 1 defaults behind
 * a `preferences.backup-*` copy, and the primary read serves that copy until
 * the next save writes it. The daemon document restores only where the rows
 * make the daemon the writer, so after the owner flip one host restores.
 */

export interface DowngradeResetRestoreOptions {
  /** Trusted composition only; defaults to the compiled ownership rows. */
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly log: PreferencesLog;
}

/** Maps a primary as stored to the text the read serves. */
export type DowngradeResetRestore = (
  document: PreferencesDocument,
  stored: string,
) => Promise<string>;

export function createDowngradeResetRestore(
  options: DowngradeResetRestoreOptions,
): DowngradeResetRestore {
  const restores = !isDaemonPreferencesWriter(options.ownership);
  // Per document, the last restore served, so a read of the reset primary made
  // while a save was landing still gets it. Every read looks the backups up
  // again: the older build's reset writes no generation record, so no cached
  // decision could tell that a reset happened after it.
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
