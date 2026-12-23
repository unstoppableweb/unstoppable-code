import { Buffer } from 'node:buffer';
import { basename } from 'node:path';
import { types } from 'node:util';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import type { CoverageOutcomes } from './coverage';
import type { SqliteStoreWriteMode } from './definition';
import {
  SqliteStoreError,
  isPortableSqliteStoreError,
  isSqliteStoreErrorReason,
  type PortableSqliteStoreError,
  type SqliteStoreErrorReason,
} from './errors';
import { isLosslessAbsolutePath } from './path-identity';
import { isPlatformOperatingSystem } from './platform-gate';

/** The host and its worker use the same monotonic deadline scale. */
export function monotonicNow(): number {
  return performance.timeOrigin + performance.now();
}

export function remainingCallMs(deadline: number): number {
  return deadline - monotonicNow();
}

export function callTimeout(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'timeout',
  });
}

export interface SqliteStoreWorkerData {
  readonly writeModeKind?: SqliteStoreWriteMode['kind'];
  readonly storeId: string;
  /** The worker refuses to start unless its store definition has this namespace. */
  readonly namespaceId: string;
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
  readonly maxOpenDatabases: number;
  readonly idleCloseMs: number;
  readonly receiptRetentionMs: number;
}

export interface SqliteStoreDatabaseRef {
  readonly key: string;
  readonly path: string;
  /** The folded registration identity and the exact canonical path. */
  readonly identity: string;
  readonly exactIdentity: string;
  readonly shared: boolean;
  /** The host admits exclusive creation for this registered key. */
  readonly claimFreshFile: boolean;
  readonly folderDatabaseNames: readonly string[];
}

interface DatabaseRequest {
  readonly id: number;
  readonly database: SqliteStoreDatabaseRef;
  readonly deadline: number;
}

export type SqliteStoreDatabaseRequest =
  | (DatabaseRequest & {
      readonly type: 'call';
      readonly kind: 'read' | 'write';
      readonly method: string;
      readonly args: unknown;
      readonly idempotencyKey?: string;
      readonly sequence?: number;
      readonly durable?: boolean;
    })
  | (DatabaseRequest & { readonly type: 'flush'; readonly durable: boolean })
  | (DatabaseRequest & { readonly type: 'info' });

export type SqliteStoreWorkerRequest =
  | SqliteStoreDatabaseRequest
  | { readonly type: 'stats'; readonly id: number }
  | {
      readonly type: 'close';
      readonly id: number;
      readonly reason?: 'idle' | 'shutdown';
    };

export type SqliteStoreReopenAnswer =
  | {
      readonly type: 'reopenAnswer';
      readonly id: number;
      readonly ok: true;
      readonly database: SqliteStoreDatabaseRef;
    }
  | {
      readonly type: 'reopenAnswer';
      readonly id: number;
      readonly ok: false;
      readonly error: PortableSqliteStoreError;
    };

/** An accepted identity grant stays held until worker exit, even if open fails. */
export type SqliteStoreWorkerControl =
  | {
      readonly type: 'identity_grant' | 'image_grant' | 'retire';
      readonly id: number;
    }
  | {
      readonly type: 'identity_grant_denied';
      readonly id: number;
      readonly step: 'shared_path' | 'grant_path';
    };

export type SqliteStoreWorkerMessage =
  | (CoverageOutcomes & {
      readonly type: 'outcomes';
      readonly incarnation: string;
    })
  | { readonly type: 'reopen'; readonly id: number; readonly key: string }
  | { readonly type: 'ready' }
  | { readonly type: 'startFailed'; readonly error: PortableSqliteStoreError }
  | {
      readonly type: 'result';
      readonly id: number;
      readonly ok: true;
      readonly value: unknown;
      readonly opened?: true;
    }
  | {
      readonly type: 'result';
      readonly id: number;
      readonly ok: false;
      readonly error: PortableSqliteStoreError;
      readonly opened?: true;
      readonly incarnation?: string;
    }
  | {
      readonly type: 'image_grant_request' | 'image_grant_released';
      readonly id: number;
    }
  | {
      readonly type: 'closed';
      readonly id: number;
      readonly kept?: true;
      readonly keptFor?: 'buffer';
    }
  | {
      readonly type: 'identity_grant_request';
      readonly id: number;
      readonly key: string;
      readonly path: string;
      readonly identity: string;
    }
  | {
      readonly type: 'identity_grant_declined';
      readonly id: number;
      readonly identity: string;
    };

export interface SqliteStoreStats {
  readonly bufferedCalls?: number;
  readonly buffersAwaitingCommit?: number;
  readonly carriedBuffers?: number;
  readonly openDatabases?: number;
  readonly maxOpenDatabases?: number;
  readonly copyFolders: number;
  readonly checkpointIncomplete: number;
  readonly activeCalls: number;
  readonly queuedCalls: number;
}

