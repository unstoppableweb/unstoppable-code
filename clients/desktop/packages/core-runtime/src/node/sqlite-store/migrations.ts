import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { types } from 'node:util';
import { requireSynchronousResult } from './callback-result';
import {
  requireLiveTransaction,
  runInSqliteStoreScope,
} from './callback-scope';
import {
  SQLITE_STORE_FOUNDATION_VERSION,
  type SqliteStoreDefinition,
  type SqliteStoreRow,
  type SqliteStoreStatements,
} from './definition';
import { SqliteStoreError, toSqliteStoreError } from './errors';
import {
  FOUNDATION_VERSION,
  hasMetaTable,
  META_TABLE,
  readMeta,
  SCHEMA_VERSION,
  STORE_ID,
} from './metadata';
import { createReceiptTable } from './receipts';
import { createStatementCache } from './statement-cache';
import { requireIdleStoreWorker, runStoreTransaction } from './transaction';

const STRICT_COLUMN_TYPES: ReadonlySet<string> = new Set([
  'INT',
  'INTEGER',
  'REAL',
  'TEXT',
  'BLOB',
  'ANY',
]);
const DEFAULT_NAME_TOKEN =
  /^(?:[A-Za-z_\u0080-\uFEFE\uFF00-\uFFFF][\w$\u0080-\uFFFF]*|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\])$/;
const CURRENT_TIME_DEFAULT =
  /^(?:CURRENT_DATE|CURRENT_TIME|CURRENT_TIMESTAMP)$/i;
const FOUNDATION_NAMES: ReadonlySet<string> = new Set([
  META_TABLE,
  'canopy_store_receipts',
  'canopy_store_receipts_by_time',
]);

interface ColumnMetadata {
  readonly type: string;
  readonly notNull: 0 | 1;
  readonly defaultValue: string | null;
  readonly primaryKeyPosition: number;
  readonly hidden: number;
}

interface TableMetadata {
  readonly rootPage: number;
  readonly strict: boolean;
  readonly ddl: string;
  readonly columns: ReadonlyMap<string, ColumnMetadata>;
  readonly indexes: ReadonlySet<string>;
}

type SchemaSnapshot = ReadonlyMap<string, TableMetadata>;

function prepareNumericMetadata(db: DatabaseSync, sql: string): StatementSync {
  const statement = db.prepare(sql);
  statement.setReadBigInts(false);
  return statement;
}

function namedPragma(
  db: DatabaseSync,
  pragma: string,
  name: string,
): StatementSync {
  return prepareNumericMetadata(
    db,
    `PRAGMA main.${pragma}("${name.replace(/"/g, '""')}")`,
  );
}

