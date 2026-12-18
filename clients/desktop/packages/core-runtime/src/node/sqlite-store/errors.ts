import { types } from 'node:util';

/*
 * Portable errors of the shared SQLite store foundation (CAN-7173). An error
 * names a reason, a fixed message and a few scalar details. It never carries
 * a host path, SQL text or a stored value, so it can cross a worker, process
 * or wire boundary as it is.
 */

export const SQLITE_STORE_ERROR_REASONS = [
  /** The worker stopped, did not start, or broke the protocol (reads). */
  'STORE_UNAVAILABLE',
  /** A write timed out, its worker stopped, or its COMMIT failed. */
  'STORE_OUTCOME_UNKNOWN',
  /** Another connection holds the database. Nothing was written. */
  'STORE_WRITER_UNAVAILABLE',
  /** The storage-ownership manifest refuses this writer. */
  'STORE_WRITE_REFUSED',
  /** The database has a newer schema, so writes are refused. */
  'STORE_READ_ONLY',
  /** A newer schema prevents a read, or a fence blocks a required upgrade. */
  'STORE_UNSUPPORTED_SCHEMA',
  /** A migration step failed. The earlier version stays. */
  'STORE_MIGRATION_FAILED',
  /** The file belongs to another store, or to no store. */
  'STORE_MISMATCH',
  /** SQLite reports a damaged file, or the version record is unreadable. */
  'STORE_DAMAGED',
  /** The disk is full. The transaction rolled back. */
  'STORE_DISK_FULL',
  /** The call queue or the batch buffer is full. */
  'STORE_BUSY',
  /** The host is shut down. */
  'STORE_SHUT_DOWN',
  /** The idempotency key names a different request. */
  'IDEMPOTENCY_KEY_REUSED',
  /** Unknown method or database, or arguments that do not parse. */
  'INVALID_REQUEST',
  /** Any other failure. Its own text is dropped. */
  'INTERNAL',
] as const;

export type SqliteStoreErrorReason =
  (typeof SQLITE_STORE_ERROR_REASONS)[number];

/** Scalar details only: never a path, SQL text or a stored value. */
export type SqliteStoreErrorDetails = Readonly<
  Record<string, string | number | boolean>
>;

/**
 * The detail `phase` of a `timeout` refusal: the step that ran out of time
 * (model 05 section 14). `journal_walk`: the walk of a pending journal used
 * 90% of the call's budget left at the open, and the files are unchanged.
 * `wal_walk`: the same for the walk of a copied `-wal` (shape W). A plain
 * `timeout` with no phase comes from the host's timer.
 */
export type SqliteStoreErrorPhase = 'journal_walk' | 'wal_walk';

/** The plain form of a `SqliteStoreError` for a message or the wire. */
export interface PortableSqliteStoreError {
  readonly reason: SqliteStoreErrorReason;
  readonly message: string;
  readonly details?: SqliteStoreErrorDetails;
}

const REASONS: ReadonlySet<string> = new Set(SQLITE_STORE_ERROR_REASONS);
const STORE_ERRORS = new WeakSet<object>();

const DEFAULT_MESSAGES: Readonly<Record<SqliteStoreErrorReason, string>> = {
  STORE_UNAVAILABLE: 'The SQLite store is unavailable',
  STORE_OUTCOME_UNKNOWN: 'The SQLite store write may or may not have committed',
  STORE_WRITER_UNAVAILABLE: 'Another connection holds the SQLite store',
  STORE_WRITE_REFUSED: 'This process may not write the SQLite store',
  STORE_READ_ONLY: 'The SQLite store is read-only',
  STORE_UNSUPPORTED_SCHEMA: 'The SQLite store has a newer schema',
  STORE_MIGRATION_FAILED: 'The SQLite store migration failed',
  STORE_MISMATCH: 'The file is not a database of this SQLite store',
  STORE_DAMAGED: 'The SQLite store file is damaged',
  STORE_DISK_FULL: 'The disk is full',
  STORE_BUSY: 'The SQLite store is busy',
  STORE_SHUT_DOWN: 'The SQLite store is shut down',
  IDEMPOTENCY_KEY_REUSED: 'The idempotency key names a different request',
  INVALID_REQUEST: 'The SQLite store request is not valid',
  INTERNAL: 'The SQLite store call failed unexpectedly',
};

/**
 * Fixed messages for one step of a reason. A `create_check` refusal says that
 * a stray empty file may exist, with no path and no ID, so whatever later
 * logs or shows the error carries it (the first host composition, CAN-7165,
 * logs it).
 */
const STEP_MESSAGES: ReadonlyMap<string, string> = new Map([
  [
    'STORE_UNAVAILABLE:directory_acl',
    'Choose a private SQLite store directory with no access control list or a verifiable deny-only list',
  ],
  [
    'STORE_UNAVAILABLE:create_check',
    'The SQLite store could not create its file safely; a stray empty file may exist outside the store folder',
  ],
  [
    'STORE_UNSUPPORTED_SCHEMA:older_schema',
    'The SQLite store has an older schema, but the write fence blocks the required upgrade',
  ],
]);

