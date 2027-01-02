import { lstat, readFile } from 'node:fs/promises';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  ensurePrivateLockDirectory,
  withOwnerLockFile,
} from '@canopy/core-platform/owner-lock-file';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { createDurableReplayFileWriter } from '@canopy/core-runtime/node/pipeline/replay-store';
import {
  migrationRecordPath,
  readMigrationLedgerFile,
  recordMigration,
  withMigrationRecordLock,
  type MigrationLedgerState,
} from '@canopy/core-runtime/node/preferences/migration-ledger';
import {
  APP_HOME_MOVES,
  appHomePaths,
  clearAppHomeMove,
  moveAppHome,
  pathExists,
  type AppHomeMove,
} from '@canopy/core-runtime/node/workspace/app-home-move';
import {
  assertDaemonStorageWriteAllowed,
  STORAGE_OWNERSHIP,
} from '@canopy/core-runtime/storage';
import { AppSetupRequiredError } from './service-root-errors';

export const HOME_MOVE_STARTED_BY_SERVICE =
  '{"version":1,"startedBy":"service"}\n';
const RECORD_LOCK_WAIT_MS = 5_000;

async function readUsableRecord(
  dataRoot: string,
): Promise<MigrationLedgerState> {
  const record = await readMigrationLedgerFile(migrationRecordPath(dataRoot));
  if (record.kind !== 'ready')
    throw new AppSetupRequiredError('app_home_folders');
  return record.state;
}

async function startedByService(statePath: string): Promise<boolean> {
  return (
    (await lstat(statePath)).isFile() &&
    (await readFile(statePath, 'utf8')) === HOME_MOVE_STARTED_BY_SERVICE
  );
}

export async function pendingAppHomeMoves(
  dataRoot: string,
): Promise<readonly AppHomeMove[]> {
  const record = await readUsableRecord(dataRoot);
  const moves: AppHomeMove[] = [];
  for (const move of APP_HOME_MOVES) {
    if (record[move.movedBy] === true) continue;
    const { metadataRoot, home, stagedHome, state } = appHomePaths(
      dataRoot,
      move,
    );
    const started = await pathExists(state);
    const present = await pathExists(metadataRoot);
    if (!started && (!present || record[move.after] !== true)) continue;
    const usable =
      present &&
      record[move.after] === true &&
      (await lstat(metadataRoot)).isDirectory() &&
      (started
        ? await startedByService(state)
        : !((await pathExists(stagedHome)) && (await pathExists(home))));
    if (!usable) throw new AppSetupRequiredError('app_home_folders');
    moves.push(move);
  }
  return moves;
}

export async function finishAppHomeMoves(options: {
  readonly canonicalDataRoot: string;
  readonly os: PlatformOperatingSystem;
}): Promise<void> {
  const { canonicalDataRoot: dataRoot, os } = options;
  const syncDirectory = async (path: string): Promise<void> => {
    await flushDirectory(path, { os });
  };
  const write = createDurableReplayFileWriter(syncDirectory);
  assertDaemonStorageWriteAllowed(
    'app_managed_home_migration_state',
    STORAGE_OWNERSHIP,
    os,
  );
  assertDaemonStorageWriteAllowed('startup_migrations', STORAGE_OWNERSHIP, os);
  await withMigrationRecordLock(
    dataRoot,
    { ensurePrivateLockDirectory, withOwnerLockFile },
    RECORD_LOCK_WAIT_MS,
    async () => {
      for (const move of await pendingAppHomeMoves(dataRoot)) {
        await moveAppHome(dataRoot, move, {
          markStaged: (path) => write(path, HOME_MOVE_STARTED_BY_SERVICE),
          syncDirectory,
          acrossDevices: 'refuse',
        });
        const record = await readUsableRecord(dataRoot).catch(() => {
          throw new Error('The record of finished moves changed.');
        });
        await recordMigration(
          migrationRecordPath(dataRoot),
          record,
          move.movedBy,
          write,
        );
        await clearAppHomeMove(dataRoot, move);
      }
    },
  );
}
