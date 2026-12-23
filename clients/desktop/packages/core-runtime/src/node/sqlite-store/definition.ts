import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { canonicalArguments } from './canonical-value';
import { SqliteStoreError } from './errors';

/*
 * Store definitions for the shared SQLite store foundation (CAN-7173). A
 * definition names the store, its storage-ownership manifest row, its schema
 * steps, its write mode and its methods. It holds no host path and imports
 * no `node:sqlite` value, so a host can import it to learn method kinds while
 * only the worker opens SQLite.
 */

/** The foundation's own tables (meta and receipts). */
export const SQLITE_STORE_FOUNDATION_VERSION = 1;

export type SqliteStoreRow = Readonly<Record<string, SQLOutputValue>>;

export interface SqliteStoreRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number;
}

/**
 * The named parameters of a statement call (`:name`, `@name` or `$name`), as
 * node:sqlite binds them: a plain record of values.
 */
export type SqliteStoreNamedParams = Readonly<Record<string, SQLInputValue>>;

/**
 * The parameters of a statement call: positional values, or a named record
 * first and then positional values. node:sqlite binds only the FIRST
 * argument as named, so a record in a later position fails to compile. One
 * signature, not overloads, so an implementation's arrows stay typed.
 */
export type SqliteStoreParams =
  | SQLInputValue[]
  | [named: SqliteStoreNamedParams, ...anonymous: SQLInputValue[]];

/** Prepared, cached statements on the database's one connection. */
export interface SqliteStoreStatements {
  run(sql: string, ...params: SqliteStoreParams): SqliteStoreRunResult;
  get(sql: string, ...params: SqliteStoreParams): SqliteStoreRow | undefined;
  all(sql: string, ...params: SqliteStoreParams): SqliteStoreRow[];
}

/** What a method gets. It cannot start or end a transaction. */
export interface SqliteStoreMethodContext {
  readonly sql: SqliteStoreStatements;
  readonly now: () => Date;
  readonly readOnly: boolean;
}

/**
 * SQL inside the migration transaction. A step can create tables and indexes
 * and add columns. It can write rows only in tables it creates.
 */
export interface SqliteStoreMigrationContext {
  readonly sql: SqliteStoreStatements;
  /** Runs migration SQL. Trigger creation and transaction control fail the step. */
  exec(sql: string): void;
}

export interface SqliteStoreMigration {
  readonly toVersion: number;
  readonly apply: (context: SqliteStoreMigrationContext) => void;
  /**
   * A step that rewrites existing rows. Refused until the pre-migration copy
   * (PR 3) exists; PR 1 accepts only additive steps.
   */
  readonly rewritesData?: boolean;
}

export type SqliteStoreWriteMode =
  | { readonly kind: 'full' }
  | {
      readonly kind: 'batched';
      readonly flushIntervalMs: number;
      readonly maxPendingCalls: number;
    };

const MIN_FLUSH_INTERVAL_MS = 10;
const MAX_FLUSH_INTERVAL_MS = 60_000;
const DEFAULT_READ_CONSISTENCY = 'committed';
const DEFAULT_BATCHED = false;

/** A call the worker has parsed and can run. */
export interface SqliteStorePreparedCall {
  readonly batchKey?: string;
  /**
   * The parsed arguments; for a keyed write, a detached canonical copy.
   * The record check rejects internal state that Node's type checks detect.
   * It does not prove the absence of other state, such as class private fields.
   */
  readonly digestInput: unknown;
  /** Present on a keyed call. Hashes its captured arguments, not a caller's copy. */
  readonly requestDigest?: (method: string) => string;
  run(context: SqliteStoreMethodContext): unknown;
}

type BindStoreCall = <Args>(
  args: Args,
  run: (context: SqliteStoreMethodContext, args: Args) => unknown,
) => SqliteStorePreparedCall;

export interface SqliteStoreReadMethod {
  readonly kind: 'read';
  readonly consistency?: 'committed' | 'flushed';
  readonly timeoutMs: number | undefined;
  /** Throws when the arguments do not parse. */
  readonly prepare: (args: unknown) => SqliteStorePreparedCall;
}

export interface SqliteStoreWriteMethod {
  readonly kind: 'write';
  readonly batched?: boolean;
  /** Requires an idempotency key and stores a receipt. */
  readonly keyed: boolean;
  readonly timeoutMs: number | undefined;
  /** A structural keyed write returns the call built by the supplied binder. */
  readonly prepare: (
    args: unknown,
    bind?: BindStoreCall,
  ) => SqliteStorePreparedCall;
}

