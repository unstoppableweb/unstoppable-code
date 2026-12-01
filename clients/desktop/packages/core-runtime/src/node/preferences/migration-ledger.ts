import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isRecord } from '../w5/commit-log/is-record';
import {
  isMissingDocumentError,
  logPreferencesWarning,
  type PreferencesLog,
} from './document';
import type { PreferenceMigrationLedger } from './domain/preference-format-migrations';
import { PREFERENCES_FLIP_ENVELOPE_VERSION } from './silent-restore';

/*
 * The app's migration record, `<data>/migrations.json` (row
 * `startup_migrations`), as Electron main and the daemon both parse it
 * (CAN-8140, CAN-5722 slice F1b). Electron main is the row's only writer; the
 * daemon reads it, never writes or repairs it.
 */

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

/** Any read failure but a missing file rejects. */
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

type TrustedRecord =
  | { readonly kind: 'trusted'; readonly state: MigrationLedgerState }
  | {
      readonly kind: 'untrusted';
      readonly reason: 'damaged' | 'newer_version';
    };

/**
 * Electron main's trust decision (`loadLedger` in `main/lib/migrations`)
 * without its repairs: a damaged or missing primary falls back to last-good
 * as it stands, and is never restored or copied aside here.
 */
async function readTrustedRecord(dataRoot: string): Promise<TrustedRecord> {
  const primary = await readMigrationLedgerFile(
    join(dataRoot, MIGRATIONS_FILE_NAME),
  );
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

type StoredEnvelope = 'absent' | 'unparsed' | 'version-2' | 'other';

/** Any read failure but a missing file rejects. */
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

/**
 * Whether the stored preferences are a version 2 envelope: the primary, or
 * its last-good when the primary is missing or unparseable, as recovery
 * would serve it. Nothing is restored here.
 */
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

/**
 * The daemon's preference migration ledger. A migration has run when the
 * app's record says so, or when the stored preferences were already version 2
 * when this opened: only a flipped daemon writes version 2, and it runs these
 * migrations right after converting. Open it before the owner-flip
 * activation converts the primary.
 *
 * A crash between that conversion and the migrations, on a profile last
 * saved before them, loses their inference (CAN-5722 accepted it; revisit if
 * the conversion save starts carrying the migrations' patch).
 */
export async function openDaemonPreferenceMigrationLedger(
  options: DaemonPreferenceMigrationLedgerOptions,
): Promise<PreferenceMigrationLedger> {
  const { dataRoot, log } = options;
  // A failed read rejects every `hasRun`; the daemon's load then skips the
  // migrations, as on an untrusted record (CAN-8139).
  const stored = await sampleStored(dataRoot);
  let warned = false;
  return {
    hasRun: async (key) => {
      if (!stored.ok) throw stored.error;
      if (stored.version2) return true;
      const record = await readTrustedRecord(dataRoot);
      if (record.kind === 'trusted')
        return key !== 'version' && record.state[key] === true;
      // As Electron main: an untrusted record skips its migrations.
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
    // Writes nothing, so `startup_migrations` keeps its one writer: the
    // version 2 save of the activation or of the migration is the mark.
    markRun: () => Promise.resolve(),
  };
}
