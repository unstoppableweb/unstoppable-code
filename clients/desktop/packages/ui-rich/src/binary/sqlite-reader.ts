import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import {
  BINARY_PREVIEW_MAX_BYTES,
  BinaryPreviewRefusal,
  SQLITE_CELL_TEXT_MAX_CHARS,
  SQLITE_COLUMNS_MAX,
  SQLITE_PAGE_ROWS,
  SQLITE_TABLES_MAX,
  type SqliteCell,
  type SqliteColumnSummary,
  type SqliteRowsPage,
  type SqliteTableSummary,
} from './binary-preview-protocol';

type Sqlite3 = Awaited<ReturnType<typeof sqlite3InitModule>>;
type Database = InstanceType<Sqlite3['oo1']['DB']>;

const HEADER = 'SQLite format 3\u0000';
const PROGRESS_INTERVAL = 1000;
const REQUEST_STEP_BUDGET = 50_000;
const HEAP_LIMIT_BYTES = 192 * 1024 * 1024;
const CACHE_KIB = 16 * 1024;
const SQL_MAX_BYTES = 1024 * 1024;

let engine: Promise<Sqlite3> | null = null;

function loadEngine(): Promise<Sqlite3> {
  if (engine === null) {
    const quiet = (): void => undefined;
    Reflect.set(globalThis, 'sqlite3ApiConfig', {
      debug: quiet,
      log: quiet,
      warn: quiet,
      error: quiet,
    });
    engine = sqlite3InitModule();
  }
  return engine;
}

interface ResultRow {
  type(column: number): number;
  bytes(
    column: number,
    max: number,
  ): { readonly bytes: Uint8Array; readonly length: number };
  text(column: number): string;
  identifier(column: number): string | null;
}

function decodeText(bytes: Uint8Array, more = false): string {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes, {
    stream: more,
  });
}

function forEachRow(
  sqlite3: Sqlite3,
  db: Database,
  sql: string,
  bind: readonly (string | number)[],
  visit: (row: ResultRow) => boolean,
): void {
  const { capi, wasm } = sqlite3;
  const statement = db.prepare(sql);
  try {
    if (bind.length > 0) statement.bind([...bind]);
    const row: ResultRow = {
      type: (column) => capi.sqlite3_column_type(statement, column),
      bytes: (column, max) => {
        const pointer = capi.sqlite3_column_blob(statement, column);
        const length = capi.sqlite3_column_bytes(statement, column);
        return {
          bytes:
            pointer === 0
              ? new Uint8Array(0)
              : wasm.heap8u().slice(pointer, pointer + Math.min(length, max)),
          length,
        };
      },
      text: (column) =>
        decodeText(row.bytes(column, Number.MAX_SAFE_INTEGER).bytes),
      identifier: (column) => {
        try {
          const name = new TextDecoder('utf-8', {
            fatal: true,
            ignoreBOM: true,
          }).decode(row.bytes(column, Number.MAX_SAFE_INTEGER).bytes);
          return name.includes('\u0000') ? null : name;
        } catch {
          return null;
        }
      },
    };
    while (statement.step()) if (!visit(row)) break;
  } finally {
    statement.finalize();
  }
}