function readMainSchema(db: DatabaseSync): SchemaSnapshot {
  const tables = new Map<string, TableMetadata>();
  const flags = new Map<unknown, unknown>();
  for (const row of prepareNumericMetadata(db, 'PRAGMA main.table_list').all())
    if (row['schema'] === 'main') flags.set(row['name'], row['strict']);
  const metadata = prepareNumericMetadata(
    db,
    `SELECT entry.name, entry.rootpage, entry.sql
     FROM main.sqlite_schema AS entry
     WHERE entry.type = 'table'`,
  );
  for (const table of metadata.all()) {
    const tableName = table['name'];
    const rootPage = table['rootpage'];
    const strict = flags.get(tableName);
    const ddl = table['sql'];
    if (
      typeof tableName !== 'string' ||
      tableName.includes('\0') ||
      tables.has(tableName) ||
      typeof rootPage !== 'number' ||
      !Number.isSafeInteger(rootPage) ||
      (strict !== 0 && strict !== 1) ||
      typeof ddl !== 'string'
    ) {
      throw new SqliteStoreError('STORE_DAMAGED');
    }
    const columns = new Map<string, ColumnMetadata>();
    const statement = namedPragma(db, 'table_xinfo', tableName);
    for (const column of statement.all()) {
      const name = column['name'];
      const type = column['type'];
      const notNull = column['notnull'];
      const defaultValue = column['dflt_value'];
      const primaryKeyPosition = column['pk'];
      const hidden = column['hidden'];
      if (
        typeof name !== 'string' ||
        columns.has(name) ||
        typeof type !== 'string' ||
        (notNull !== 0 && notNull !== 1) ||
        (defaultValue !== null && typeof defaultValue !== 'string') ||
        typeof primaryKeyPosition !== 'number' ||
        !Number.isSafeInteger(primaryKeyPosition) ||
        primaryKeyPosition < 0 ||
        (hidden !== 0 && hidden !== 1 && hidden !== 2 && hidden !== 3)
      ) {
        throw new SqliteStoreError('STORE_DAMAGED');
      }
      columns.set(name, {
        type,
        notNull,
        defaultValue,
        primaryKeyPosition,
        hidden,
      });
    }
    if (columns.size === 0) throw new SqliteStoreError('STORE_DAMAGED');
    const indexes = new Set<string>();
    for (const index of namedPragma(db, 'index_list', tableName).all()) {
      const name = index['name'];
      if (typeof name !== 'string') throw new SqliteStoreError('STORE_DAMAGED');
      indexes.add(name);
    }
    tables.set(tableName, {
      rootPage,
      strict: strict === 1,
      ddl,
      columns,
      indexes,
    });
  }
  return tables;
}

function refuseSchemaChange(): never {
  throw new SqliteStoreError('INVALID_REQUEST', undefined, {
    step: 'not_allowed',
  });
}

function countChecks(ddl: string): number {
  const tokens =
    /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_\u0080-\uFEFE\uFF00-\uFFFF][\w$\u0080-\uFFFF]*/g;
  let checks = 0;
  for (const [token] of ddl.matchAll(tokens)) {
    if (token.toUpperCase() === 'CHECK') checks += 1;
  }
  return checks;
}

function addedColumnDefaultKind(
  column: ColumnMetadata,
  strict: boolean,
): string {
  const source = column.defaultValue;
  if (source === null) {
    if (column.notNull === 1) refuseSchemaChange();
    return 'null';
  }
  if (strict && !STRICT_COLUMN_TYPES.has(column.type.toUpperCase())) {
    throw new SqliteStoreError('STORE_DAMAGED');
  }
  const type =
    column.type === '' ? '' : ` "${column.type.replace(/"/g, '""')}"`;
  const notNull = column.notNull === 1 ? ' NOT NULL' : '';
  const namedLiteral =
    DEFAULT_NAME_TOKEN.test(source) && !CURRENT_TIME_DEFAULT.test(source);
  // DEFAULT treats bare and quoted names as literals. table_xinfo strips the
  // outer parentheses from expression defaults.
  const value = namedLiteral ? source : `(${source}\n)`;
  // SQLite does not authorize functions in DEFAULT. An unreachable CHECK
  // branch makes the authorizer inspect the expression without evaluating it.
  const check = namedLiteral
    ? ''
    : ` CHECK (CASE WHEN 1 THEN 1 ELSE ${value} END)`;
  const probe = new DatabaseSync(':memory:');
  try {
    probe.exec('BEGIN');
    return runInSqliteStoreScope(probe, 'migration', ({ sql }): string => {
      sql.run(
        `CREATE TABLE default_probe (value${type}${notNull} DEFAULT ${value}${check})${strict ? ' STRICT' : ''}`,
      );
      sql.run('INSERT INTO default_probe DEFAULT VALUES');
      const kind = sql.get('SELECT typeof(value) AS kind FROM default_probe')?.[
        'kind'
      ];
      if (typeof kind !== 'string') refuseSchemaChange();
      return kind;
    });
  } finally {
    probe.close();
  }
}

