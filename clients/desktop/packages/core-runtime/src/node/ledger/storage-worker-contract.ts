import {
  LEDGER_STORE_MAX_BYTES,
  LedgerErrorReasonSchema,
  type CanopyJsonValue,
  type LedgerErrorReason,
  type LedgerStoreMethod,
} from '@canopy/protocol/canopy-core';
import { isRecord } from '../type-guards';
import type { LedgerStorageClient } from './ledger-store-client';

export interface LedgerStorageWorkerData {
  dbPath: string;
}

export type LedgerStorageErrorReason = LedgerErrorReason | 'INTERNAL';

export interface LedgerStorageError {
  reason: LedgerStorageErrorReason;
  message: string;
  details?: CanopyJsonValue;
}

export function ledgerStoreSizeError(
  field: keyof typeof LEDGER_STORE_MAX_BYTES,
  value: unknown,
): LedgerStorageError | null {
  const limit = LEDGER_STORE_MAX_BYTES[field];
  try {
    if (Buffer.byteLength(JSON.stringify(value)) <= limit) return null;
  } catch {
    return { reason: 'INTERNAL', message: 'Invalid Ledger storage JSON' };
  }
  return {
    reason: 'INVALID_INPUT',
    message: `Ledger storage ${field} exceeds ${limit} UTF-8 JSON bytes`,
    details: { reason: 'INVALID_INPUT', field, limit },
  };
}

export interface LedgerStorageRequest {
  id: number;
  method: string;
  args: unknown;
}

export interface LedgerStorageSuccessResponse {
  id: number;
  ok: true;
  result: unknown;
}

export interface LedgerStorageFailureResponse {
  id: number;
  ok: false;
  error: LedgerStorageError;
}

export type LedgerStorageResponse =
  | LedgerStorageSuccessResponse
  | LedgerStorageFailureResponse;

export type LedgerStorageStartupMessage =
  | { type: 'ready' }
  | { type: 'openFailed'; error: LedgerStorageError };

const MAX_DETAILS_DEPTH = 32;

function isRequestId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isJsonValue(value: unknown, depth: number): value is CanopyJsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return true;
  }
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || depth >= MAX_DETAILS_DEPTH) return false;
  if (Array.isArray(value)) {
    return value.every((item: unknown): boolean =>
      isJsonValue(item, depth + 1),
    );
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) {
    return false;
  }
  return Object.values(value).every((item: unknown): boolean =>
    isJsonValue(item, depth + 1),
  );
}

export function isLedgerStorageErrorReason(
  value: unknown,
): value is LedgerStorageErrorReason {
  return (
    value === 'INTERNAL' || LedgerErrorReasonSchema.safeParse(value).success
  );
}

export function isLedgerStorageError(
  value: unknown,
): value is LedgerStorageError {
  return (
    isRecord(value) &&
    isLedgerStorageErrorReason(value.reason) &&
    typeof value.message === 'string' &&
    (value.details === undefined || isJsonValue(value.details, 0))
  );
}

export function isLedgerStorageWorkerData(
  value: unknown,
): value is LedgerStorageWorkerData {
  return (
    isRecord(value) &&
    typeof value.dbPath === 'string' &&
    value.dbPath.length > 0
  );
}

export function isLedgerStorageRequest(
  value: unknown,
): value is LedgerStorageRequest {
  return (
    isRecord(value) &&
    isRequestId(value.id) &&
    typeof value.method === 'string' &&
    value.method.length > 0 &&
    'args' in value
  );
}

export function isLedgerStorageResponse(
  value: unknown,
): value is LedgerStorageResponse {
  if (!isRecord(value) || !isRequestId(value.id)) return false;
  if (value.ok === true) return 'result' in value;
  return value.ok === false && isLedgerStorageError(value.error);
}

export function isLedgerStorageStartupMessage(
  value: unknown,
): value is LedgerStorageStartupMessage {
  if (!isRecord(value)) return false;
  if (value.type === 'ready') return true;
  return value.type === 'openFailed' && isLedgerStorageError(value.error);
}

export function readLedgerStorageRequestId(value: unknown): number | undefined {
  return isRecord(value) && isRequestId(value.id) ? value.id : undefined;
}

type LedgerStorageArgumentKind = 'input' | 'id';

