import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { types } from 'node:util';
import {
  createStatementCache,
  type SqliteStoreArgumentList,
} from './statement-cache';
import type { SqliteStoreParams, SqliteStoreStatements } from './definition';
import {
  isSqliteStoreError,
  isSqliteStoreErrorReason,
  ownSqlitePrimaryCode,
  SqliteStoreError,
  toSqliteStoreError,
} from './errors';
import { recordRefusedPromise } from './callback-result';
import { markStoreConnectionUnavailable } from './connection-state';

type SqliteStoreCallbackScope = 'migration' | 'read' | 'write';

const SQLITE_OK = 0;
const SQLITE_DENY = 1;
const SQLITE_ERROR = 1;
const SQLITE_SCHEMA = 17;
const CREATE_INDEX = 1;
const CREATE_TABLE = 2;
const DELETE = 9;
const INSERT = 18;
const PRAGMA = 19;
const READ = 20;
const SELECT = 21;
const UPDATE = 23;
const ALTER_TABLE = 26;
const REINDEX = 27;
const FUNCTION = 31;
const RECURSIVE = 33;

const DETERMINISTIC_FUNCTIONS: ReadonlySet<string> = new Set([
  'abs',
  'avg',
  'char',
  'coalesce',
  'concat',
  'concat_ws',
  'count',
  'format',
  'glob',
  'group_concat',
  'hex',
  'ifnull',
  'iif',
  'instr',
  'json',
  'json_array',
  'json_array_length',
  'json_extract',
  'json_group_array',
  'json_group_object',
  'json_insert',
  'json_object',
  'json_patch',
  'json_quote',
  'json_remove',
  'json_replace',
  'json_set',
  'json_type',
  'json_valid',
  'length',
  'like',
  'likelihood',
  'likely',
  'lower',
  'ltrim',
  'max',
  'min',
  'nullif',
  'octet_length',
  'printf',
  'quote',
  'replace',
  'round',
  'rtrim',
  'sign',
  'string_agg',
  'substr',
  'substring',
  'sum',
  'total',
  'trim',
  'typeof',
  'unhex',
  'unicode',
  'unlikely',
  'upper',
  'zeroblob',
]);

const QUERY_PRAGMAS: ReadonlySet<string> = new Set([
  'application_id',
  'data_version',
  'foreign_key_list',
  'freelist_count',
  'index_info',
  'index_list',
  'index_xinfo',
  'max_page_count',
  'page_count',
  'page_size',
  'schema_version',
  'table_info',
  'table_list',
  'table_xinfo',
  'user_version',
]);

const WRITE_PRAGMAS: ReadonlySet<string> = new Set(['max_page_count']);

const INTROSPECTION_PRAGMAS: ReadonlySet<string> = new Set([
  'foreign_key_list',
  'index_info',
  'index_list',
  'index_xinfo',
  'table_info',
  'table_xinfo',
]);

const FOUNDATION_PREFIX = 'canopy_store_';

const FOUNDATION_AUTOINDEX_PREFIX = `sqlite_autoindex_${FOUNDATION_PREFIX}`;

function foundationObject(name: string | null): boolean {
  if (name === null) return false;
  const lower = name.toLowerCase();
  return (
    lower.startsWith(FOUNDATION_PREFIX) ||
    lower.startsWith(FOUNDATION_AUTOINDEX_PREFIX)
  );
}

const MIGRATION_CHECK_PRAGMAS: ReadonlySet<string> = new Set(['quick_check']);