function requireAdditiveSchema(
  db: DatabaseSync,
  before: SchemaSnapshot,
  after: SchemaSnapshot,
): void {
  for (const [tableName, previous] of before) {
    const table = after.get(tableName);
    if (
      table === undefined ||
      table.rootPage !== previous.rootPage ||
      table.strict !== previous.strict
    ) {
      refuseSchemaChange();
    }
    if (
      table.ddl !== previous.ddl &&
      countChecks(table.ddl) !== countChecks(previous.ddl)
    ) {
      refuseSchemaChange();
    }
    for (const [name, prior] of previous.columns) {
      const current = table.columns.get(name);
      if (
        current === undefined ||
        current.type !== prior.type ||
        current.notNull !== prior.notNull ||
        current.defaultValue !== prior.defaultValue ||
        current.primaryKeyPosition !== prior.primaryKeyPosition ||
        current.hidden !== prior.hidden
      ) {
        refuseSchemaChange();
      }
    }
    for (const [name, column] of table.columns) {
      if (previous.columns.has(name)) continue;
      if (column.hidden !== 0 || column.primaryKeyPosition !== 0)
        refuseSchemaChange();
      addedColumnDefaultKind(column, table.strict);
    }
    for (const prior of previous.indexes) {
      if (!table.indexes.has(prior)) refuseSchemaChange();
    }
    if (table.indexes.size === previous.indexes.size) continue;
    for (const index of namedPragma(db, 'index_list', tableName).all()) {
      const name = index['name'];
      if (typeof name !== 'string') throw new SqliteStoreError('STORE_DAMAGED');
      if (
        !previous.indexes.has(name) &&
        (index['unique'] !== 0 ||
          index['partial'] !== 0 ||
          namedPragma(db, 'index_xinfo', name)
            .all()
            .some((column): boolean => column['cid'] === -2))
      ) {
        refuseSchemaChange();
      }
    }
  }
}

