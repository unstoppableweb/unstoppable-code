import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { types } from 'node:util';
import type {
  SqliteStoreParams,
  SqliteStoreRow,
  SqliteStoreRunResult,
  SqliteStoreStatements,
} from './definition';
import { SqliteStoreError } from './errors';

function toRunResult(result: {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}): SqliteStoreRunResult {
  return {
    changes: Number(result.changes),
    lastInsertRowid: Number(result.lastInsertRowid),
  };
}

export type SqliteStoreArgumentList = ArrayLike<
  SQLInputValue | Readonly<Record<string, SQLInputValue>>
>;

interface SqliteStoreStatementCache extends SqliteStoreStatements {
  runArgs(sql: string, args: SqliteStoreArgumentList): SqliteStoreRunResult;
  getArgs(
    sql: string,
    args: SqliteStoreArgumentList,
  ): SqliteStoreRow | undefined;
  allArgs(sql: string, args: SqliteStoreArgumentList): SqliteStoreRow[];
}

const applyIntrinsic = Reflect.apply;
const getIntrinsic = Reflect.get;

function callNative(
  statement: StatementSync,
  method: 'run' | 'get' | 'all',
  args: SqliteStoreArgumentList,
): unknown {
  const native: unknown = getIntrinsic(statement, method);
  if (typeof native !== 'function') throw new SqliteStoreError('INTERNAL');
  return applyIntrinsic(native, statement, args);
}

function isRow(value: unknown): value is SqliteStoreRow {
  if (typeof value !== 'object' || value === null) return false;
  const cells: unknown[] = Object.values(value);
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    if (
      !(
        cell === null ||
        typeof cell === 'number' ||
        typeof cell === 'bigint' ||
        typeof cell === 'string' ||
        types.isUint8Array(cell)
      )
    ) {
      return false;
    }
  }
  return true;
}

function runResult(value: unknown): SqliteStoreRunResult {
  const changes: unknown = Reflect.get(Object(value), 'changes');
  const rowid: unknown = Reflect.get(Object(value), 'lastInsertRowid');
  if (
    (typeof changes !== 'number' && typeof changes !== 'bigint') ||
    (typeof rowid !== 'number' && typeof rowid !== 'bigint')
  ) {
    throw new SqliteStoreError('INTERNAL');
  }
  return toRunResult({ changes, lastInsertRowid: rowid });
}

export function createStatementCache(
  db: DatabaseSync,
): SqliteStoreStatementCache {
  const cache = new Map<string, StatementSync>();
  const prepare = (sql: string): StatementSync => {
    const cached = cache.get(sql);
    if (cached !== undefined) return cached;
    const statement = db.prepare(sql);
    cache.set(sql, statement);
    return statement;
  };
  const runArgs = (
    sql: string,
    args: SqliteStoreArgumentList,
  ): SqliteStoreRunResult => runResult(callNative(prepare(sql), 'run', args));
  const getArgs = (
    sql: string,
    args: SqliteStoreArgumentList,
  ): SqliteStoreRow | undefined => {
    const row = callNative(prepare(sql), 'get', args);
    if (row === undefined) return undefined;
    if (!isRow(row)) throw new SqliteStoreError('INTERNAL');
    return row;
  };
  const allArgs = (
    sql: string,
    args: SqliteStoreArgumentList,
  ): SqliteStoreRow[] => {
    const rows = callNative(prepare(sql), 'all', args);
    if (!Array.isArray(rows)) throw new SqliteStoreError('INTERNAL');
    const out: SqliteStoreRow[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row: unknown = rows[i];
      if (!isRow(row)) throw new SqliteStoreError('INTERNAL');
      out.push(row);
    }
    return out;
  };
  return {
    run: (sql: string, ...params: SqliteStoreParams): SqliteStoreRunResult =>
      runArgs(sql, params),
    get: (
      sql: string,
      ...params: SqliteStoreParams
    ): SqliteStoreRow | undefined => getArgs(sql, params),
    all: (sql: string, ...params: SqliteStoreParams): SqliteStoreRow[] =>
      allArgs(sql, params),
    runArgs,
    getArgs,
    allArgs,
  };
}