function asciiLower(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function sameIdentifier(left: string, right: string): boolean {
  return asciiLower(left) === asciiLower(right);
}

function pragmaAllowed(
  scope: SqliteStoreCallbackScope,
  name: string,
  value: string | null,
  databaseName: string | null,
  ownCheckTable: string | undefined,
): boolean {
  const lower = name.toLowerCase();
  if (scope === 'migration' && MIGRATION_CHECK_PRAGMAS.has(lower)) {
    return (
      value !== null &&
      (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(value) ||
        (ownCheckTable !== undefined && sameIdentifier(value, ownCheckTable)))
    );
  }
  if (value === null) return QUERY_PRAGMAS.has(lower);
  if (INTROSPECTION_PRAGMAS.has(lower)) return true;
  return (
    scope === 'write' &&
    WRITE_PRAGMAS.has(lower) &&
    (databaseName === null || sameIdentifier(databaseName, 'main'))
  );
}

interface MigrationSchema {
  readonly existingNames: ReadonlySet<string>;
  readonly createdTables: Set<string>;
  readonly createdIndexes: Set<string>;
}

function readMigrationSchema(db: DatabaseSync): MigrationSchema {
  const writableSchema = db.prepare('PRAGMA writable_schema');
  writableSchema.setReadBigInts(false);
  if (writableSchema.get()?.['writable_schema'] !== 0) {
    notAllowed();
  }
  const existingNames = new Set<string>();
  for (const row of db.prepare('SELECT name FROM main.sqlite_schema').all()) {
    const name = row['name'];
    if (typeof name !== 'string') throw new SqliteStoreError('STORE_DAMAGED');
    existingNames.add(asciiLower(name));
  }
  return { existingNames, createdTables: new Set(), createdIndexes: new Set() };
}

function migrationActionAllowed(
  schema: MigrationSchema,
  action: number,
  arg1: string | null,
  arg2: string | null,
  databaseName: string | null,
): boolean {
  if (action === ALTER_TABLE) {
    return (
      arg1 === 'main' &&
      databaseName === null &&
      arg2 !== null &&
      !foundationObject(arg2)
    );
  }
  if (databaseName !== 'main' || arg1 === null || foundationObject(arg1)) {
    return false;
  }
  const name = asciiLower(arg1);
  switch (action) {
    case CREATE_TABLE:
      if (!schema.existingNames.has(name) && !name.startsWith('sqlite_')) {
        schema.createdTables.add(name);
      }
      return true;
    case CREATE_INDEX:
      if (arg2 === null || foundationObject(arg2)) return false;
      if (!schema.existingNames.has(name)) schema.createdIndexes.add(name);
      return true;
    case REINDEX:
      return schema.createdIndexes.has(name);
    case INSERT:
    case UPDATE:
      return (
        name === 'sqlite_master' ||
        name === 'sqlite_schema' ||
        schema.createdTables.has(name)
      );
    case DELETE:
      return schema.createdTables.has(name);
    default:
      return false;
  }
}

function sqliteStoreActionAllowed(
  scope: SqliteStoreCallbackScope,
  action: number,
  arg1: string | null,
  arg2: string | null,
  databaseName: string | null,
  ownCheckTable: string | undefined,
  migrationSchema: MigrationSchema | undefined,
): boolean {
  switch (action) {
    case READ:
    case SELECT:
    case RECURSIVE:
      return true;
    case FUNCTION:
      return arg2 !== null && DETERMINISTIC_FUNCTIONS.has(arg2.toLowerCase());
    case PRAGMA:
      return (
        arg1 !== null &&
        pragmaAllowed(scope, arg1, arg2, databaseName, ownCheckTable)
      );
    default:
      if (migrationSchema !== undefined) {
        return migrationActionAllowed(
          migrationSchema,
          action,
          arg1,
          arg2,
          databaseName,
        );
      }
      return (
        scope === 'write' &&
        (action === INSERT || action === UPDATE || action === DELETE) &&
        !foundationObject(arg1)
      );
  }
}

const scopeErrors = new WeakSet<object>();

function isScopeError(value: unknown): value is SqliteStoreError {
  return typeof value === 'object' && value !== null && scopeErrors.has(value);
}

function scopeError(error: SqliteStoreError): SqliteStoreError {
  if (error.details !== undefined) Object.freeze(error.details);
  Object.freeze(error);
  scopeErrors.add(error);
  return error;
}
function notAllowed(): never {
  throw scopeError(
    new SqliteStoreError('INVALID_REQUEST', undefined, {
      step: 'not_allowed',
    }),
  );
}

function revoked(): never {
  throw scopeError(
    new SqliteStoreError('INVALID_REQUEST', undefined, {
      step: 'context_revoked',
    }),
  );
}

export function requireLiveTransaction(
  db: DatabaseSync,
  cause?: unknown,
): void {
  if (db.isOpen && db.isTransaction) return;
  const mapped =
    cause === undefined ? undefined : toSqliteStoreError(cause, 'INTERNAL');
  const code = mapped?.details?.['sqliteCode'];
  throw scopeError(
    new SqliteStoreError(mapped?.reason ?? 'INTERNAL', undefined, {
      step: 'transaction_ended',
      ...(typeof code === 'number' ? { sqliteCode: code } : {}),
    }),
  );
}

interface SqliteStoreScopedSql {
  readonly sql: SqliteStoreStatements;
  readonly exec: (sql: string) => void;
}
const apply = Reflect.apply;
const ownKeys = Reflect.ownKeys;
const ownDescriptor = Reflect.getOwnPropertyDescriptor;
const prototypeOf = Reflect.getPrototypeOf;
const setPrototypeOf = Reflect.setPrototypeOf;
const Bytes = Uint8Array;
const BindRefusal = TypeError;
const OBJECT_PROTOTYPE: unknown = Object.prototype;
const {
  isArrayBuffer,
  isArrayBufferView,
  isDataView,
  isProxy,
  isSharedArrayBuffer,
} = types;
const TYPED_ARRAY_PROTOTYPE: unknown = prototypeOf(Uint8Array.prototype);

function viewIntrinsic(
  key: string,
  kind: 'get' | 'value',
  prototype: unknown = TYPED_ARRAY_PROTOTYPE,
): unknown {
  const descriptor =
    typeof prototype === 'object' && prototype !== null
      ? ownDescriptor(prototype, key)
      : undefined;
  const found: unknown = kind === 'get' ? descriptor?.get : descriptor?.value;
  if (typeof found !== 'function') {
    throw new Error(`The view intrinsic ${key} is missing.`);
  }
  return found;
}

const BYTE_LENGTH = viewIntrinsic('byteLength', 'get');
const BYTE_OFFSET = viewIntrinsic('byteOffset', 'get');
const VIEW_BUFFER = viewIntrinsic('buffer', 'get');
const DATA_VIEW_BYTE_LENGTH = viewIntrinsic(
  'byteLength',
  'get',
  DataView.prototype,
);
const DATA_VIEW_BYTE_OFFSET = viewIntrinsic(
  'byteOffset',
  'get',
  DataView.prototype,
);
const DATA_VIEW_BUFFER = viewIntrinsic('buffer', 'get', DataView.prototype);
const SET = viewIntrinsic('set', 'value');

function viewProperty(getter: unknown, view: ArrayBufferView): unknown {
  return typeof getter === 'function' ? apply(getter, view, []) : undefined;
}

function byteLengthOf(view: Uint8Array): number {
  const length = viewProperty(BYTE_LENGTH, view);
  if (typeof length !== 'number') {
    throw new BindRefusal('A named parameter value cannot be bound.');
  }
  return length;
}

function copyBytes(source: Uint8Array): Uint8Array {
  const copy = new Bytes(byteLengthOf(source));
  if (typeof SET === 'function') apply(SET, copy, [source]);
  return copy;
}

function copyView(view: ArrayBufferView): Uint8Array {
  const dataView = isDataView(view);
  const buffer = viewProperty(dataView ? DATA_VIEW_BUFFER : VIEW_BUFFER, view);
  const offset = viewProperty(
    dataView ? DATA_VIEW_BYTE_OFFSET : BYTE_OFFSET,
    view,
  );
  const length = viewProperty(
    dataView ? DATA_VIEW_BYTE_LENGTH : BYTE_LENGTH,
    view,
  );
  if (
    (!isArrayBuffer(buffer) && !isSharedArrayBuffer(buffer)) ||
    typeof offset !== 'number' ||
    typeof length !== 'number'
  ) {
    throw new BindRefusal('A named parameter value cannot be bound.');
  }
  return copyBytes(new Bytes(buffer, offset, length));
}

function bindableValue(value: unknown): SQLInputValue | undefined {
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'string'
  ) {
    return value;
  }
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (isArrayBuffer(value) || isSharedArrayBuffer(value)) {
    return copyBytes(new Bytes(value));
  }
  if (isArrayBufferView(value)) return copyView(value);
  return undefined;
}