/** The fixed message for a reason and its step. */
function canonicalMessage(
  reason: SqliteStoreErrorReason,
  details: SqliteStoreErrorDetails | undefined,
): string {
  const step = details?.['step'];
  return (
    (typeof step === 'string'
      ? STEP_MESSAGES.get(`${reason}:${step}`)
      : undefined) ?? DEFAULT_MESSAGES[reason]
  );
}

export function isSqliteStoreErrorReason(
  value: unknown,
): value is SqliteStoreErrorReason {
  return typeof value === 'string' && REASONS.has(value);
}

export class SqliteStoreError extends Error {
  public readonly reason: SqliteStoreErrorReason;
  public readonly details: SqliteStoreErrorDetails | undefined;

  public constructor(
    reason: SqliteStoreErrorReason,
    message?: string,
    details?: SqliteStoreErrorDetails,
  ) {
    const normalized = portableError(reason, details);
    super(message ?? normalized.message);
    this.name = 'SqliteStoreError';
    this.reason = normalized.reason;
    this.details = normalized.details;
    STORE_ERRORS.add(this);
  }

  public toJSON(): PortableSqliteStoreError {
    return serializeError(this, 'INTERNAL');
  }
}

/**
 * Reliable for errors from this package instance, including every error the
 * host returns, and not across a separately bundled copy of the package.
 */
export function isSqliteStoreError(error: unknown): error is SqliteStoreError {
  return typeof error === 'object' && error !== null && STORE_ERRORS.has(error);
}

function isInspectableObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !types.isProxy(value);
}

function isPortableRecord(value: unknown): value is object {
  if (!isInspectableObject(value) || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype === null || prototype === Object.prototype) return true;
  const constructor = ownData(prototype, 'constructor');
  return (
    isInspectableObject(prototype) &&
    Object.getPrototypeOf(prototype) === null &&
    typeof constructor === 'function' &&
    ownData(constructor, 'name') === 'Object' &&
    ownData(constructor, 'prototype') === prototype
  );
}

function ownData(value: unknown, key: string | symbol): unknown {
  if (
    ((typeof value !== 'object' || value === null) &&
      typeof value !== 'function') ||
    types.isProxy(value)
  ) {
    return undefined;
  }
  const field = Object.getOwnPropertyDescriptor(value, key);
  const result: unknown =
    field !== undefined && Object.prototype.hasOwnProperty.call(field, 'value')
      ? field.value
      : undefined;
  return result;
}

function isScalarDetails(value: unknown): value is SqliteStoreErrorDetails {
  if (!isPortableRecord(value)) return false;
  return Object.keys(value).every((key) => {
    const entry = ownData(value, key);
    return (
      typeof entry === 'string' ||
      typeof entry === 'boolean' ||
      (typeof entry === 'number' && Number.isFinite(entry))
    );
  });
}

export function isPortableSqliteStoreError(
  value: unknown,
): value is PortableSqliteStoreError {
  if (!isPortableRecord(value)) return false;
  const details = Object.getOwnPropertyDescriptor(value, 'details');
  return (
    isSqliteStoreErrorReason(ownData(value, 'reason')) &&
    typeof ownData(value, 'message') === 'string' &&
    (details === undefined ||
      (Object.prototype.hasOwnProperty.call(details, 'value') &&
        (details.value === undefined || isScalarDetails(details.value))))
  );
}

const DETAIL_STEPS: ReadonlySet<string> = new Set([
  'arguments',
  'authorizer',
  'commit',
  'context_revoked',
  'copy_child_failed',
  'copy_disk_reserve',
  'copy_folder_changed',
  'copy_image_mismatch',
  'copy_limit',
  'copy_route_refused',
  'copy_size_limit',
  'copy_source_changed',
  'copy_write_failed',
  'create_check',
  'database',
  'directory_acl',
  'file_acl',
  'file_mode',
  'folder_not_trusted',
  'foundation_version',
  'grant_path',
  'idempotency_key',
  'json_depth',
  'json_number',
  'json_value',
  'method',
  'method_kind',
  'migration_result',
  'not_allowed',
  'older_schema',
  'path',
  'platform_unsupported',
  'receipt',
  'receipt_result',
  'recovery_not_supported',
  'recovery_shape_refused',
  'result_clone',
  'rollback',
  'schema_version',
  'shared_path',
  'super_journal',
  'thenable',
  'timeout',
  'transaction_context',
  'transaction_ended',
]);

/*
 * The details a store error may carry across the worker boundary, each with
 * its value rule. A diagnostic step has a fixed vocabulary. Store IDs are
 * omitted here because error details do not carry trusted store metadata.
 */
