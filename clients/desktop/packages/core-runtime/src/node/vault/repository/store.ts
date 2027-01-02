import { lstat, mkdir, open } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type {
  PlatformSecureFileServices,
  PlatformServices,
} from '../../../platform/platform-services';
import type {
  VaultIoClass,
  VaultMutationFailure,
  VaultSecretRef,
} from '../../../vault/contracts';
import { readSealedBox } from './aes-gcm';
import { isLiveMigrationIntent } from './migration-intent';
import { VAULT_RECORD_FORMAT } from './record-format';
import {
  checkpointWal,
  closeVaultStoreDatabase,
  hasRecords,
  openVaultStoreDatabase,
  readDurability,
  vaultStoreUnavailable,
  type VaultCheckpointHook,
  type VaultStoreDurability,
  type VaultStoreUnavailable,
} from './store-database';
import {
  decodeEntry,
  decodeIntent,
  decodeTombstone,
  isRevision,
  snapshotEntry,
  snapshotIntent,
  utf8Bytes,
  type VaultEntryDraft,
  type VaultHeaderDraft,
  type VaultIntentDraft,
  type VaultStoredEntry,
  type VaultStoredHeader,
  type VaultStoredIntent,
  type VaultStoredTombstone,
} from './store-records';
import { isVaultId } from './vault-keys';

export const VAULT_STORE_FILE = 'vault.sqlite';

export type VaultStoreWriteStep =
  | 'store'
  | 'precondition'
  | 'write'
  | 'commit'
  | 'checkpoint';

export interface VaultStoreWriteFailure {
  readonly kind: 'not_written' | 'uncertain';
  readonly step: VaultStoreWriteStep;
  readonly io?: VaultIoClass;
}

export type VaultStoreWrite<T> =
  | { readonly kind: 'written'; readonly value: T }
  | VaultStoreWriteFailure;

function writeFailure(
  kind: VaultStoreWriteFailure['kind'],
  step: VaultStoreWriteStep,
  io?: VaultIoClass,
): VaultStoreWriteFailure {
  return Object.freeze(io ? { kind, step, io } : { kind, step });
}

export interface VaultStoreFaults {
  readonly beforeWrite?: () => void;
  readonly beforeSync?: () => void;
  readonly sync?: (commit: () => void) => void;
  readonly checkpoint?: VaultCheckpointHook;
}

export interface VaultStoreOpenOptions {
  readonly folder: string;
  readonly platform: Pick<PlatformServices, 'os' | 'secureFiles'>;
  readonly openBusyTimeoutMs?: number;
  readonly clock?: () => Date;
  readonly faults?: VaultStoreFaults;
}

export interface VaultMigrationUpdate {
  readonly expected: string | null;
  readonly next: string;
  readonly slot?: string;
  readonly copy?: true;
  readonly retire?: number;
  readonly custody?: true;
}

export function vaultMigrationSnapshotRecord(snapshot: string): string | null {
  return snapshot.startsWith('\0') ? null : snapshot;
}

const MIGRATION_KEY = 'copilot_migration_v1';
const MIGRATION_MARKER = 'copilot_migration_format';
const COPILOT_SLOT = 'copilot-account';
const SLOT_ID = /^[a-z0-9][a-z0-9-]{0,63}(?:\.[a-z0-9][a-z0-9-]{0,62})?$/;
function journalRows(slot = COPILOT_SLOT): readonly [string, string] {
  if (slot === COPILOT_SLOT) return [MIGRATION_KEY, MIGRATION_MARKER];
  if (!SLOT_ID.test(slot)) throw new TypeError('Invalid migration slot.');
  return [`slot_migration_v1:${slot}`, `slot_migration_format:${slot}`];
}
const AUTHORITY_KEY = 'copilot_authority_v1';
const AUTHORITY_MARKER = 'copilot_authority_format';

