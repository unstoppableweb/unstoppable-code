import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isRecord } from '../w5/commit-log/is-record';
import {
  PREFERENCES_FLIP_ENVELOPE_VERSION,
  isMissingDocumentError,
  logPreferencesWarning,
  type PreferencesLog,
} from './document';
import type { PreferenceMigrationLedger } from './domain/preference-format-migrations';

export const MIGRATION_LEDGER_VERSION = 1;

const MIGRATIONS_LAST_GOOD_FILE_NAME = 'migrations.last-good.json';

const MIGRATIONS_FILE_NAME = 'migrations.json';

export type MigrationLedgerState = {
  version: typeof MIGRATION_LEDGER_VERSION;
} & Record<string, unknown>;

export type MigrationLedgerFile =
  | { kind: 'missing' }
  | { kind: 'ready'; state: MigrationLedgerState; bytes: Buffer }
  | { kind: 'damaged'; bytes: Buffer }
  | { kind: 'newer' };

export function parseMigrationLedger(bytes: Buffer): MigrationLedgerFile {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { kind: 'damaged', bytes };
  }
  if (!isRecord(value)) return { kind: 'damaged', bytes };
  if ('version' in value && value.version !== MIGRATION_LEDGER_VERSION) {
    const newer =
      typeof value.version === 'number' &&
      Number.isInteger(value.version) &&
      value.version > MIGRATION_LEDGER_VERSION;
    return newer ? { kind: 'newer' } : { kind: 'damaged', bytes };
  }
  return {
    kind: 'ready',
    state: { version: MIGRATION_LEDGER_VERSION, ...value },
    bytes,
  };
}

export async function readMigrationLedgerFile(
  filePath: string,
): Promise<MigrationLedgerFile> {
  try {
    return parseMigrationLedger(await readFile(filePath));
  } catch (error) {
    if (isMissingDocumentError(error)) return { kind: 'missing' };
    throw error;
  }
}

export type TrustedRecord =
  | { readonly kind: 'trusted'; readonly state: MigrationLedgerState }
  | {
      readonly kind: 'untrusted';
      readonly reason: 'damaged' | 'newer_version';
    };

export async function readTrustedRecord(
  dataRoot: string,
): Promise<TrustedRecord> {
  const primary = await readMigrationLedgerFile(migrationRecordPath(dataRoot));
  if (primary.kind === 'ready')
    return { kind: 'trusted', state: primary.state };
  if (primary.kind === 'newer')
    return { kind: 'untrusted', reason: 'newer_version' };
  const lastGood = await readMigrationLedgerFile(
    join(dataRoot, MIGRATIONS_LAST_GOOD_FILE_NAME),
  );
  if (lastGood.kind === 'ready')
    return { kind: 'trusted', state: lastGood.state };
  if (primary.kind === 'missing' && lastGood.kind === 'missing')
    return { kind: 'trusted', state: { version: MIGRATION_LEDGER_VERSION } };
  return { kind: 'untrusted', reason: 'damaged' };
}

export function migrationRecordPath(dataRoot: string): string {
  return join(dataRoot, MIGRATIONS_FILE_NAME);
}

export interface MigrationRecordLock {
  ensurePrivateLockDirectory(directory: string): Promise<void>;
  withOwnerLockFile<T>(
    lockPath: string,
    operation: () => Promise<T>,
    options: { maxWaitMs: number; timeoutMessage: string },
  ): Promise<T>;
}

export async function withMigrationRecordLock<T>(
  dataRoot: string,
  lock: MigrationRecordLock,
  maxWaitMs: number,
  operation: () => Promise<T>,
): Promise<T> {
  const directory = join(dataRoot, 'locks', 'startup-migrations');
  await lock.ensurePrivateLockDirectory(directory);
  return lock.withOwnerLockFile(join(directory, 'active.lock'), operation, {
    maxWaitMs,
    timeoutMessage:
      'Another process is still finishing the setup of this data folder.',
  });
}

export async function recordMigration(
  filePath: string,
  state: MigrationLedgerState,
  migrationKey: string,
  write: (path: string, content: string) => Promise<void>,
): Promise<Buffer> {
  const content = `${JSON.stringify({ ...state, [migrationKey]: true }, null, 2)}\n`;
  await write(join(dirname(filePath), MIGRATIONS_LAST_GOOD_FILE_NAME), content);
  await write(filePath, content);
  return Buffer.from(content, 'utf8');
}

type StoredEnvelope = 'absent' | 'unparsed' | 'version-2' | 'other';

async function storedEnvelope(filePath: string): Promise<StoredEnvelope> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissingDocumentError(error)) return 'absent';
    throw error;
  }
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    return 'unparsed';
  }
  if (!isRecord(envelope)) return 'unparsed';
  return envelope.version === PREFERENCES_FLIP_ENVELOPE_VERSION
    ? 'version-2'
    : 'other';
}

async function isVersion2Stored(dataRoot: string): Promise<boolean> {
  const primary = await storedEnvelope(join(dataRoot, 'preferences.json'));
  if (primary === 'version-2') return true;
  if (primary === 'other') return false;
  return (
    (await storedEnvelope(join(dataRoot, 'preferences.last-good.json'))) ===
    'version-2'
  );
}

type StoredSample =
  | { readonly ok: true; readonly version2: boolean }
  | { readonly ok: false; readonly error: unknown };

async function sampleStored(dataRoot: string): Promise<StoredSample> {
  try {
    return { ok: true, version2: await isVersion2Stored(dataRoot) };
  } catch (error) {
    return { ok: false, error };
  }
}

export interface DaemonPreferenceMigrationLedgerOptions {
  readonly dataRoot: string;
  readonly log: PreferencesLog;
}

export async function openDaemonPreferenceMigrationLedger(
  options: DaemonPreferenceMigrationLedgerOptions,
): Promise<PreferenceMigrationLedger> {
  const { dataRoot, log } = options;
  const stored = await sampleStored(dataRoot);
  let warned = false;
  return {
    hasRun: async (key) => {
      if (!stored.ok) throw stored.error;
      if (stored.version2) return true;
      const record = await readTrustedRecord(dataRoot);
      if (record.kind === 'trusted')
        return key !== 'version' && record.state[key] === true;
      if (!warned) {
        warned = true;
        logPreferencesWarning(
          log,
          'Migration record unavailable; skipping preference format migrations.',
          { reason: record.reason },
        );
      }
      return true;
    },
    markRun: () => Promise.resolve(),
  };
}