function writeMeta(
  sql: SqliteStoreStatements,
  key: string,
  value: string,
): void {
  sql.run(
    `INSERT INTO main.${META_TABLE} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    key,
    value,
  );
}

function requireIsolatedSchema(
  db: DatabaseSync,
  sql: SqliteStoreStatements,
  before: SchemaSnapshot,
  after: SchemaSnapshot,
): void {
  const names = sql.all(
    "SELECT name FROM main.sqlite_schema WHERE lower(substr(name, 1, 13)) = 'canopy_store_'",
  );
  for (const row of names) {
    const name = row['name'];
    if (typeof name !== 'string' || !FOUNDATION_NAMES.has(name))
      refuseSchemaChange();
  }
  const asciiLower = (name: string): string =>
    name.replace(/[A-Z]/g, (letter): string => letter.toLowerCase());
  const parents = new Map<string, TableMetadata>();
  for (const [name, table] of after) parents.set(asciiLower(name), table);
  const dependencies = [...after.keys()].flatMap(
    (child): { child: string; row: SqliteStoreRow }[] =>
      namedPragma(db, 'foreign_key_list', child)
        .all()
        .map((row): { child: string; row: SqliteStoreRow } => ({ child, row })),
  );
  for (const { child, row } of dependencies) {
    const parent = row['table'];
    const parentName = typeof parent === 'string' ? asciiLower(parent) : '';
    if (
      parentName.startsWith('canopy_store_') ||
      (parents.get(parentName)?.rootPage ?? 0) <= 0
    )
      refuseSchemaChange();
    const reference = row['from'];
    const table = after.get(child);
    const name =
      typeof reference === 'string'
        ? [...(table?.columns.keys() ?? [])].find(
            (key): boolean => asciiLower(key) === asciiLower(reference),
          )
        : undefined;
    if (name === undefined) {
      throw new SqliteStoreError('STORE_DAMAGED');
    }
    const previous = before.get(child);
    if (previous === undefined || previous.columns.has(name)) continue;
    const column = table?.columns.get(name);
    if (
      table === undefined ||
      column === undefined ||
      addedColumnDefaultKind(column, table.strict) !== 'null'
    )
      refuseSchemaChange();
  }
  if (dependencies.length > 0) {
    const foreignKeyCheck = db.prepare('PRAGMA main.foreign_key_check');
    foreignKeyCheck.setReadBigInts(true);
    if (foreignKeyCheck.get() !== undefined) refuseSchemaChange();
  }
}

function requireExpectedMeta(
  sql: SqliteStoreStatements,
  id: string,
  fromVersion: number,
): void {
  if (readMeta(sql, STORE_ID) !== id)
    throw new SqliteStoreError('STORE_MISMATCH');
  if (
    readMeta(sql, SCHEMA_VERSION) !==
    (fromVersion === 0 ? undefined : String(fromVersion))
  ) {
    throw new SqliteStoreError('STORE_DAMAGED', undefined, {
      step: 'schema_version',
    });
  }
  if (
    readMeta(sql, FOUNDATION_VERSION) !==
    String(SQLITE_STORE_FOUNDATION_VERSION)
  ) {
    throw new SqliteStoreError('STORE_DAMAGED', undefined, {
      step: 'foundation_version',
    });
  }
}

export function applySqliteStoreMigration(
  db: DatabaseSync,
  definition: SqliteStoreDefinition,
  fromVersion: number,
  now: () => Date,
  fenced = false,
): number {
  requireIdleStoreWorker(db);
  if (
    !Number.isSafeInteger(fromVersion) ||
    fromVersion < 0 ||
    fromVersion >= definition.schemaVersion
  ) {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, {
      step: 'schema_version',
    });
  }
  if (fenced) {
    throw new SqliteStoreError('STORE_UNSUPPORTED_SCHEMA', undefined, {
      step: 'older_schema',
    });
  }
  const toVersion = fromVersion + 1;
  const migration = definition.migrations[fromVersion];
  if (migration?.toVersion !== toVersion) {
    throw new SqliteStoreError('STORE_MIGRATION_FAILED', undefined, {
      toVersion,
    });
  }
  return runStoreTransaction(db, () => {
    const sql = createStatementCache(db);
    try {
      if (fromVersion === 0) {
        if (hasMetaTable(sql))
          requireExpectedMeta(sql, definition.id, fromVersion);
        db.exec(
          `CREATE TABLE IF NOT EXISTS main.${META_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`,
        );
        createReceiptTable(db);
        writeMeta(sql, STORE_ID, definition.id);
        writeMeta(
          sql,
          FOUNDATION_VERSION,
          String(SQLITE_STORE_FOUNDATION_VERSION),
        );
        writeMeta(sql, 'created_at', now().toISOString());
      } else {
        requireExpectedMeta(sql, definition.id, fromVersion);
      }
      const priorSchema = readMainSchema(db);
      const result = runInSqliteStoreScope(db, 'migration', (scoped): unknown =>
        migration.apply(scoped),
      );
      requireSynchronousResult(result, 'migration_result');
      if (types.isGeneratorObject(result)) {
        throw new SqliteStoreError('INVALID_REQUEST', undefined, {
          step: 'migration_result',
        });
      }
      requireLiveTransaction(db);
      const currentSchema = readMainSchema(db);
      requireAdditiveSchema(db, priorSchema, currentSchema);
      requireIsolatedSchema(db, sql, priorSchema, currentSchema);
      writeMeta(sql, SCHEMA_VERSION, String(toVersion));
      return { value: toVersion, commit: true };
    } catch (error) {
      const mapped = toSqliteStoreError(error, 'STORE_MIGRATION_FAILED');
      if (
        mapped.reason === 'STORE_DISK_FULL' ||
        mapped.reason === 'STORE_DAMAGED' ||
        mapped.reason === 'STORE_MISMATCH'
      ) {
        throw mapped;
      }
      const step = mapped.details?.['step'];
      if (mapped.reason === 'STORE_UNAVAILABLE' && step === 'authorizer')
        throw mapped;
      throw new SqliteStoreError('STORE_MIGRATION_FAILED', undefined, {
        toVersion,
        ...((mapped.reason === 'INVALID_REQUEST' ||
          step === 'transaction_ended') &&
        typeof step === 'string'
          ? { step }
          : {}),
      });
    }
  });
}