function quoteString(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export interface SqliteDatabase {
  readonly tables: readonly SqliteTableSummary[];
  readonly tableCount: number;
  readRows(table: string, page: number): SqliteRowsPage;
  close(): void;
}

interface OpenTable {
  readonly summary: SqliteTableSummary;
  readonly columnNames: readonly string[];
}

class StepBudgetExceeded extends Error {}

export async function openSqliteDatabase(
  buffer: ArrayBuffer,
): Promise<SqliteDatabase> {
  if (buffer.byteLength > BINARY_PREVIEW_MAX_BYTES)
    throw new BinaryPreviewRefusal('too-large');
  const bytes = new Uint8Array(buffer);
  if (
    bytes.length < 100 ||
    String.fromCharCode(...bytes.subarray(0, 16)) !== HEADER
  )
    throw new BinaryPreviewRefusal('not-sqlite');
  const encoding = new DataView(buffer, 56, 4).getUint32(0);
  if (encoding === 2 || encoding === 3)
    throw new BinaryPreviewRefusal('unsupported');
  const sqlite3 = await loadEngine();
  const { capi, wasm } = sqlite3;

  const db = new sqlite3.oo1.DB(':memory:', 'r');
  let opened = false;
  try {
    const pointer = wasm.alloc(bytes.length);
    wasm.heap8u().set(bytes, pointer);
    const heap = wasm.heap8u();
    if (heap[pointer + 18] === 2) heap[pointer + 18] = 1;
    if (heap[pointer + 19] === 2) heap[pointer + 19] = 1;
    const deserialized = capi.sqlite3_deserialize(
      db,
      'main',
      pointer,
      bytes.length,
      bytes.length,
      capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_READONLY,
    );
    if (deserialized !== capi.SQLITE_OK)
      throw new BinaryPreviewRefusal('damaged');
    harden(sqlite3, db);
    let steps = 0;
    capi.sqlite3_progress_handler(
      db,
      PROGRESS_INTERVAL,
      (): number => {
        steps += 1;
        return steps > REQUEST_STEP_BUDGET ? 1 : 0;
      },
      0,
    );
    const beginRequest = (): void => {
      steps = 0;
    };
    const run = <T>(work: () => T): T => {
      try {
        return work();
      } catch (error) {
        const refusal = refusalFor(sqlite3, error, steps > REQUEST_STEP_BUDGET);
        throw refusal instanceof StepBudgetExceeded
          ? new BinaryPreviewRefusal('too-large')
          : refusal;
      }
    };

    beginRequest();
    const tableCount = Number(
      run(() =>
        db.selectValue(
          "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
        ),
      ),
    );
    const listed: Array<{ name: string; exact: boolean; virtual: boolean }> =
      [];
    run(() =>
      forEachRow(
        sqlite3,
        db,
        "SELECT name, rootpage = 0 OR sql LIKE 'CREATE VIRTUAL TABLE%' FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name LIMIT ?",
        [SQLITE_TABLES_MAX],
        (row) => {
          const exact = row.identifier(0);
          listed.push({
            name: exact ?? row.text(0),
            exact: exact !== null,
            virtual: row.text(1) === '1',
          });
          return true;
        },
      ),
    );
    const tables: OpenTable[] = listed.map(({ name, exact, virtual }) =>
      describeTable(
        sqlite3,
        db,
        name,
        exact,
        virtual,
        beginRequest,
        () => steps > REQUEST_STEP_BUDGET,
      ),
    );
    opened = true;

    return {
      tables: tables.map((table) => table.summary),
      tableCount,
      readRows(name: string, pageIndex: number): SqliteRowsPage {
        const table =
          tables.find(
            (candidate) =>
              candidate.summary.name === name &&
              candidate.summary.note === null,
          ) ?? tables.find((candidate) => candidate.summary.name === name);
        if (!table || !Number.isSafeInteger(pageIndex) || pageIndex < 0)
          throw new BinaryPreviewRefusal('unavailable');
        if (table.summary.note !== null)
          throw new BinaryPreviewRefusal('unsupported');
        beginRequest();
        const rows: SqliteCell[][] = [];
        run(() =>
          forEachRow(
            sqlite3,
            db,
            rowsQuery(name, table.columnNames),
            [SQLITE_PAGE_ROWS, pageIndex * SQLITE_PAGE_ROWS],
            (row) => {
              rows.push(
                table.columnNames.map((_, index) =>
                  cellOf(sqlite3, row, index * 2),
                ),
              );
              return true;
            },
          ),
        );
        return {
          kind: 'rows',
          table: name,
          page: pageIndex,
          columns: table.summary.columns,
          rows,
        };
      },
      close(): void {
        db.close();
      },
    };
  } catch (error) {
    const refusal = refusalFor(sqlite3, error, false);
    throw refusal instanceof StepBudgetExceeded
      ? new BinaryPreviewRefusal('too-large')
      : refusal;
  } finally {
    if (!opened) db.close();
  }
}

function harden(sqlite3: Sqlite3, db: Database): void {
  const { capi } = sqlite3;
  capi.sqlite3_db_config(db, capi.SQLITE_DBCONFIG_DEFENSIVE, 1, 0);
  capi.sqlite3_db_config(db, capi.SQLITE_DBCONFIG_TRUSTED_SCHEMA, 0, 0);
  capi.sqlite3_limit(db, capi.SQLITE_LIMIT_SQL_LENGTH, SQL_MAX_BYTES);
  db.exec([
    'PRAGMA query_only = ON;',
    'PRAGMA cell_size_check = ON;',
    'PRAGMA mmap_size = 0;',
    `PRAGMA cache_size = -${CACHE_KIB};`,
    `PRAGMA hard_heap_limit = ${HEAP_LIMIT_BYTES};`,
  ]);
}

function refusalFor(
  sqlite3: Sqlite3,
  error: unknown,
  overBudget: boolean,
): unknown {
  if (error instanceof BinaryPreviewRefusal) return error;
  if (!(error instanceof sqlite3.SQLite3Error)) return error;
  const { capi } = sqlite3;
  const primary = error.resultCode & 0xff;
  if (overBudget || primary === capi.SQLITE_INTERRUPT)
    return new StepBudgetExceeded();
  if (primary === capi.SQLITE_CORRUPT || primary === capi.SQLITE_NOTADB)
    return new BinaryPreviewRefusal('damaged');
  if (primary === capi.SQLITE_TOOBIG || primary === capi.SQLITE_NOMEM)
    return new BinaryPreviewRefusal('too-large');
  return new BinaryPreviewRefusal('unsupported');
}

function describeTable(
  sqlite3: Sqlite3,
  db: Database,
  name: string,
  exact: boolean,
  virtual: boolean,
  beginRequest: () => void,
  overBudget: () => boolean,
): OpenTable {
  const unavailable = (note: SqliteTableSummary['note']): OpenTable => ({
    summary: { name, rowCount: null, columns: [], note },
    columnNames: [],
  });
  if (virtual) return unavailable('virtual-table');
  if (!exact) return unavailable('unsupported-schema');
  const columns: SqliteColumnSummary[] = [];
  let columnsExact = true;
  beginRequest();
  try {
    forEachRow(
      sqlite3,
      db,
      `PRAGMA main.table_xinfo(${quoteString(name)})`,
      [],
      (row) => {
        const column = row.identifier(1);
        if (column === null) columnsExact = false;
        columns.push({
          name: column ?? row.text(1),
          type: row.text(2),
          primaryKey: row.text(5) !== '0',
        });
        return columns.length < SQLITE_COLUMNS_MAX;
      },
    );
  } catch (error) {
    const refusal = refusalFor(sqlite3, error, overBudget());
    if (refusal instanceof BinaryPreviewRefusal && refusal.code === 'damaged')
      return unavailable('damaged');
    if (
      refusal instanceof BinaryPreviewRefusal ||
      refusal instanceof StepBudgetExceeded
    )
      return unavailable('unsupported-schema');
    throw refusal;
  }
  if (!columnsExact) return unavailable('unsupported-schema');
  let rowCount: number | null = null;
  let note: SqliteTableSummary['note'] = null;
  beginRequest();
  try {
    rowCount = Number(
      db.selectValue(`SELECT count(*) FROM main.${quoteIdentifier(name)}`),
    );
  } catch (error) {
    const refusal = refusalFor(sqlite3, error, overBudget());
    if (refusal instanceof BinaryPreviewRefusal)
      note = refusal.code === 'damaged' ? 'damaged' : 'unsupported-schema';
    else if (!(refusal instanceof StepBudgetExceeded)) throw refusal;
  }
  return {
    summary: { name, rowCount, columns: note === null ? columns : [], note },
    columnNames: note === null ? columns.map((column) => column.name) : [],
  };
}

function rowsQuery(table: string, columnNames: readonly string[]): string {
  const select = columnNames
    .map((column) => {
      const value = quoteIdentifier(column);
      return `${value}, CASE WHEN typeof(${value}) IN ('integer', 'real') THEN CAST(${value} AS TEXT) END`;
    })
    .join(', ');
  return `SELECT ${select.length > 0 ? select : 'NULL'} FROM main.${quoteIdentifier(table)} LIMIT ? OFFSET ?`;
}

function cellOf(sqlite3: Sqlite3, row: ResultRow, column: number): SqliteCell {
  const { capi } = sqlite3;
  switch (row.type(column)) {
    case capi.SQLITE_INTEGER:
      return { kind: 'integer', text: row.text(column + 1) };
    case capi.SQLITE_FLOAT:
      return { kind: 'real', text: row.text(column + 1) };
    case capi.SQLITE_BLOB:
      return { kind: 'blob', size: row.bytes(column, 0).length };
    case capi.SQLITE_TEXT: {
      const { bytes, length } = row.bytes(
        column,
        SQLITE_CELL_TEXT_MAX_CHARS * 4,
      );
      const characters = Array.from(decodeText(bytes, bytes.length < length));
      return {
        kind: 'text',
        text: characters.slice(0, SQLITE_CELL_TEXT_MAX_CHARS).join(''),
        truncated:
          characters.length > SQLITE_CELL_TEXT_MAX_CHARS ||
          bytes.length < length,
      };
    }
    default:
      return { kind: 'null' };
  }
}