export type SqliteStoreDatabaseInfo =
  | {
      readonly schemaVersion: number;
      readonly readOnly: false;
      readonly incarnation?: string;
    }
  | {
      readonly schemaVersion: number;
      readonly readOnly: true;
      readonly readOnlyReason: 'newer_schema';
    };

export interface SqliteStoreWriteResult {
  readonly status: 'committed';
  readonly result: unknown;
  readonly replayed: boolean;
}

export type SqliteStoreBatchedWriteResult =
  | { readonly status: 'accepted'; readonly incarnation: string }
  | {
      readonly status: 'committed';
      readonly incarnation: string;
      readonly result: unknown;
      readonly replayed: false;
    };

export type SqliteStoreFlushResult =
  | {
      readonly committed: number;
      readonly failed: number;
      readonly incarnation: string;
    }
  | { readonly committed: 0; readonly failed: 0; readonly readOnly: true };

export interface SqliteStoreCoverageWindow {
  readonly from: number;
  readonly through: number;
}

export const COMMITTED_NOT_SYNCED = 'committedNotSynced';

export interface SqliteStoreDurabilityCounts {
  readonly failures: number;
  readonly holes: number;
  readonly lastFailureReason: SqliteStoreErrorReason | null;
  readonly pendingSequences: number;
  readonly retainedSequences: number;
  readonly [COMMITTED_NOT_SYNCED]: number;
}

export interface SqliteStoreShutdownReport {
  readonly pending: number;
  readonly holes: number;
  readonly unsynced: number;
}