export type SqliteStoreMethod = SqliteStoreReadMethod | SqliteStoreWriteMethod;

/** The largest per-method request timeout. */
export const SQLITE_STORE_MAX_METHOD_TIMEOUT_MS = 120_000;

function methodTimeout(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) return undefined;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > SQLITE_STORE_MAX_METHOD_TIMEOUT_MS
  ) {
    throw new RangeError(
      `A method timeout must be 1 to ${SQLITE_STORE_MAX_METHOD_TIMEOUT_MS} ms`,
    );
  }
  return timeoutMs;
}

export function readMethod<Args, Result>(spec: {
  readonly consistency?: 'committed' | 'flushed';
  readonly parse: (args: unknown) => Args;
  /** Synchronous: a thenable result is refused. */
  readonly run: (
    context: SqliteStoreMethodContext,
    args: Args,
  ) => Result extends PromiseLike<unknown> ? never : Result;
  readonly timeoutMs?: number;
}): SqliteStoreReadMethod {
  return {
    kind: 'read',
    consistency: spec.consistency ?? DEFAULT_READ_CONSISTENCY,
    timeoutMs: methodTimeout(spec.timeoutMs),
    prepare(args: unknown): SqliteStorePreparedCall {
      const parsed = spec.parse(args);
      return {
        digestInput: parsed,
        run: (context: SqliteStoreMethodContext): unknown =>
          spec.run(context, parsed),
      };
    },
  };
}

function bindCall<Args>(
  args: Args,
  run: (context: SqliteStoreMethodContext, args: Args) => unknown,
): SqliteStorePreparedCall {
  return {
    digestInput: args,
    run: (context): unknown => run(context, args),
  };
}

function bindKeyedCall<Args>(
  args: Args,
  run: (context: SqliteStoreMethodContext, args: Args) => unknown,
): SqliteStorePreparedCall {
  const canonical = canonicalArguments(args);
  const call: SqliteStorePreparedCall = {
    get digestInput(): unknown {
      return canonical.copy();
    },
    requestDigest: (method): string => canonical.digest(method),
    run: (context): unknown => run(context, canonical.copy()),
  };
  return Object.freeze(call);
}

export function writeMethod<Args, Result>(spec: {
  readonly parse: (args: unknown) => Args;
  /** Synchronous: a thenable result is refused. */
  readonly run: (
    context: SqliteStoreMethodContext,
    args: Args,
  ) => Result extends PromiseLike<unknown> ? never : Result;
  readonly keyed?: boolean;
  readonly batchKey?: (args: Args) => string;
  readonly timeoutMs?: number;
}): SqliteStoreWriteMethod {
  const keyed = spec.keyed ?? false;
  const batchKey = spec.batchKey;
  if (batchKey !== undefined && typeof batchKey !== 'function') {
    throw new TypeError('A batch key must be a function');
  }
  return {
    kind: 'write',
    keyed,
    batched: batchKey !== undefined,
    timeoutMs: methodTimeout(spec.timeoutMs),
    prepare(
      args: unknown,
      bind = keyed ? bindKeyedCall : bindCall,
    ): SqliteStorePreparedCall {
      const parsed = spec.parse(args);
      const call = bind(parsed, (context, input): unknown =>
        spec.run(context, input),
      );
      if (batchKey === undefined) return call;
      const key = batchKey(parsed);
      if (typeof key !== 'string') throw new TypeError('Invalid batch key');
      return { ...call, batchKey: key };
    },
  };
}

export interface SqliteStoreDefinition {
  /** The worker registry key. */
  readonly id: string;
  /** The storage-ownership manifest row this store writes. */
  readonly namespaceId: string;
  readonly schemaVersion: number;
  readonly migrations: readonly SqliteStoreMigration[];
  readonly writeMode: SqliteStoreWriteMode;
  /** Takes effect only when the file is created. */
  readonly autoVacuum: 'none' | 'incremental';
  readonly cacheSizeKiB: number;
  readonly methods: Readonly<Record<string, SqliteStoreMethod>>;
}

export interface SqliteStoreDefinitionInput {
  readonly id: string;
  readonly namespaceId: string;
  readonly schemaVersion: number;
  readonly migrations: readonly SqliteStoreMigration[];
  readonly writeMode: SqliteStoreWriteMode;
  readonly autoVacuum?: 'none' | 'incremental';
  readonly cacheSizeKiB?: number;
  readonly methods: Readonly<Record<string, SqliteStoreMethod>>;
}

