import type { ArchivedContainerManifest } from '@canopy/desktop-shared/types';
import {
  LEDGER_INTENT_REFUSING_WAIT_MS,
  ledgerDatabaseMayExist,
  notifyLedgerContainerPurged,
  notifyLedgerContainerRestored,
  recordLedgerRestoreIntent,
} from '../ledger/lifecycle';
import {
  ledgerIncarnationRetiredByPurge,
  ledgerRestoreMappingOf,
} from '@canopy/core-runtime/node/ledger/lifecycle-containers';
import { readArchivedContainerManifestIncludingExpired } from './archived-containers';
import { isErrnoException } from './type-guards';

export const LEDGER_ARCHIVE_NOT_SAVED_MESSAGE =
  "Couldn't delete this item. Try again.";

export function notifyLedgerOfArchivedContainerDeletion(
  manifest: ArchivedContainerManifest,
): void {
  try {
    const retired = ledgerIncarnationRetiredByPurge(manifest);
    if (retired !== null) notifyLedgerContainerPurged(retired);
    const mapping = ledgerRestoreMappingOf(manifest);
    if (mapping !== null) {
      notifyLedgerContainerRestored(mapping.archived, mapping.restored);
    }
  } catch {}
}

export async function recordLedgerMappingBeforeDeletion(
  manifest: ArchivedContainerManifest,
): Promise<boolean> {
  try {
    const mapping = ledgerRestoreMappingOf(manifest);
    if (mapping === null) return true;
    const recording = await recordLedgerRestoreIntent(
      mapping.archived,
      mapping.restored,
      { waitMs: LEDGER_INTENT_REFUSING_WAIT_MS },
    );
    return recording !== 'not_durable';
  } catch {
    return false;
  }
}

export async function readArchivedIdentity(
  projectId: string,
  containerId: string,
): Promise<ArchivedContainerManifest | null> {
  try {
    return await readArchivedContainerManifestIncludingExpired(
      projectId,
      containerId,
    );
  } catch (error) {
    if (
      isErrnoException(error) &&
      error.code !== 'ENOENT' &&
      error.code !== 'ENOTDIR' &&
      (await ledgerDatabaseMayExist())
    ) {
      throw new Error(LEDGER_ARCHIVE_NOT_SAVED_MESSAGE);
    }
    return null;
  }
}