function isRecord(value: unknown): value is object {
  if (typeof value !== 'object' || value === null || types.isProxy(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const ACCESSOR = Symbol('accessor');

function field(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  return Object.prototype.hasOwnProperty.call(descriptor, 'value')
    ? descriptor.value
    : ACCESSOR;
}

function hasField(value: object, key: string): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return (
    descriptor !== undefined &&
    Object.prototype.hasOwnProperty.call(descriptor, 'value')
  );
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPath(value: unknown): value is string {
  return typeof value === 'string' && isLosslessAbsolutePath(value);
}

function isFileIdentity(value: unknown): value is string {
  return typeof value === 'string' && /^\d+:\d+$/.test(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isCount(value) && value > 0;
}

export function readRequestId(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  const id = field(value, 'id');
  return isPositiveInteger(id) ? id : undefined;
}

export function isSqliteStoreWorkerData(
  value: unknown,
): value is SqliteStoreWorkerData {
  if (!isRecord(value)) return false;
  const mode = field(value, 'writeModeKind');
  return (
    (mode === undefined || mode === 'full' || mode === 'batched') &&
    isText(field(value, 'storeId')) &&
    isText(field(value, 'namespaceId')) &&
    isPath(field(value, 'dataRoot')) &&
    isPlatformOperatingSystem(field(value, 'platform')) &&
    isPositiveInteger(field(value, 'maxOpenDatabases')) &&
    isTimerDelay(field(value, 'idleCloseMs')) &&
    isPositiveInteger(field(value, 'receiptRetentionMs'))
  );
}

function isTimerDelay(value: unknown): boolean {
  return isPositiveInteger(value) && value <= 2_147_483_647;
}

function includesDatabaseName(names: unknown, expected: string): boolean {
  if (types.isProxy(names) || !Array.isArray(names)) return false;
  let found = false;
  for (let index = 0; index < names.length; index += 1) {
    const name = field(names, String(index));
    if (
      !isText(name) ||
      name === '.' ||
      name === '..' ||
      basename(name) !== name ||
      name.includes('\0') ||
      Buffer.from(name).toString() !== name
    )
      return false;
    if (name === expected) found = true;
  }
  return found;
}

function isDatabaseRef(value: unknown): value is SqliteStoreDatabaseRef {
  if (!isRecord(value)) return false;
  const path = field(value, 'path');
  return (
    isText(field(value, 'key')) &&
    isPath(path) &&
    isText(field(value, 'identity')) &&
    isPath(field(value, 'exactIdentity')) &&
    typeof field(value, 'shared') === 'boolean' &&
    typeof field(value, 'claimFreshFile') === 'boolean' &&
    includesDatabaseName(field(value, 'folderDatabaseNames'), basename(path))
  );
}

// setTimeout runs a longer delay at once, so a deadline must fit one timer.
const MAX_TIMER_MS = 2_147_483_647;

function isDeadline(value: unknown): boolean {
  return (
    typeof value === 'number' &&
    value > 0 &&
    remainingCallMs(value) <= MAX_TIMER_MS
  );
}

export function isSqliteStoreWorkerRequest(
  value: unknown,
): value is SqliteStoreWorkerRequest {
  if (!isRecord(value) || readRequestId(value) === undefined) return false;
  switch (field(value, 'type')) {
    case 'close': {
      const reason = field(value, 'reason');
      return reason === undefined || reason === 'idle' || reason === 'shutdown';
    }
    case 'stats':
      return true;
    case 'flush':
      return (
        isDatabaseRef(field(value, 'database')) &&
        isDeadline(field(value, 'deadline')) &&
        typeof field(value, 'durable') === 'boolean'
      );
    case 'info':
      return (
        isDatabaseRef(field(value, 'database')) &&
        isDeadline(field(value, 'deadline'))
      );
    case 'call': {
      const kind = field(value, 'kind');
      const key = field(value, 'idempotencyKey');
      const sequence = field(value, 'sequence');
      const durable = field(value, 'durable');
      return (
        isDatabaseRef(field(value, 'database')) &&
        isDeadline(field(value, 'deadline')) &&
        isText(field(value, 'method')) &&
        (kind === 'write' || kind === 'read') &&
        hasField(value, 'args') &&
        (sequence === undefined ||
          (kind === 'write' &&
            key === undefined &&
            isPositiveInteger(sequence))) &&
        (durable === undefined ||
          (kind === 'write' && typeof durable === 'boolean')) &&
        (key === undefined || (kind === 'write' && typeof key === 'string'))
      );
    }
    default:
      return false;
  }
}

export function isReopenReply(value: unknown): boolean {
  return isRecord(value) && field(value, 'type') === 'reopenAnswer';
}

export function isSqliteStoreReopenAnswer(
  value: unknown,
): value is SqliteStoreReopenAnswer {
  if (
    !isRecord(value) ||
    !isReopenReply(value) ||
    readRequestId(value) === undefined
  )
    return false;
  const ok = field(value, 'ok');
  return ok === true
    ? isDatabaseRef(field(value, 'database')) &&
        field(value, 'error') === undefined
    : ok === false &&
        isPortableSqliteStoreError(field(value, 'error')) &&
        field(value, 'database') === undefined;
}

function isIncarnation(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

function isOutcomeList(
  value: unknown,
  seen: Set<number>,
  failures: boolean,
): boolean {
  if (types.isProxy(value) || !Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index++) {
    const item = field(value, String(index));
    let sequence = item;
    if (failures) {
      if (
        types.isProxy(item) ||
        !Array.isArray(item) ||
        item.length !== 2 ||
        !isSqliteStoreErrorReason(field(item, '1'))
      )
        return false;
      sequence = field(item, '0');
    }
    if (!isPositiveInteger(sequence) || seen.has(sequence)) return false;
    seen.add(sequence);
  }
  return true;
}

function isOutcomes(value: object): boolean {
  const seen = new Set<number>();
  return (
    isText(field(value, 'key')) &&
    isIncarnation(field(value, 'incarnation')) &&
    typeof field(value, 'synced') === 'boolean' &&
    isOutcomeList(field(value, 'committed'), seen, false) &&
    isOutcomeList(field(value, 'superseded'), seen, false) &&
    isOutcomeList(field(value, 'holes'), seen, false) &&
    isOutcomeList(field(value, 'failed'), seen, true)
  );
}

export function isSqliteStoreWorkerControl(
  value: unknown,
): value is SqliteStoreWorkerControl {
  if (!isRecord(value) || readRequestId(value) === undefined) return false;
  switch (field(value, 'type')) {
    case 'retire':
    case 'image_grant':
    case 'identity_grant':
      return true;
    case 'identity_grant_denied': {
      const step = field(value, 'step');
      return step === 'shared_path' || step === 'grant_path';
    }
    default:
      return false;
  }
}

export function isSqliteStoreWorkerMessage(
  value: unknown,
): value is SqliteStoreWorkerMessage {
  if (!isRecord(value)) return false;
  const type = field(value, 'type');
  if (type === 'outcomes') return isOutcomes(value);
  if (type === 'ready') return true;
  if (type === 'startFailed') {
    return isPortableSqliteStoreError(field(value, 'error'));
  }
  if (readRequestId(value) === undefined) return false;
  switch (type) {
    case 'closed': {
      const kept = field(value, 'kept');
      return kept === undefined
        ? field(value, 'keptFor') === undefined
        : kept === true && field(value, 'keptFor') === 'buffer';
    }
    case 'reopen':
      return isText(field(value, 'key'));
    case 'image_grant_request':
    case 'image_grant_released':
      return true;
    case 'identity_grant_request':
      return (
        isPath(field(value, 'path')) &&
        isText(field(value, 'key')) &&
        isFileIdentity(field(value, 'identity'))
      );
    case 'identity_grant_declined':
      return isFileIdentity(field(value, 'identity'));
    case 'result': {
      const opened = field(value, 'opened');
      if (opened !== undefined && opened !== true) return false;
      const ok = field(value, 'ok');
      const incarnation = field(value, 'incarnation');
      if (
        incarnation !== undefined &&
        (ok !== false || !opened || !isIncarnation(incarnation))
      )
        return false;
      return ok === true
        ? hasField(value, 'value')
        : ok === false && isPortableSqliteStoreError(field(value, 'error'));
    }
    default:
      return false;
  }
}

export function isSqliteStoreStats(value: unknown): value is SqliteStoreStats {
  return (
    isRecord(value) &&
    isCount(field(value, 'copyFolders')) &&
    isCount(field(value, 'checkpointIncomplete')) &&
    isCount(field(value, 'activeCalls')) &&
    validBufferCounts(value) &&
    isCount(field(value, 'queuedCalls'))
  );
}

function validBufferCounts(value: object): boolean {
  const counts = [
    'bufferedCalls',
    'buffersAwaitingCommit',
    'carriedBuffers',
    'openDatabases',
    'maxOpenDatabases',
  ];
  if (counts.every((key) => field(value, key) === undefined)) return true;
  return (
    counts.every((key) => isCount(field(value, key))) &&
    isPositiveInteger(field(value, 'maxOpenDatabases'))
  );
}

export function isSqliteStoreDatabaseInfo(
  value: unknown,
): value is SqliteStoreDatabaseInfo {
  if (!isRecord(value)) return false;
  const version = field(value, 'schemaVersion');
  const readOnly = field(value, 'readOnly');
  const reason = field(value, 'readOnlyReason');
  const incarnation = field(value, 'incarnation');
  if (
    incarnation !== undefined &&
    (readOnly !== false || !isIncarnation(incarnation))
  )
    return false;
  return (
    (readOnly === false &&
      isPositiveInteger(version) &&
      reason === undefined) ||
    (readOnly === true && isCount(version) && reason === 'newer_schema')
  );
}

export function isSqliteStoreWriteResult(
  value: unknown,
): value is SqliteStoreWriteResult {
  return (
    isRecord(value) &&
    field(value, 'incarnation') === undefined &&
    field(value, 'status') === 'committed' &&
    hasField(value, 'result') &&
    typeof field(value, 'replayed') === 'boolean'
  );
}

export function isSqliteStoreBatchedWriteResult(
  value: unknown,
): value is SqliteStoreBatchedWriteResult {
  if (!isRecord(value) || !isIncarnation(field(value, 'incarnation')))
    return false;
  const status = field(value, 'status');
  if (status === 'accepted')
    return !hasField(value, 'result') && field(value, 'replayed') === undefined;
  return (
    status === 'committed' &&
    hasField(value, 'result') &&
    field(value, 'replayed') === false
  );
}

export function isSqliteStoreFlushResult(
  value: unknown,
): value is SqliteStoreFlushResult {
  if (!isRecord(value)) return false;
  const committed = field(value, 'committed');
  const failed = field(value, 'failed');
  const incarnation = field(value, 'incarnation');
  const readOnly = field(value, 'readOnly');
  if (readOnly === true)
    return incarnation === undefined && committed === 0 && failed === 0;
  return (
    readOnly === undefined &&
    isIncarnation(incarnation) &&
    isCount(committed) &&
    isCount(failed)
  );
}

export function isSqliteStoreCoverageWindow(
  value: unknown,
): value is SqliteStoreCoverageWindow {
  if (!isRecord(value)) return false;
  const from = field(value, 'from');
  const through = field(value, 'through');
  return (
    isPositiveInteger(from) &&
    isCount(through) &&
    (through === 0 ? from === 1 : from <= through)
  );
}

export function isSqliteStoreDurabilityCounts(
  value: unknown,
): value is SqliteStoreDurabilityCounts {
  if (!isRecord(value)) return false;
  const lastFailureReason = field(value, 'lastFailureReason');
  const holes = field(value, 'holes');
  const unsynced = field(value, COMMITTED_NOT_SYNCED);
  const pending = field(value, 'pendingSequences');
  const retained = field(value, 'retainedSequences');
  return (
    isCount(field(value, 'failures')) &&
    isCount(holes) &&
    isCount(unsynced) &&
    unsynced <= holes &&
    isCount(pending) &&
    isCount(retained) &&
    pending <= retained &&
    (lastFailureReason === null || isSqliteStoreErrorReason(lastFailureReason))
  );
}

export function isSqliteStoreShutdownReport(
  value: unknown,
): value is SqliteStoreShutdownReport {
  return (
    isRecord(value) &&
    isCount(field(value, 'pending')) &&
    isCount(field(value, 'holes')) &&
    isCount(field(value, 'unsynced'))
  );
}
