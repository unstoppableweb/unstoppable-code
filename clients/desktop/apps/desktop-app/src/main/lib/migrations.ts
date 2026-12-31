import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  ensurePrivateLockDirectory,
  withOwnerLockFile,
} from '@canopy/core-platform/owner-lock-file';
import {
  MIGRATION_LEDGER_VERSION,
  readMigrationLedgerFile,
  recordMigration,
  withMigrationRecordLock,
  type MigrationLedgerState,
} from '@canopy/core-runtime/node/preferences/migration-ledger';
import { pruneDamagedCopies } from '@canopy/execution-engine/node/lib/damaged-copies';
import {
  createDirectoryDurably,
  writeFileAtomically,
  type AdmittedWriterTarget,
} from './atomic-file';
import {
  logMainProcessError,
  logMainProcessWarn,
} from './main-process-logging';
import {
  createMigrationsDamagedPath,
  createMigrationsLastGoodPath,
  isMigrationsDamagedFileName,
} from './migrations-file-paths';
import { getMigrationsFilePath } from './paths';
import { reportStartupStepFailure } from './startup-step';

const MIGRATIONS_WRITER: AdmittedWriterTarget = {
  namespace: 'startup_migrations',
  writer: 'electron_main',
  module: 'main/lib/migrations',
};

const RECORD_LOCK_WAIT_MS = 30_000;

export type MigrationLedgerUnavailableReason = 'damaged' | 'newer_version';

export class MigrationLedgerUnavailableError extends Error {
  public readonly reason: MigrationLedgerUnavailableReason;

  public constructor(reason: MigrationLedgerUnavailableReason) {
    super(
      reason === 'newer_version'
        ? 'The migration ledger was written by a newer version'
        : 'The migration ledger is unreadable and has no usable last-good copy',
    );
    this.name = 'MigrationLedgerUnavailableError';
    this.reason = reason;
  }
}

function writeLedgerFile(
  filePath: string,
  content: string | Buffer,
): Promise<void> {
  return writeFileAtomically(filePath, content, {
    encoding: 'utf8',
    durable: true,
    admittedWriter: MIGRATIONS_WRITER,
  });
}

let ledgerQueue: Promise<void> = Promise.resolve();

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = ledgerQueue.then(task);
  ledgerQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const confirmedLastGood = new Map<string, Buffer>();
const unrecordedCompletions = new Set<string>();
const reportedUnavailable = new Set<string>();

function completionKey(filePath: string, migrationKey: string): string {
  return `${filePath}\n${migrationKey}`;
}

function unavailable(
  filePath: string,
  reason: MigrationLedgerUnavailableReason,
): MigrationLedgerUnavailableError {
  if (!reportedUnavailable.has(filePath)) {
    reportedUnavailable.add(filePath);
    logMainProcessWarn(
      '[migrations] Migration ledger unavailable; skipping gated migrations',
      { reason },
    );
    reportStartupStepFailure(
      reason === 'damaged'
        ? 'migration.ledger_unavailable.damaged'
        : 'migration.ledger_unavailable.newer_version',
      new MigrationLedgerUnavailableError(reason),
    );
  }
  return new MigrationLedgerUnavailableError(reason);
}

async function confirmLastGood(filePath: string, bytes: Buffer): Promise<void> {
  if (confirmedLastGood.get(filePath)?.equals(bytes)) return;
  const lastGoodPath = createMigrationsLastGoodPath(filePath);
  try {
    const lastGood = await readMigrationLedgerFile(lastGoodPath);
    if (lastGood.kind !== 'ready' || !lastGood.bytes.equals(bytes)) {
      await writeLedgerFile(lastGoodPath, bytes);
    }
    confirmedLastGood.set(filePath, bytes);
  } catch (error) {
    logMainProcessError(
      '[migrations] Failed to refresh the migration ledger last-good copy:',
      error,
    );
    reportStartupStepFailure('migration.ledger_last_good', error);
  }
}

async function keepDamagedCopy(filePath: string, bytes: Buffer): Promise<void> {
  const folder = dirname(filePath);
  for (const name of await readdir(folder)) {
    if (!isMigrationsDamagedFileName(name)) continue;
    const existing = await readFile(join(folder, name)).catch(() => null);
    if (existing?.equals(bytes)) return;
  }
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  await writeFileAtomically(
    createMigrationsDamagedPath(filePath, stamp),
    bytes,
    {
      durable: true,
      overwrite: false,
      admittedWriter: MIGRATIONS_WRITER,
    },
  );
  await pruneDamagedCopies({
    directory: folder,
    prefix: 'migrations.damaged-',
    suffix: '.json',
    uniqueTail: true,
  });
}