export interface VaultStore {
  readonly header: VaultStoredHeader | null;
  readonly state: 'open' | 'faulted' | 'closed';
  writeHeader(draft: VaultHeaderDraft): VaultStoreWrite<VaultStoredHeader>;
  recordIntent(
    draft: VaultIntentDraft,
    migration?: VaultMigrationUpdate,
  ): VaultStoreWrite<VaultStoredIntent>;
  setIntentRunning(sequence: number, running: boolean): void;
  isIntentRunning(sequence: number): boolean;
  readCopilotAuthority(): string | null;
  writeCopilotAuthority(update: VaultMigrationUpdate): VaultStoreWrite<void>;
  readMigrationJournal(slot?: string): string | null;
  readMigrationSnapshot(slot: string): string | null;
  writeMigrationJournal(update: VaultMigrationUpdate): VaultStoreWrite<void>;
  commitEntry(
    sequence: number,
    draft: VaultEntryDraft,
    admit?: (intent: VaultStoredIntent, revision: number) => boolean,
  ): VaultStoreWrite<VaultStoredEntry>;
  commitTombstone(
    sequence: number,
    revision: number,
  ): VaultStoreWrite<VaultStoredTombstone>;
  pruneTombstones(entryIds: readonly string[]): VaultStoreWrite<number>;
  reopen(): boolean;
  listEntries(): readonly VaultStoredEntry[];
  readEntry(entryId: string): VaultStoredEntry | null;
  listIntents(): readonly VaultStoredIntent[];
  findIntent(family: string, idempotencyKey: string): VaultStoredIntent | null;
  readTombstone(entryId: string): VaultStoredTombstone | null;
  listTombstones(): readonly VaultStoredTombstone[];
  durability(): VaultStoreDurability;
  close(): void;
}

export type VaultStoreOpenResult =
  | { readonly kind: 'opened'; readonly store: VaultStore }
  | VaultStoreUnavailable;

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

const ERRNO_IO_CLASSES: ReadonlyMap<string, VaultIoClass> = new Map([
  ['ENOSPC', 'no_space'],
  ['EDQUOT', 'no_space'],
  ['EFBIG', 'no_space'],
  ['EACCES', 'access_denied'],
  ['EPERM', 'not_permitted'],
  ['EROFS', 'read_only'],
  ['EIO', 'io'],
  ['EBUSY', 'busy'],
]);
const SQLITE_IO_CLASSES: ReadonlyMap<number, VaultIoClass> = new Map([
  [3, 'not_permitted'],
  [5, 'busy'],
  [6, 'busy'],
  [8, 'read_only'],
  [10, 'io'],
  [13, 'no_space'],
  [23, 'access_denied'],
]);

export function vaultIoClass(error: unknown): VaultIoClass {
  if (typeof error !== 'object' || error === null) return 'other';
  const code: unknown = Reflect.get(error, 'code');
  const errno =
    typeof code === 'string' ? ERRNO_IO_CLASSES.get(code) : undefined;
  if (errno) return errno;
  const errcode: unknown = Reflect.get(error, 'errcode');
  if (typeof errcode === 'number' && Number.isInteger(errcode))
    return SQLITE_IO_CLASSES.get(errcode & 0xff) ?? 'other';
  return 'other';
}

export function vaultStoreUnavailableOutcome(
  ref: VaultSecretRef,
  written: VaultStoreWriteFailure,
): Extract<VaultMutationFailure, { readonly kind: 'unavailable' }> {
  return written.io && written.step === 'write'
    ? { kind: 'unavailable', ref, step: written.step, io: written.io }
    : { kind: 'unavailable', ref };
}

async function createExclusive(create: () => Promise<unknown>): Promise<void> {
  try {
    await create();
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
  }
}