function namedCopy(
  first: object,
): Readonly<Record<string, SQLInputValue>> | undefined {
  if (isProxy(first)) return undefined;
  const prototype = prototypeOf(first);
  if (prototype !== OBJECT_PROTOTYPE && prototype !== null) return undefined;
  const keys = ownKeys(first);
  const named: Record<string, SQLInputValue> = {};
  setPrototypeOf(named, null);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (typeof key !== 'string') return undefined;
    const descriptor = ownDescriptor(first, key);
    if (
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      ownDescriptor(descriptor, 'value') === undefined
    ) {
      return undefined;
    }
    const value = bindableValue(descriptor.value);
    if (value === undefined) return undefined;
    named[key] = value;
  }
  return named;
}

interface BoundArguments {
  readonly args: SqliteStoreArgumentList;
  readonly unbindable: boolean;
}

function bindArguments(params: SqliteStoreParams): BoundArguments {
  const count = params.length;
  const first: unknown = count > 0 ? params[0] : undefined;
  if (
    (typeof first !== 'object' && typeof first !== 'function') ||
    first === null ||
    isArrayBufferView(first) ||
    isArrayBuffer(first) ||
    isSharedArrayBuffer(first)
  ) {
    return { args: params, unbindable: false };
  }
  const named = namedCopy(first);
  if (named === undefined) return { args: params, unbindable: true };
  const list: {
    [index: number]: SQLInputValue | Readonly<Record<string, SQLInputValue>>;
    length: number;
  } = { length: 0 };
  setPrototypeOf(list, null);
  list[0] = named;
  for (let index = 1; index < count; index += 1) {
    const value = params[index];
    if (value === undefined) return { args: params, unbindable: true };
    list[index] = value;
  }
  list.length = count;
  return { args: list, unbindable: false };
}

