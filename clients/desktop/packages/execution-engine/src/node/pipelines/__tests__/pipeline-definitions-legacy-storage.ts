// CAN-8170: keeps the pipeline definitions suites testing a legacy in-process
// writer meaningful across the CAN-7524 flip, which names the daemon the only
// writer of pipeline_definitions. On today's rows it changes nothing. It
// imports the storage module's types only, so a `jest.mock` factory can load
// it without loading the module it replaces.
import type * as CoreStorage from '@canopy/core-runtime/storage';

/** The rows before the flip: in-process writers may write definitions. */
export function legacyPipelineDefinitionRows(
  rows: readonly CoreStorage.StorageOwnershipRow[],
): CoreStorage.StorageOwnershipRow[] {
  return rows.map((row) =>
    row.id === 'pipeline_definitions'
      ? {
          ...row,
          transitionOwner: 'legacy',
          currentWriters: ['desktop_cli', 'electron_main'],
        }
      : row,
  );
}

/**
 * The definitions row exactly as develop had it before the flip: Electron
 * main and the CLI write the definitions in process, through the engine
 * store. For a suite that tests main's in-process host itself, not only a
 * seed on disk. The write receipts' row stays as the tree has it, since
 * main's receipts store answers only to the owner record on disk.
 */
export function preFlipPipelineDefinitionRows(
  rows: readonly CoreStorage.StorageOwnershipRow[],
): CoreStorage.StorageOwnershipRow[] {
  return rows.map(
    (row): CoreStorage.StorageOwnershipRow =>
      row.id === 'pipeline_definitions'
        ? {
            id: row.id,
            transitionOwner: 'legacy',
            currentWriters: ['desktop_cli', 'electron_main'],
            schemaVersion: row.schemaVersion,
            backupPolicy: row.backupPolicy,
            admittedWriters: row.legacyWriters ?? row.admittedWriters ?? [],
          }
        : row,
  );
}

/**
 * A `jest.mock('@canopy/core-runtime/storage', ...)` factory for a suite that
 * tests a legacy in-process definitions writer, as the W5 suites do with
 * `createLegacyW5StorageMock`. It pins the historical baseline only;
 * production can't select these rows once the definitions row names the
 * daemon.
 */
export function createLegacyPipelineDefinitionStorageMock(): object {
  const actual = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  );
  return {
    ...actual,
    STORAGE_OWNERSHIP: legacyPipelineDefinitionRows(actual.STORAGE_OWNERSHIP),
  };
}
