import type { DatabaseSync } from 'node:sqlite';
import { isMainThread } from 'node:worker_threads';
import { requireLiveTransaction } from './callback-scope';
import {
  isStoreConnectionUnavailable,
  markStoreConnectionUnavailable,
} from './connection-state';
import { SqliteStoreError, toSqliteStoreError } from './errors';

const MIN_SAFE_ROW_ID = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_ROW_ID = BigInt(Number.MAX_SAFE_INTEGER);

export function requireIdleStoreWorker(db: DatabaseSync): void {
  if (isStoreConnectionUnavailable(db)) {
    throw new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
      step: 'transaction_context',
    });
  }
  if (isMainThread || !db.isOpen || db.isTransaction) {
    throw new SqliteStoreError('INTERNAL', undefined, {
      step: 'transaction_context',
    });
  }
}

function readMaxPageCount(db: DatabaseSync): number {
  const statement = db.prepare('PRAGMA main.max_page_count');
  statement.setReadBigInts(false);
  const count = statement.get()?.['max_page_count'];
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) {
    throw new SqliteStoreError('STORE_UNAVAILABLE');
  }
  return count;
}

function tryRollback(db: DatabaseSync, priorMaxPageCount?: number): boolean {
  try {
    if (!db.isOpen) return false;
    if (db.isTransaction) db.exec('ROLLBACK');
    if (db.isTransaction) return false;
    if (priorMaxPageCount === undefined) return true;
    db.exec(`PRAGMA main.max_page_count = ${priorMaxPageCount}`);
    return readMaxPageCount(db) === priorMaxPageCount;
  } catch {
    return false;
  }
}

export function checkStoreRowId(
  db: DatabaseSync,
  phase: 'savepoint' | 'settled',
): void {
  if (isStoreConnectionUnavailable(db)) return;
  try {
    if (db.isOpen && db.isTransaction === (phase === 'savepoint')) {
      const statement = db.prepare('SELECT last_insert_rowid() AS row_id');
      statement.setReadBigInts(true);
      const rowId = statement.get()?.['row_id'];
      if (
        typeof rowId === 'bigint' &&
        rowId >= MIN_SAFE_ROW_ID &&
        rowId <= MAX_SAFE_ROW_ID
      ) {
        return;
      }
    }
  } catch {
    markStoreConnectionUnavailable(db);
    return;
  }
  markStoreConnectionUnavailable(db);
}

export function runStoreTransaction<Result>(
  db: DatabaseSync,
  body: (captureFullWritePageLimit: () => void) => {
    readonly value: Result;
    readonly commit: boolean;
  },
): Result {
  let priorMaxPageCount: number | undefined;

  function captureFullWritePageLimit(): void {
    priorMaxPageCount = readMaxPageCount(db);
  }

  function rollback(required: boolean): void {
    if (tryRollback(db, priorMaxPageCount)) {
      if (required) checkStoreRowId(db, 'settled');
      return;
    }
    markStoreConnectionUnavailable(db);
    if (required) {
      throw new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
        step: 'rollback',
      });
    }
  }

  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    throw toSqliteStoreError(error, 'STORE_UNAVAILABLE');
  }
  let decision: ReturnType<typeof body>;
  try {
    decision = body(captureFullWritePageLimit);
    requireLiveTransaction(db);
  } catch (error) {
    rollback(true);
    throw toSqliteStoreError(error, 'INTERNAL');
  }
  if (decision.commit) {
    try {
      db.exec('COMMIT');
    } catch {
      markStoreConnectionUnavailable(db);
      rollback(false);
      throw new SqliteStoreError('STORE_OUTCOME_UNKNOWN', undefined, {
        step: 'commit',
      });
    }
    checkStoreRowId(db, 'settled');
  } else {
    rollback(true);
  }
  return decision.value;
}