const DETAIL_RULES: Readonly<Record<string, (value: unknown) => boolean>> = {
  step: (value) => typeof value === 'string' && DETAIL_STEPS.has(value),
  readOnlyReason: (value) => value === 'newer_schema',
  phase: (value): value is SqliteStoreErrorPhase =>
    value === 'journal_walk' || value === 'wal_walk',
};

function allowedDetails(details: unknown): SqliteStoreErrorDetails | undefined {
  if (!isInspectableObject(details) || Array.isArray(details)) return undefined;
  const kept: Record<string, string> = {};
  for (const [key, rule] of Object.entries(DETAIL_RULES)) {
    if (!Object.prototype.propertyIsEnumerable.call(details, key)) continue;
    const value = ownData(details, key);
    if (typeof value === 'string' && rule(value)) {
      kept[key] = value;
    }
  }
  return Object.keys(kept).length === 0 ? undefined : Object.freeze(kept);
}

function portableError(
  reason: unknown,
  inputDetails: unknown,
  fallback: SqliteStoreErrorReason = 'INTERNAL',
): PortableSqliteStoreError {
  if (!isSqliteStoreErrorReason(reason)) {
    const safeReason = isSqliteStoreErrorReason(fallback)
      ? fallback
      : 'INTERNAL';
    return {
      reason: safeReason,
      message: canonicalMessage(safeReason, undefined),
    };
  }
  const details = allowedDetails(inputDetails);
  return {
    reason,
    message: canonicalMessage(reason, details),
    ...(details === undefined ? {} : { details }),
  };
}

function normalizeErrorRecord(
  value: unknown,
  fallback: SqliteStoreErrorReason = 'INTERNAL',
): PortableSqliteStoreError {
  return portableError(
    ownData(value, 'reason'),
    ownData(value, 'details'),
    fallback,
  );
}

/**
 * The portable form that crosses the worker boundary: the reason, the fixed
 * message for that reason and only the allowlisted scalar details.
 */
export function toPortableSqliteStoreError(
  error: unknown,
  fallback: SqliteStoreErrorReason,
): PortableSqliteStoreError {
  return serializeError(error, fallback);
}

/** Rebuilds a received error with the same rules, as a second check. */
export function fromPortableSqliteStoreError(error: unknown): SqliteStoreError {
  const { reason, details } = normalizeErrorRecord(error);
  return new SqliteStoreError(reason, undefined, details);
}

/** SQLite primary result codes the foundation maps. */
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_READONLY = 8;
const SQLITE_CORRUPT = 11;
const SQLITE_FULL = 13;
const SQLITE_AUTH = 23;
const SQLITE_NOTADB = 26;

/**
 * The SQLite extended result code of a thrown error, read as an OWN DATA
 * property `errcode` that is a non-negative safe integer: no getter and no
 * prototype is read, or undefined.
 */
export function ownSqliteExtendedCode(error: unknown): number | undefined {
  const value = ownData(error, 'errcode');
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/**
 * The SQLite primary code of a thrown error, read as an OWN DATA property
 * `errcode` that is a number: no getter and no prototype is read, or
 * undefined (P1).
 */
export function ownSqlitePrimaryCode(error: unknown): number | undefined {
  const extended = ownSqliteExtendedCode(error);
  return extended === undefined ? undefined : extended & 0xff;
}

export { ownSqlitePrimaryCode as sqlitePrimaryCode };

/**
 * Maps any failure to a store error with a fixed message. A store error keeps
 * its reason. A SQLite error maps by its result code. Every other failure
 * becomes `fallback`; its own text is dropped, because it can quote stored
 * content or a path.
 */
export function toSqliteStoreError(
  error: unknown,
  fallback: SqliteStoreErrorReason,
): SqliteStoreError {
  const { reason, details } = serializeError(error, fallback);
  return new SqliteStoreError(reason, undefined, details);
}

function serializeError(
  error: unknown,
  fallback: SqliteStoreErrorReason,
): PortableSqliteStoreError {
  if (isSqliteStoreError(error)) return normalizeErrorRecord(error, fallback);
  const cause = ownData(error, 'cause');
  if (isSqliteStoreError(cause)) return normalizeErrorRecord(cause, fallback);
  const code = ownSqlitePrimaryCode(error);
  switch (code) {
    case SQLITE_BUSY:
    case SQLITE_LOCKED:
      return portableError('STORE_WRITER_UNAVAILABLE', undefined);
    case SQLITE_READONLY:
      return portableError('STORE_READ_ONLY', undefined);
    case SQLITE_CORRUPT:
    case SQLITE_NOTADB:
      return portableError('STORE_DAMAGED', undefined);
    case SQLITE_FULL:
      return portableError('STORE_DISK_FULL', undefined);
    case SQLITE_AUTH:
      return portableError('INVALID_REQUEST', { step: 'not_allowed' });
    default:
      return portableError(fallback, undefined);
  }
}