function setStoreAuthorizer(
  db: DatabaseSync,
  authorizer: Parameters<DatabaseSync['setAuthorizer']>[0],
): void {
  try {
    db.setAuthorizer(authorizer);
  } catch (error) {
    markStoreConnectionUnavailable(db);
    throw error;
  }
}

export function runInSqliteStoreScope<Result>(
  db: DatabaseSync,
  scope: SqliteStoreCallbackScope,
  body: (scoped: SqliteStoreScopedSql) => Result,
  newerSchemaRead = false,
): Result {
  const inTransaction = scope !== 'read';
  if (inTransaction) requireLiveTransaction(db);
  const migrationSchema =
    scope === 'migration' ? readMigrationSchema(db) : undefined;
  let live = true;
  let scopeFailure: SqliteStoreError | undefined;
  const sqliteErrors = new WeakMap<object, number | undefined>();
  let inNativeCall = false;
  let alteredTable: string | undefined;
  let lastRead: string | null = null;
  const guarded = <Args, Result>(
    prepare: () => Args,
    run: (prepared: Args) => Result,
  ): Result => {
    if (!live || inNativeCall) revoked();
    alteredTable = undefined;
    lastRead = null;
    let thrown: unknown;
    let native = false;
    try {
      inNativeCall = true;
      const prepared = prepare();
      native = true;
      return run(prepared);
    } catch (error) {
      thrown = error;
      if (native && typeof error === 'object' && error !== null) {
        let code: number | undefined;
        try {
          code = ownSqlitePrimaryCode(error);
        } catch {
          code = undefined;
        }
        sqliteErrors.set(error, code);
      }
      throw error;
    } finally {
      inNativeCall = false;
      if (inTransaction && scopeFailure === undefined) {
        try {
          requireLiveTransaction(db, thrown);
        } catch (error) {
          scopeFailure = isSqliteStoreError(error)
            ? error
            : new SqliteStoreError('INTERNAL');
          live = false;
        }
      }
    }
  };
  const statements = createStatementCache(db);
  const insertEffects = new Map<string, boolean>();
  let activeSql: string | undefined;
  const bound = <Result>(
    sql: string,
    params: SqliteStoreParams,
    call: (args: SqliteStoreArgumentList) => Result,
  ): Result =>
    guarded(
      () => bindArguments(params),
      (prepared) => {
        if (prepared.unbindable) {
          throw new BindRefusal('A named parameter value cannot be bound.');
        }
        activeSql = sql;
        try {
          return call(prepared.args);
        } finally {
          activeSql = undefined;
        }
      },
    );
  const scoped: SqliteStoreScopedSql = {
    sql: {
      run: (sql, ...params) =>
        bound(sql, params, (args) => {
          const result = statements.runArgs(sql, args);
          if (!Number.isSafeInteger(result.lastInsertRowid)) {
            if (insertEffects.get(sql) === false) {
              return { ...result, lastInsertRowid: 0 };
            }
            scopeFailure = scopeError(
              new SqliteStoreError('INVALID_REQUEST', undefined, {
                step: 'result_clone',
              }),
            );
            live = false;
            throw scopeFailure;
          }
          return result;
        }),
      get: (sql, ...params) =>
        bound(sql, params, (args) => statements.getArgs(sql, args)),
      all: (sql, ...params) =>
        bound(sql, params, (args) => statements.allArgs(sql, args)),
    },
    exec: (sql: string): void => {
      if (scope !== 'migration') revoked();
      guarded(
        () => undefined,
        () => db.exec(sql),
      );
    },
  };
  let denied = false;
  const requireScopeIntact = (): void => {
    if (scopeFailure !== undefined) throw scopeFailure;
    if (inTransaction) requireLiveTransaction(db);
    if (denied) notAllowed();
  };
  setStoreAuthorizer(
    db,
    (
      action: number,
      arg1: string | null,
      arg2: string | null,
      databaseName: string | null,
    ): number => {
      const ownCheck =
        action === PRAGMA && lastRead === 'pragma_quick_check'
          ? alteredTable
          : undefined;
      const allowed =
        live &&
        sqliteStoreActionAllowed(
          scope,
          action,
          arg1,
          arg2,
          databaseName,
          ownCheck,
          migrationSchema,
        );
      if (action === PRAGMA && arg1?.toLowerCase() === 'quick_check') {
        alteredTable = undefined;
      }
      lastRead = action === READ ? arg1 : null;
      if (allowed) {
        if (activeSql !== undefined) {
          insertEffects.set(
            activeSql,
            action === INSERT || insertEffects.get(activeSql) === true,
          );
        }
        if (action === ALTER_TABLE && arg2 !== null) alteredTable = arg2;
        return SQLITE_OK;
      }
      denied = true;
      return SQLITE_DENY;
    },
  );
  let outcome:
    | { readonly ok: true; readonly result: Result }
    | { readonly ok: false; readonly error: unknown };
  try {
    outcome = { ok: true, result: body(scoped) };
  } catch (error) {
    outcome = { ok: false, error };
  } finally {
    live = false;
  }
  try {
    setStoreAuthorizer(db, null);
  } catch {
    throw new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
      step: 'authorizer',
    });
  }
  if (outcome.ok) recordRefusedPromise(outcome.result);
  requireScopeIntact();
  if (!outcome.ok) {
    throw callbackError(outcome.error, sqliteErrors, newerSchemaRead);
  }
  return outcome.result;
}

function callbackError(
  error: unknown,
  sqliteErrors: WeakMap<object, number | undefined>,
  newerSchemaRead: boolean,
): SqliteStoreError {
  if (isScopeError(error)) return error;
  if (
    typeof error === 'object' &&
    error !== null &&
    !isSqliteStoreError(error) &&
    sqliteErrors.has(error)
  ) {
    const code = sqliteErrors.get(error);
    if (newerSchemaRead && (code === SQLITE_ERROR || code === SQLITE_SCHEMA)) {
      return new SqliteStoreError('STORE_UNSUPPORTED_SCHEMA');
    }
    return toSqliteStoreError(
      code === undefined ? undefined : { errcode: code },
      'INTERNAL',
    );
  }
  if (isSqliteStoreError(error)) {
    const reason = Object.getOwnPropertyDescriptor(error, 'reason');
    const value: unknown =
      reason !== undefined &&
      Object.prototype.hasOwnProperty.call(reason, 'value')
        ? reason.value
        : undefined;
    if (isSqliteStoreErrorReason(value)) return new SqliteStoreError(value);
  }
  return new SqliteStoreError('INTERNAL');
}
