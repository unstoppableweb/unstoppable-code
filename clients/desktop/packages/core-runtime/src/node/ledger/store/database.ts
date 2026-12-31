import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { LedgerStoreError, toLedgerStoreError } from './errors';

export const LEDGER_DEFAULT_OPEN_BUSY_TIMEOUT_MS = 2_000;

const MAX_OPEN_BUSY_TIMEOUT_MS = 60_000;

function pragmaValue(db: DatabaseSync, pragma: string, column: string): string {
  const row = db.prepare(`PRAGMA ${pragma}`).get();
  const value = row?.[column];
  return typeof value === 'string' ? value.toLowerCase() : '';
}

export function rollbackQuietly(db: DatabaseSync): void {
  try {
    if (db.isTransaction) db.exec('ROLLBACK');
  } catch {}
}

export function closeQuietly(db: DatabaseSync): void {
  try {
    if (db.isOpen) db.close();
  } catch {}
}

function configureExclusiveWriter(
  db: DatabaseSync,
  openBusyTimeoutMs: number,
): void {
  db.exec(`PRAGMA busy_timeout = ${openBusyTimeoutMs}`);
  if (
    pragmaValue(db, 'locking_mode = EXCLUSIVE', 'locking_mode') !== 'exclusive'
  ) {
    throw new LedgerStoreError('STORAGE_UNAVAILABLE', {
      diagnosticCode: 'locking_mode',
    });
  }
  if (pragmaValue(db, 'journal_mode = WAL', 'journal_mode') !== 'wal') {
    throw new LedgerStoreError('STORAGE_UNAVAILABLE', {
      diagnosticCode: 'journal_mode',
    });
  }
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('BEGIN IMMEDIATE');
  db.exec('COMMIT');
  db.exec('PRAGMA busy_timeout = 0');
}

export function openExclusiveLedgerDatabase(
  databasePath: string,
  openBusyTimeoutMs: number,
): DatabaseSync {
  if (
    !Number.isSafeInteger(openBusyTimeoutMs) ||
    openBusyTimeoutMs < 0 ||
    openBusyTimeoutMs > MAX_OPEN_BUSY_TIMEOUT_MS
  ) {
    throw new LedgerStoreError('INVALID_INPUT', {
      field: 'openBusyTimeoutMs',
      limit: MAX_OPEN_BUSY_TIMEOUT_MS,
    });
  }
  let db: DatabaseSync;
  try {
    mkdirSync(dirname(databasePath), { recursive: true });
    db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
  } catch (error) {
    throw toLedgerStoreError(error, 'STORAGE_UNAVAILABLE');
  }
  try {
    configureExclusiveWriter(db, openBusyTimeoutMs);
    return db;
  } catch (error) {
    rollbackQuietly(db);
    closeQuietly(db);
    throw toLedgerStoreError(error, 'STORAGE_UNAVAILABLE');
  }
}