async function isPrivate(
  secureFiles: PlatformSecureFileServices,
  path: string,
  kind: 'file' | 'directory',
): Promise<boolean> {
  try {
    const result = await secureFiles.permissions({
      path,
      kind,
      mode: 'owner-only',
      action: 'restrict',
    });
    return result.state === 'private';
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

async function isOrphanedJournal(databasePath: string): Promise<boolean> {
  if (await exists(databasePath)) return false;
  return (
    (await exists(`${databasePath}-wal`)) ||
    (await exists(`${databasePath}-journal`))
  );
}

async function prepareFolder(
  folder: string,
  databasePath: string,
  secureFiles: PlatformSecureFileServices,
): Promise<VaultStoreUnavailable | null> {
  try {
    await createExclusive(() => mkdir(folder, { mode: 0o700 }));
  } catch (error) {
    return vaultStoreUnavailable('folder', vaultIoClass(error));
  }
  if (!(await isPrivate(secureFiles, folder, 'directory')))
    return vaultStoreUnavailable('permissions');
  let orphaned: boolean;
  try {
    orphaned = await isOrphanedJournal(databasePath);
  } catch (error) {
    return vaultStoreUnavailable('folder', vaultIoClass(error));
  }
  if (orphaned) return vaultStoreUnavailable('init_state');
  try {
    await createExclusive(async () => {
      const handle = await open(databasePath, 'wx', 0o600);
      await handle.close();
    });
  } catch (error) {
    return vaultStoreUnavailable('folder', vaultIoClass(error));
  }
  if (!(await isPrivate(secureFiles, databasePath, 'file')))
    return vaultStoreUnavailable('permissions');
  try {
    await secureFiles.syncDirectory(dirname(folder));
    await secureFiles.syncDirectory(folder);
  } catch (error) {
    return vaultStoreUnavailable('folder', vaultIoClass(error));
  }
  return null;
}

export async function openVaultStore(
  options: VaultStoreOpenOptions,
): Promise<VaultStoreOpenResult> {
  const { folder, platform, openBusyTimeoutMs = 2_000 } = options;
  if (typeof folder !== 'string' || !isAbsolute(folder))
    throw new TypeError('The vault folder must be an absolute path.');
  const databasePath = join(folder, VAULT_STORE_FILE);
  const refused = await prepareFolder(
    folder,
    databasePath,
    platform.secureFiles,
  );
  if (refused) return refused;
  const opened = openVaultStoreDatabase(databasePath, {
    os: platform.os,
    openBusyTimeoutMs,
    checkpoint: options.faults?.checkpoint,
  });
  if (!('db' in opened)) return opened;
  return {
    kind: 'opened',
    store: createVaultStore(opened.db, opened.header, databasePath, options),
  };
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right));
}

function sameHeader(
  left: VaultStoredHeader | null,
  right: VaultStoredHeader,
): boolean {
  return (
    left !== null &&
    left.vaultId === right.vaultId &&
    left.createdAt === right.createdAt &&
    sameBytes(left.wrappedDataKey.nonce, right.wrappedDataKey.nonce) &&
    sameBytes(
      left.wrappedDataKey.ciphertext,
      right.wrappedDataKey.ciphertext,
    ) &&
    sameBytes(left.wrappedDataKey.tag, right.wrappedDataKey.tag)
  );
}

const REFUSED = Symbol('vault store precondition');

function storedText(value: string): Uint8Array {
  const bytes = utf8Bytes(value);
  if (bytes === null) throw new TypeError('Invalid vault text.');
  return bytes;
}