const STORE_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const NAMESPACE_ID_PATTERN = /^[a-z][a-z0-9_]{0,127}$/;
const METHOD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const DEFAULT_CACHE_SIZE_KIB = 2_048;
const MAX_CACHE_SIZE_KIB = 262_144;

function invalid(id: string, message: string): never {
  throw new TypeError(`SQLite store ${id}: ${message}`);
}

function checkMigrations(input: {
  readonly id: string;
  readonly schemaVersion: number;
  readonly migrations: readonly SqliteStoreMigration[];
}): void {
  const { id, schemaVersion, migrations } = input;
  if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1) {
    invalid(id, 'the schema version must be a positive integer');
  }
  if (migrations.length !== schemaVersion) {
    invalid(id, 'it needs exactly one step for each schema version');
  }
  migrations.forEach((step, index) => {
    if (step.toVersion !== index + 1) {
      invalid(id, 'the steps must run from version 1 without a gap');
    }
    if (step.rewritesData === true) {
      // The pre-migration copy that such a step needs arrives with backup
      // and restore (CAN-7173 PR 3).
      invalid(id, 'a step that rewrites data needs the pre-migration copy');
    }
  });
}

/**
 * A frozen copy of one method entry. Each field is read ONCE (a getter runs
 * once), and the kind and the timeout are checked with the helpers' rule, so
 * an entry made by hand or by a spread cannot carry a timeout that readMethod
 * or writeMethod would refuse, and a later change to the entry does not reach
 * the stored copy. The copy's prepare runs the caller's prepare with the
 * caller's entry as its receiver, so an entry that uses `this` keeps working.
 */
function methodCopy(
  id: string,
  name: string,
  entry: SqliteStoreMethod,
): SqliteStoreMethod {
  const kind: unknown = entry.kind;
  const timeoutMs: unknown = entry.timeoutMs;
  const prepare: SqliteStoreWriteMethod['prepare'] = entry.prepare;
  if (kind !== 'read' && kind !== 'write') {
    invalid(id, `method ${name} is not a read or write method`);
  }
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > SQLITE_STORE_MAX_METHOD_TIMEOUT_MS)
  ) {
    const limit = SQLITE_STORE_MAX_METHOD_TIMEOUT_MS;
    invalid(id, `method ${name} has a timeout out of range (1 to ${limit} ms)`);
  }
  const checkedTimeout = typeof timeoutMs === 'number' ? timeoutMs : undefined;
  if (typeof prepare !== 'function') {
    invalid(id, `method ${name} needs a prepare function`);
  }
  if (kind === 'read') {
    const consistency: unknown = Reflect.get(entry, 'consistency');
    if (
      consistency !== undefined &&
      consistency !== 'committed' &&
      consistency !== 'flushed'
    ) {
      invalid(id, `method ${name} has invalid read consistency`);
    }
    const read: SqliteStoreReadMethod = {
      kind: 'read',
      consistency: consistency ?? DEFAULT_READ_CONSISTENCY,
      timeoutMs: checkedTimeout,
      prepare: (args): SqliteStorePreparedCall => prepare.call(entry, args),
    };
    return Object.freeze(read);
  }
  const keyed: unknown = Reflect.get(entry, 'keyed');
  const batched: unknown = Reflect.get(entry, 'batched');
  if (
    (keyed !== undefined && typeof keyed !== 'boolean') ||
    (batched !== undefined && typeof batched !== 'boolean')
  ) {
    invalid(id, `method ${name} has an invalid write flag`);
  }
  const write: SqliteStoreWriteMethod = {
    kind: 'write',
    keyed: keyed === true,
    batched: batched ?? DEFAULT_BATCHED,
    timeoutMs: checkedTimeout,
    prepare(args: unknown, bind = bindKeyedCall): SqliteStorePreparedCall {
      if (!keyed) return prepare.call(entry, args, bindCall);
      let bound: SqliteStorePreparedCall | undefined;
      const call = prepare.call(
        entry,
        args,
        (parsed, run): SqliteStorePreparedCall => {
          bound = bind(parsed, run);
          return bound;
        },
      );
      if (bound === undefined || call !== bound) {
        throw new SqliteStoreError('INVALID_REQUEST', undefined, {
          step: 'arguments',
        });
      }
      return bound;
    },
  };
  return Object.freeze(write);
}