async function loadLedger(filePath: string): Promise<MigrationLedgerState> {
  const primary = await readMigrationLedgerFile(filePath);
  if (primary.kind === 'ready') {
    await confirmLastGood(filePath, primary.bytes);
    return primary.state;
  }
  if (primary.kind === 'newer') throw unavailable(filePath, 'newer_version');

  const lastGood = await readMigrationLedgerFile(
    createMigrationsLastGoodPath(filePath),
  );
  if (primary.kind === 'missing' && lastGood.kind === 'missing') {
    return { version: MIGRATION_LEDGER_VERSION };
  }
  if (primary.kind === 'damaged')
    await keepDamagedCopy(filePath, primary.bytes);
  if (lastGood.kind !== 'ready') throw unavailable(filePath, 'damaged');

  await writeLedgerFile(filePath, lastGood.bytes);
  confirmedLastGood.set(filePath, lastGood.bytes);
  logMainProcessWarn(
    '[migrations] Restored the migration ledger from its last-good copy',
    { primary: primary.kind },
  );
  return lastGood.state;
}

export interface HeldMigrationRecord {
  readonly hasRun: (migrationKey: string) => Promise<boolean>;
  readonly markRun: (migrationKey: string) => Promise<void>;
}

async function hasRunIn(
  filePath: string,
  migrationKey: string,
): Promise<boolean> {
  if (unrecordedCompletions.has(completionKey(filePath, migrationKey)))
    return true;
  const state = await loadLedger(filePath);
  return state[migrationKey] === true;
}

async function markRunIn(
  filePath: string,
  migrationKey: string,
): Promise<void> {
  const state = await loadLedger(filePath);
  if (state[migrationKey] === true) return;
  confirmedLastGood.set(
    filePath,
    await recordMigration(filePath, state, migrationKey, writeLedgerFile),
  );
}

async function withRecordLock<T>(
  filePath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const folder = dirname(filePath);
  await createDirectoryDurably(folder, { dataRoot: folder });
  return withMigrationRecordLock(
    folder,
    { ensurePrivateLockDirectory, withOwnerLockFile },
    RECORD_LOCK_WAIT_MS,
    operation,
  );
}

async function rememberUnrecorded(
  filePath: string,
  migrationKey: string,
  mark: () => Promise<void>,
): Promise<void> {
  try {
    await mark();
  } catch (error) {
    unrecordedCompletions.add(completionKey(filePath, migrationKey));
    throw error;
  }
}

function assertMigrationKey(migrationKey: string): void {
  if (migrationKey === 'version')
    throw new TypeError('"version" is not a migration key');
}

export async function hasMigrationRun(migrationKey: string): Promise<boolean> {
  if (migrationKey === 'version') {
    return false;
  }
  const filePath = getMigrationsFilePath();
  return serialized(() => hasRunIn(filePath, migrationKey));
}

export async function completedMigrationKeys(
  prefix: string,
): Promise<string[]> {
  const filePath = getMigrationsFilePath();
  return serialized(async (): Promise<string[]> => {
    const state = await loadLedger(filePath);
    const unrecorded = [...unrecordedCompletions]
      .filter((key) => key.startsWith(completionKey(filePath, prefix)))
      .map((key) => key.slice(completionKey(filePath, '').length));
    const recorded = Object.keys(state).filter(
      (key) => key.startsWith(prefix) && state[key] === true,
    );
    return [...new Set([...recorded, ...unrecorded])];
  });
}

export async function markMigrationRun(migrationKey: string): Promise<void> {
  assertMigrationKey(migrationKey);
  const filePath = getMigrationsFilePath();
  await serialized(() =>
    rememberUnrecorded(filePath, migrationKey, () =>
      withRecordLock(filePath, () => markRunIn(filePath, migrationKey)),
    ),
  );
}

export async function withMigrationRecordHeld<T>(
  operation: (record: HeldMigrationRecord) => Promise<T>,
): Promise<T> {
  const filePath = getMigrationsFilePath();
  return serialized(() =>
    withRecordLock(filePath, () =>
      operation({
        hasRun: (migrationKey) => hasRunIn(filePath, migrationKey),
        markRun: async (migrationKey) => {
          assertMigrationKey(migrationKey);
          await rememberUnrecorded(filePath, migrationKey, () =>
            markRunIn(filePath, migrationKey),
          );
        },
      }),
    ),
  );
}