function createVaultStore(
  initialDb: DatabaseSync,
  initialHeader: VaultStoredHeader | null,
  databasePath: string,
  options: VaultStoreOpenOptions,
): VaultStore {
  const faults = options.faults ?? {};
  const clock = options.clock ?? ((): Date => new Date());
  let db = initialDb;
  let header = initialHeader;
  let state: VaultStore['state'] = 'open';

  function now(): string {
    return clock().toISOString();
  }

  function rollback(
    step: VaultStoreWriteStep,
    io?: VaultIoClass,
  ): VaultStoreWriteFailure {
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } catch {
      state = 'faulted';
    }
    return writeFailure('not_written', step, io);
  }

  function write<T>(run: () => T | typeof REFUSED): VaultStoreWrite<T> {
    if (state !== 'open' || db.isTransaction)
      return writeFailure('not_written', 'store');
    let value: T | typeof REFUSED;
    try {
      db.exec('BEGIN IMMEDIATE');
      faults.beforeWrite?.();
      value = run();
      faults.beforeSync?.();
    } catch (error) {
      return rollback('write', vaultIoClass(error));
    }
    if (value === REFUSED) return rollback('precondition');
    try {
      const commit = (): void => db.exec('COMMIT');
      if (faults.sync) faults.sync(commit);
      else commit();
    } catch {
      state = 'faulted';
      rollback('commit');
      return writeFailure('uncertain', 'commit');
    }
    return { kind: 'written', value };
  }

  function checkpointHeader(): boolean {
    try {
      if (checkpointWal(db, faults.checkpoint)) return true;
    } catch {}
    state = 'faulted';
    return false;
  }

  function flushErasure(): void {
    try {
      checkpointWal(db, faults.checkpoint);
    } catch {}
  }

  function readable(): DatabaseSync {
    if (state !== 'open') throw new Error('The vault store is unavailable.');
    return db;
  }

  function pendingIntent(
    sequence: number,
    kind: VaultIntentDraft['kind'],
  ): VaultStoredIntent | null {
    const row = db
      .prepare(
        `SELECT * FROM vault_intents
          WHERE sequence = ? AND kind = ? AND state = 'pending'`,
      )
      .get(sequence, kind);
    return row ? decodeIntent(row) : null;
  }

  function isTombstoned(entryId: Uint8Array): boolean {
    return (
      db
        .prepare('SELECT 1 AS found FROM vault_tombstones WHERE entry_id = ?')
        .get(entryId) !== undefined
    );
  }

  function hasCommittedDelete(entryId: Uint8Array): boolean {
    return (
      db
        .prepare(
          `SELECT 1 AS found FROM vault_intents
            WHERE entry_id = ? AND kind = 'delete' AND state = 'committed'`,
        )
        .get(entryId) !== undefined
    );
  }

  function settleIntent(sequence: number, revision: number): void {
    db.prepare(
      `UPDATE vault_intents SET state = 'committed', outcome_revision = ?
        WHERE sequence = ?`,
    ).run(revision, sequence);
  }

  function readEntry(entryId: string): VaultStoredEntry | null {
    const store = readable();
    const id = utf8Bytes(entryId);
    if (id === null) return null;
    const row = store
      .prepare('SELECT * FROM vault_entries WHERE entry_id = ?')
      .get(id);
    return row ? decodeEntry(row) : null;
  }

  const runningIntents = new Map<number, number>();

  function readCopilotAuthority(): string | null {
    const rows = readable()
      .prepare('SELECT key, value FROM vault_meta WHERE key IN (?, ?)')
      .all(AUTHORITY_KEY, AUTHORITY_MARKER);
    if (rows.length === 0) return null;
    const payload = rows.find((row) => row.key === AUTHORITY_KEY)?.value;
    const marker = rows.find((row) => row.key === AUTHORITY_MARKER)?.value;
    if (rows.length !== 2 || marker !== '1' || typeof payload !== 'string')
      throw new Error('Copilot authority metadata is unavailable.');
    return payload;
  }

  function readMigrationJournal(slot?: string): string | null {
    const [key, markerKey] = journalRows(slot);
    const rows = readable()
      .prepare('SELECT key, value FROM vault_meta WHERE key IN (?, ?)')
      .all(key, markerKey);
    if (rows.length === 0) return null;
    const journal = rows.find((row) => row.key === key)?.value;
    const marker = rows.find((row) => row.key === markerKey)?.value;
    if (rows.length !== 2 || marker !== '1' || typeof journal !== 'string')
      throw new Error('Migration metadata is unavailable.');
    return journal;
  }

  function readMigrationSnapshot(slot: string): string | null {
    const [key, markerKey] = journalRows(slot);
    const rows = readable()
      .prepare('SELECT key, value FROM vault_meta WHERE key IN (?, ?)')
      .all(key, markerKey);
    if (rows.length === 0) return null;
    const journal = rows.find((row) => row.key === key)?.value;
    const marker = rows.find((row) => row.key === markerKey)?.value;
    if (
      rows.length === 2 &&
      marker === '1' &&
      typeof journal === 'string' &&
      !journal.startsWith('\0')
    )
      return journal;
    return `\0${JSON.stringify([journal ?? null, marker ?? null])}`;
  }

  function updateMigration(update: VaultMigrationUpdate): boolean {
    const [key, markerKey] = journalRows(update.slot);
    const custody = update.custody === true ? update.slot : undefined;
    if (header === null) return false;
    const current =
      custody !== undefined
        ? readMigrationSnapshot(custody)
        : readMigrationJournal(update.slot);
    if (current !== update.expected) return false;
    if (custody !== undefined && update.next === update.expected) return true;
    if (typeof update.next !== 'string' || update.next.length > 1_048_576)
      throw new TypeError('Invalid migration metadata.');
    if (update.retire !== undefined) {
      const intent = isRevision(update.retire)
        ? pendingIntent(update.retire, 'put')
        : null;
      if (
        update.copy !== true ||
        update.slot === undefined ||
        intent === null ||
        intent.family !== update.slot ||
        !intent.idempotencyKey.startsWith(`migration:${update.slot}:`) ||
        runningIntents.has(intent.sequence)
      )
        return false;
      db.prepare(
        `DELETE FROM vault_intents WHERE sequence = ? AND state = 'pending'`,
      ).run(intent.sequence);
    }
    db.prepare(
      'INSERT OR REPLACE INTO vault_meta (key, value) VALUES (?, ?)',
    ).run(key, update.next);
    db.prepare(
      custody !== undefined
        ? 'INSERT OR REPLACE INTO vault_meta (key, value) VALUES (?, ?)'
        : 'INSERT OR IGNORE INTO vault_meta (key, value) VALUES (?, ?)',
    ).run(markerKey, '1');
    if (key !== MIGRATION_KEY)
      db.prepare(
        `INSERT INTO sqlite_sequence (name, seq) SELECT 'vault_intents', 0
          WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'vault_intents')`,
      ).run();
    return true;
  }

  return {
    readCopilotAuthority,
    writeCopilotAuthority(update): VaultStoreWrite<void> {
      return write(() => {
        if (header === null || readCopilotAuthority() !== update.expected)
          return REFUSED;
        if (
          typeof update.next !== 'string' ||
          Buffer.byteLength(update.next) > 262144
        )
          throw new TypeError('Invalid Copilot authority metadata.');
        db.prepare(
          'INSERT OR REPLACE INTO vault_meta (key, value) VALUES (?, ?)',
        ).run(AUTHORITY_KEY, update.next);
        db.prepare(
          'INSERT OR IGNORE INTO vault_meta (key, value) VALUES (?, ?)',
        ).run(AUTHORITY_MARKER, '1');
      });
    },
    get header(): VaultStoredHeader | null {
      return header;
    },
    get state(): VaultStore['state'] {
      return state;
    },

    writeHeader(draft): VaultStoreWrite<VaultStoredHeader> {
      const { vaultId, wrappedDataKey } = draft;
      const box = readSealedBox(wrappedDataKey);
      if (!isVaultId(vaultId) || box === null)
        throw new TypeError('Invalid vault header.');
      const result = write((): VaultStoredHeader | typeof REFUSED => {
        if (header !== null || hasRecords(db)) return REFUSED;
        const stored: VaultStoredHeader = {
          vaultId,
          wrappedDataKey: {
            nonce: Uint8Array.from(box.nonce),
            ciphertext: Uint8Array.from(box.ciphertext),
            tag: Uint8Array.from(box.tag),
          },
          createdAt: now(),
        };
        db.prepare(
          `INSERT INTO vault_header (singleton, format_version, vault_id,
            wrap_nonce, wrap_ciphertext, wrap_tag, created_at)
            VALUES (1, ?, ?, ?, ?, ?, ?)`,
        ).run(
          VAULT_RECORD_FORMAT.version,
          vaultId,
          stored.wrappedDataKey.nonce,
          stored.wrappedDataKey.ciphertext,
          stored.wrappedDataKey.tag,
          stored.createdAt,
        );
        return stored;
      });
      if (result.kind !== 'written') return result;
      if (!checkpointHeader()) return writeFailure('uncertain', 'checkpoint');
      header = result.value;
      return result;
    },

    setIntentRunning(sequence, running): void {
      const count = (runningIntents.get(sequence) ?? 0) + (running ? 1 : -1);
      if (count > 0) runningIntents.set(sequence, count);
      else runningIntents.delete(sequence);
    },
    isIntentRunning: (sequence) => runningIntents.has(sequence),
    readMigrationJournal,
    readMigrationSnapshot,
    writeMigrationJournal(update): VaultStoreWrite<void> {
      return write(() => (updateMigration(update) ? undefined : REFUSED));
    },

    recordIntent(draft, migration): VaultStoreWrite<VaultStoredIntent> {
      const intent = snapshotIntent(draft);
      const idempotencyKey = storedText(intent.idempotencyKey);
      const entryId = storedText(intent.entryId);
      const importKey =
        (intent.family === COPILOT_SLOT &&
          intent.idempotencyKey.startsWith('copilot-migration:')) ||
        intent.idempotencyKey.startsWith(`migration:${intent.family}:`);
      return write((): VaultStoredIntent | typeof REFUSED => {
        if (header === null) return REFUSED;
        if (migration?.custody === true) {
          if (
            migration.slot === undefined ||
            migration.slot === COPILOT_SLOT ||
            migration.slot !== intent.family ||
            migration.copy !== undefined ||
            migration.retire !== undefined ||
            importKey ||
            (intent.kind === 'put' &&
              intent.expectedRevision === null &&
              db
                .prepare('SELECT 1 FROM vault_entries WHERE family = ?')
                .get(intent.family) !== undefined) ||
            !updateMigration(migration)
          )
            return REFUSED;
        } else if (migration !== undefined) {
          const existing = db
            .prepare('SELECT entry_id FROM vault_entries WHERE family = ?')
            .all(intent.family);
          const current = db
            .prepare(
              'SELECT revision FROM vault_entries WHERE family = ? AND entry_id = ?',
            )
            .get(intent.family, entryId);
          const latest = db
            .prepare(
              `SELECT * FROM vault_intents WHERE entry_id = ? AND kind = 'put'
                AND state = 'committed' ORDER BY sequence DESC LIMIT 1`,
            )
            .get(entryId);
          const writer = latest ? decodeIntent(latest) : null;
          const replacesCopy =
            migration.copy === true &&
            intent.expectedRevision !== null &&
            existing.length === 1 &&
            current !== undefined &&
            writer !== null &&
            writer.family === intent.family &&
            writer.idempotencyKey.startsWith(`migration:${intent.family}:`) &&
            writer.outcomeRevision === current.revision;
          if (
            intent.kind !== 'put' ||
            intent.family !== (migration.slot ?? COPILOT_SLOT) ||
            (intent.expectedRevision !== null && !replacesCopy) ||
            !updateMigration(migration)
          )
            return REFUSED;
          if (
            (!replacesCopy && existing.length > 0) ||
            db
              .prepare('SELECT * FROM vault_intents ORDER BY sequence')
              .all()
              .map(decodeIntent)
              .some(
                (item, _index, intents) =>
                  item.family === intent.family &&
                  isLiveMigrationIntent(item, intents, (sequence) =>
                    runningIntents.has(sequence),
                  ),
              )
          )
            return REFUSED;
        }
        if (migration === undefined && importKey) return REFUSED;
        const recordedAt = now();
        const { lastInsertRowid } = db
          .prepare(
            `INSERT INTO vault_intents (kind, family, idempotency_key,
              entry_id, expected_revision, receipt, state, recorded_at)
              VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
          )
          .run(
            intent.kind,
            intent.family,
            idempotencyKey,
            entryId,
            intent.expectedRevision,
            intent.receipt,
            recordedAt,
          );
        return {
          ...intent,
          sequence: Number(lastInsertRowid),
          state: 'pending',
          outcomeRevision: null,
          recordedAt,
        };
      });
    },

    commitEntry(sequence, draft, admit): VaultStoreWrite<VaultStoredEntry> {
      if (!isRevision(sequence))
        throw new TypeError('Invalid intent sequence.');
      if (header === null) return writeFailure('not_written', 'precondition');
      const entry = snapshotEntry(draft, header.vaultId);
      const entryId = storedText(entry.entryId);
      const label = storedText(entry.label);
      return write((): VaultStoredEntry | typeof REFUSED => {
        const intent = pendingIntent(sequence, 'put');
        if (
          intent === null ||
          intent.entryId !== entry.entryId ||
          intent.family !== entry.family ||
          isTombstoned(entryId) ||
          hasCommittedDelete(entryId) ||
          (admit !== undefined && !admit(intent, entry.revision))
        )
          return REFUSED;
        const at = now();
        const { changes } = db
          .prepare(
            `INSERT INTO vault_entries (entry_id, family, revision, expires_at,
              label, nonce, ciphertext, tag, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (entry_id) DO UPDATE SET revision = excluded.revision,
                expires_at = excluded.expires_at, label = excluded.label,
                nonce = excluded.nonce, ciphertext = excluded.ciphertext,
                tag = excluded.tag, updated_at = excluded.updated_at
              WHERE family = excluded.family`,
          )
          .run(
            entryId,
            entry.family,
            entry.revision,
            entry.expiresAt,
            label,
            entry.sealed.nonce,
            entry.sealed.ciphertext,
            entry.sealed.tag,
            at,
            at,
          );
        if (Number(changes) !== 1) return REFUSED;
        settleIntent(sequence, entry.revision);
        return readEntry(entry.entryId) ?? REFUSED;
      });
    },

    commitTombstone(sequence, revision): VaultStoreWrite<VaultStoredTombstone> {
      if (!isRevision(sequence) || !isRevision(revision))
        throw new TypeError('Invalid vault tombstone.');
      const result = write((): VaultStoredTombstone | typeof REFUSED => {
        const intent = pendingIntent(sequence, 'delete');
        if (header === null || intent === null) return REFUSED;
        const tombstone: VaultStoredTombstone = {
          entryId: intent.entryId,
          family: intent.family,
          revision,
          sequence,
          committedAt: now(),
        };
        const entryId = storedText(tombstone.entryId);
        if (hasCommittedDelete(entryId)) return REFUSED;
        db.prepare('DELETE FROM vault_entries WHERE entry_id = ?').run(entryId);
        db.prepare(
          `INSERT INTO vault_tombstones (entry_id, family, revision, sequence,
            committed_at) VALUES (?, ?, ?, ?, ?)`,
        ).run(
          entryId,
          tombstone.family,
          tombstone.revision,
          tombstone.sequence,
          tombstone.committedAt,
        );
        settleIntent(sequence, revision);
        return tombstone;
      });
      if (result.kind === 'written') flushErasure();
      return result;
    },

    pruneTombstones(entryIds): VaultStoreWrite<number> {
      const ids = entryIds.map(storedText);
      const result = write((): number | typeof REFUSED => {
        if (header === null) return REFUSED;
        let pruned = 0;
        for (const entryId of ids) {
          if (!hasCommittedDelete(entryId)) continue;
          const { changes } = db
            .prepare('DELETE FROM vault_tombstones WHERE entry_id = ?')
            .run(entryId);
          if (Number(changes) === 0) continue;
          pruned += 1;
          db.prepare('DELETE FROM vault_entries WHERE entry_id = ?').run(
            entryId,
          );
        }
        return pruned;
      });
      if (result.kind === 'written' && result.value > 0) flushErasure();
      return result;
    },

    reopen(): boolean {
      if (state !== 'faulted') return state === 'open';
      if (header === null) return false;
      state = 'closed';
      closeVaultStoreDatabase(db);
      const reopened = openVaultStoreDatabase(databasePath, {
        os: options.platform.os,
        openBusyTimeoutMs: 0,
        checkpoint: faults.checkpoint,
        existing: true,
      });
      if (!('db' in reopened)) return false;
      if (!sameHeader(reopened.header, header)) {
        closeVaultStoreDatabase(reopened.db);
        return false;
      }
      db = reopened.db;
      state = 'open';
      return true;
    },

    listEntries(): readonly VaultStoredEntry[] {
      return readable()
        .prepare('SELECT * FROM vault_entries ORDER BY entry_id')
        .all()
        .map(decodeEntry);
    },
    readEntry,
    listIntents(): readonly VaultStoredIntent[] {
      return readable()
        .prepare('SELECT * FROM vault_intents ORDER BY sequence')
        .all()
        .map(decodeIntent);
    },
    findIntent(family, idempotencyKey): VaultStoredIntent | null {
      const store = readable();
      const key = utf8Bytes(idempotencyKey);
      if (key === null) return null;
      const row = store
        .prepare(
          'SELECT * FROM vault_intents WHERE family = ? AND idempotency_key = ?',
        )
        .get(family, key);
      return row ? decodeIntent(row) : null;
    },
    readTombstone(entryId): VaultStoredTombstone | null {
      const store = readable();
      const id = utf8Bytes(entryId);
      if (id === null) return null;
      const row = store
        .prepare('SELECT * FROM vault_tombstones WHERE entry_id = ?')
        .get(id);
      return row ? decodeTombstone(row) : null;
    },
    listTombstones(): readonly VaultStoredTombstone[] {
      return readable()
        .prepare('SELECT * FROM vault_tombstones ORDER BY sequence')
        .all()
        .map(decodeTombstone);
    },
    durability(): VaultStoreDurability {
      return readDurability(readable());
    },
    close(): void {
      state = 'closed';
      closeVaultStoreDatabase(db);
    },
  };
}