function checkMethods(
  id: string,
  methods: Readonly<Record<string, SqliteStoreMethod>>,
  mode: SqliteStoreWriteMode,
): void {
  for (const [name, method] of Object.entries(methods)) {
    if (!METHOD_NAME_PATTERN.test(name)) {
      invalid(id, `method name ${JSON.stringify(name)} is not valid`);
    }
    if (method.kind !== 'write') continue;
    if (mode.kind === 'batched' && method.keyed) {
      invalid(id, `batched method ${name} cannot be keyed`);
    }
    if (mode.kind === 'full' && method.batched) {
      invalid(id, `full method ${name} cannot have a batch key`);
    }
  }
}

function frozenWriteMode(
  id: string,
  mode: SqliteStoreWriteMode,
): SqliteStoreWriteMode {
  const { kind } = mode;
  if (kind === 'full') return Object.freeze({ kind });
  if (kind !== 'batched') invalid(id, 'the write mode is not valid');
  const { flushIntervalMs, maxPendingCalls } = mode;
  if (
    !Number.isSafeInteger(flushIntervalMs) ||
    flushIntervalMs < MIN_FLUSH_INTERVAL_MS ||
    flushIntervalMs > MAX_FLUSH_INTERVAL_MS
  ) {
    invalid(id, 'the flush interval is out of range');
  }
  if (!Number.isSafeInteger(maxPendingCalls) || maxPendingCalls < 1) {
    invalid(id, 'maxPendingCalls must be a positive integer');
  }
  return Object.freeze({ kind, flushIntervalMs, maxPendingCalls });
}

/**
 * Checks a store definition when its module loads and freezes it. A
 * definition that breaks a foundation rule throws, so it never ships.
 */
export function defineSqliteStore(
  input: SqliteStoreDefinitionInput,
): SqliteStoreDefinition {
  // Each field of the caller's object is read ONCE; the checked value is the
  // stored value, whatever a getter returns on a later read.
  const id = input.id;
  const namespaceId = input.namespaceId;
  const schemaVersion = input.schemaVersion;
  if (!STORE_ID_PATTERN.test(id)) {
    invalid(id, 'the store ID is not valid');
  }
  if (!NAMESPACE_ID_PATTERN.test(namespaceId)) {
    invalid(id, 'the manifest row ID is not valid');
  }
  // Frozen copies of the caller's steps, field by field (an inherited or a
  // non-enumerable field is read too): the checked steps are the ones that
  // run, whatever the caller changes later. The array is read once, index
  // by index, so a hole (a sparse array) is refused, not skipped. `apply` is
  // read once and must be a function; it runs with the caller's step as its
  // receiver, so a method keeps its own state.
  const source = input.migrations;
  const count = source.length;
  const copies: SqliteStoreMigration[] = [];
  for (let index = 0; index < count; index += 1) {
    if (!(index in source)) {
      invalid(id, 'the steps must run from version 1 without a gap');
    }
    const step = source[index];
    const apply: unknown = step.apply;
    if (typeof apply !== 'function') {
      invalid(id, 'each step needs an apply function');
    }
    copies.push(
      Object.freeze({
        toVersion: step.toVersion,
        apply: (context: SqliteStoreMigrationContext): unknown =>
          Reflect.apply(apply, step, [context]),
        rewritesData: step.rewritesData,
      }),
    );
  }
  const migrations = Object.freeze(copies);
  checkMigrations({ id, schemaVersion, migrations });
  // The method name set, read once: the checked names are the stored ones.
  // Each entry is read once into a frozen, checked copy (methodCopy).
  const methodSource = input.methods;
  const methods = Object.freeze(
    Object.fromEntries(
      Object.keys(methodSource).map((name) => [
        name,
        methodCopy(id, name, methodSource[name]),
      ]),
    ),
  );
  const writeMode = frozenWriteMode(id, input.writeMode);
  checkMethods(id, methods, writeMode);
  const cacheSizeKiB = input.cacheSizeKiB ?? DEFAULT_CACHE_SIZE_KIB;
  if (
    !Number.isSafeInteger(cacheSizeKiB) ||
    cacheSizeKiB < 1 ||
    cacheSizeKiB > MAX_CACHE_SIZE_KIB
  ) {
    invalid(id, 'the cache size is out of range');
  }
  const autoVacuum = input.autoVacuum ?? 'none';
  if (autoVacuum !== 'none' && autoVacuum !== 'incremental') {
    invalid(id, 'the auto-vacuum mode is not valid');
  }
  return Object.freeze({
    id,
    namespaceId,
    schemaVersion,
    migrations,
    writeMode,
    autoVacuum,
    cacheSizeKiB,
    methods,
  });
}
