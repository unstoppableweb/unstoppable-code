import { basename, dirname } from 'node:path';
import { operationLedgerPath } from '@canopy/core-runtime/node/operations/ledger-path';
import { getDataDir } from './paths';

export interface ProtectedPathEntry {
  folder: string;
  glob: string[];
}

/**
 * The live operation ledger as protected-path entries: its folder, the
 * database with each SQLite side file, and a restore's staging copy beside
 * it. A governed agent's write to any of them asks under Auto.
 */
export function operationLedgerProtectedEntries(): ProtectedPathEntry[] {
  const ledger = operationLedgerPath(getDataDir());
  const folder = dirname(ledger);
  const name = basename(ledger);
  return [
    { folder: dirname(folder), glob: [basename(folder)] },
    ...['', '-wal', '-shm', '-journal'].map((suffix) => ({
      folder,
      glob: [`${name}${suffix}`],
    })),
    { folder, glob: ['.restore-*.sqlite'] },
  ];
}