type LedgerStorageArgumentKindOf<Argument> = Argument extends string
  ? 'id'
  : Argument extends object
    ? 'input'
    : never;

type LedgerStorageArgumentKinds<Args extends readonly unknown[]> = {
  readonly [Index in keyof Args]: LedgerStorageArgumentKindOf<Args[Index]>;
};

const LEDGER_STORAGE_METHODS = {
  getAuthorityId: [],
  bindScope: ['input'],
  findScope: ['input'],
  bindGlobalScope: ['input'],
  findGlobalScope: ['input'],
  getScope: ['id'],
  registerActor: ['input'],
  listActors: ['id'],
  addEntry: ['input'],
  listPendingTitles: [],
  recordPendingTitleAttempt: ['input'],
  resolvePendingTitle: ['input'],
  updateEntry: ['input'],
  handBackEntry: ['input'],
  publishSummary: ['input'],
  listReceiptKeys: ['input'],
  getEntry: ['input'],
  searchEntries: ['input'],
  listChanges: ['input'],
  listRollups: ['input'],
  getWorkSummary: ['input'],
  getStorageCounts: [],
  listScopes: [],
  findContainerScopes: ['input'],
  setScopeLifecycle: ['input'],
  rebindScope: ['input'],
  purgeScope: ['id'],
  listSyncScopes: [],
  getScopeSync: ['id'],
  readOutbox: ['input'],
  acknowledgeOutbox: ['input'],
  recordMirrorAudience: ['input'],
  setScopeRepair: ['input'],
  rebindAccount: ['input'],
} as const satisfies {
  readonly [Method in keyof LedgerStorageClient]: LedgerStorageArgumentKinds<
    Parameters<LedgerStorageClient[Method]>
  >;
} & {
  readonly [Method in LedgerStoreMethod]: readonly LedgerStorageArgumentKind[];
};

export type LedgerStorageMethod = keyof typeof LEDGER_STORAGE_METHODS;

export type LedgerStorageArguments = {
  readonly [Method in LedgerStorageMethod]: Parameters<
    LedgerStorageClient[Method]
  >;
};

const LEDGER_STORAGE_METHOD_NAMES: ReadonlySet<string> = new Set(
  Object.keys(LEDGER_STORAGE_METHODS),
);

export function isLedgerStorageMethod(
  value: string,
): value is LedgerStorageMethod {
  return LEDGER_STORAGE_METHOD_NAMES.has(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

export function isLedgerStorageArguments<Method extends LedgerStorageMethod>(
  method: Method,
  args: unknown,
): args is LedgerStorageArguments[Method] {
  if (!Array.isArray(args)) return false;
  const values: readonly unknown[] = args;
  const kinds: readonly LedgerStorageArgumentKind[] =
    LEDGER_STORAGE_METHODS[method];
  return (
    values.length === kinds.length &&
    kinds.every((kind: LedgerStorageArgumentKind, index: number): boolean =>
      kind === 'id'
        ? typeof values[index] === 'string'
        : isPlainObject(values[index]),
    )
  );
}

function copyJsonArray(
  items: readonly unknown[],
  depth: number,
): CanopyJsonValue[] | undefined {
  const copies: CanopyJsonValue[] = [];
  for (const item of items) {
    const copy = copyJsonValue(item, depth + 1);
    if (copy === undefined) return undefined;
    copies.push(copy);
  }
  return copies;
}

function copyJsonObject(
  value: Record<string, unknown>,
  depth: number,
): CanopyJsonValue | undefined {
  const members: Array<[string, CanopyJsonValue]> = [];
  for (const [key, member] of Object.entries(value)) {
    if (member === undefined) continue;
    const copy = copyJsonValue(member, depth + 1);
    if (copy === undefined) return undefined;
    members.push([key, copy]);
  }
  return Object.fromEntries(members);
}

function copyJsonValue(
  value: unknown,
  depth: number,
): CanopyJsonValue | undefined {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value !== 'object' || depth >= MAX_DETAILS_DEPTH) {
    return undefined;
  }
  if (Array.isArray(value)) return copyJsonArray(value, depth);
  return isPlainObject(value) ? copyJsonObject(value, depth) : undefined;
}

export function toLedgerStorageJson(
  value: unknown,
): CanopyJsonValue | undefined {
  return copyJsonValue(value, 0);
}
