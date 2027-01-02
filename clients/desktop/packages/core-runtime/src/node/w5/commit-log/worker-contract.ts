import {
  isW5ErrorName,
  isW5ErrorCode,
  isW5SqliteErrcode,
  isW5FilesystemCode,
  type W5UnderlyingDiagnostics,
} from '../error-diagnostics';
export {
  isW5CaptureRequest,
  isW5CaptureResult,
  freezeW5Capture,
  isW5CaptureWorkspaceId,
  W5_CAPTURE_LIMITS,
  type W5CaptureFile,
  type W5CaptureRequest,
  type W5CaptureResult,
  type W5ConfinedFileRead,
  type W5ConfinedFileReader,
  type W5ConfinedFileReaderSource,
  type W5FileImage,
} from './capture-contract';
import { isW5FileConflict } from './apply-evidence';
import type { W5FileConflict, W5ApplyResult, W5RecoveryReport } from './apply';
import type {
  W5BackupPosition,
  W5ReceiptLookup,
  W5Reservation,
} from './commit-log';
import type { W5CommitLogErrorCode, W5CommitRefusal } from './errors';
import { isRecord } from './is-record';

export interface W5CommitLogWorkerData {
  dbPath: string;
  root: string;
  dataRoot?: string;
  captureRoot?: string;
  healCleanConflictOperations?: readonly string[];
  readWaitMs?: number;
}

export interface W5CommitLogHostWorkerData extends W5CommitLogWorkerData {
  readonly confinementAddon?: string;
}

export type W5CommitLogMethod =
  | 'recoveryReport'
  | 'commit'
  | 'revision'
  | 'lookupReceipt'
  | 'reserve'
  | 'updateReservationDiagnostics'
  | 'releaseReservation'
  | 'markReservationRecoveryRequired'
  | 'snapshot'
  | 'capture'
  | 'resolveRecovery'
  | 'retryRecoveryRequiredCommit'
  | 'abandonRecoveryRequiredCommit';

export type W5CommitOutcome =
  | { status: 'replayed'; commitId: number; outcome: unknown }
  | { status: 'replay-expired'; commitId: number }
  | { status: 'applied'; commitId: number; revisions: Record<string, number> }
  | {
      status: 'conflict';
      commitId: number;
      revisions: Record<string, number>;
      conflicts: W5FileConflict[];
    }
  | {
      status: 'recovery-required';
      commitId: number;
      revisions: Record<string, number>;
      apply: Extract<W5ApplyResult, { status: 'recovery-required' }>;
    };

export type W5RecoveryRetryOutcome =
  | { status: 'applied'; commitId: number }
  | {
      status: 'recovery-required';
      commitId: number;
      apply: Extract<W5ApplyResult, { status: 'recovery-required' }>;
    };

export type W5CommitLogWorkerError =
  | ({
      kind: 'log';
      code: W5CommitLogErrorCode;
      message: string;
    } & W5UnderlyingDiagnostics)
  | { kind: 'config-unreadable'; message: string; errorCode?: string }
  | { kind: 'process-lock-timeout'; path: string; message: string }
  | { kind: 'fingerprint-conflict'; path: string; message: string }
  | {
      kind: 'refused';
      reason: W5CommitRefusal;
      message: string;
      details: Record<string, unknown>;
    }
  | { kind: 'malformed'; message: string }
  | { kind: 'failed'; message: string }
  | { kind: 'overloaded'; message: string };

export interface W5CommitLogRequest {
  id: number;
  method: W5CommitLogMethod;
  args: readonly unknown[];
}

export type W5CommitLogResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: W5CommitLogWorkerError };

export const W5_WORKER_STARTUP_STEPS = [
  'open_log',
  'upgrade_schema',
  'prepare_folders',
  'recover_commits',
  'compact',
  'read_recovery',
  'anchor_root',
] as const;
export type W5WorkerStartupStep = (typeof W5_WORKER_STARTUP_STEPS)[number];
export type W5StartupStep = 'start_thread' | 'load_code' | W5WorkerStartupStep;

export const w5ClockMs = (): number =>
  Number(process.hrtime.bigint() / 1_000n) / 1_000;

export type W5CommitLogStartupMessage =
  | { type: 'step'; step: W5WorkerStartupStep; atMs: number }
  | { type: 'ready'; captureRoot?: string }
  | { type: 'openFailed'; error: W5CommitLogWorkerError };

const METHODS: ReadonlySet<string> = new Set<W5CommitLogMethod>([
  'recoveryReport',
  'commit',
  'revision',
  'lookupReceipt',
  'reserve',
  'updateReservationDiagnostics',
  'releaseReservation',
  'markReservationRecoveryRequired',
  'snapshot',
  'capture',
  'resolveRecovery',
  'retryRecoveryRequiredCommit',
  'abandonRecoveryRequiredCommit',
]);

function isRequestId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isW5CommitLogMethod(
  value: unknown,
): value is W5CommitLogMethod {
  return typeof value === 'string' && METHODS.has(value);
}

function isWorkerError(value: unknown): value is W5CommitLogWorkerError {
  if (!isRecord(value) || typeof value.message !== 'string') return false;
  switch (value.kind) {
    case 'log':
      return (
        typeof value.code === 'string' &&
        (value.underlyingName === undefined ||
          isW5ErrorName(value.underlyingName)) &&
        (value.underlyingCode === undefined ||
          isW5ErrorCode(value.underlyingCode)) &&
        (value.underlyingErrcode === undefined ||
          isW5SqliteErrcode(value.underlyingErrcode))
      );
    case 'config-unreadable':
      return (
        value.errorCode === undefined || isW5FilesystemCode(value.errorCode)
      );
    case 'process-lock-timeout':
    case 'fingerprint-conflict':
      return typeof value.path === 'string' && value.path.length > 0;
    case 'refused':
      return typeof value.reason === 'string' && isRecord(value.details);
    case 'malformed':
    case 'failed':
    case 'overloaded':
      return true;
    default:
      return false;
  }
}

export function isW5CommitLogWorkerData(
  value: unknown,
): value is W5CommitLogWorkerData {
  return (
    isRecord(value) &&
    typeof value.dbPath === 'string' &&
    value.dbPath.length > 0 &&
    typeof value.root === 'string' &&
    value.root.length > 0 &&
    isOptionalPath(value.dataRoot) &&
    isOptionalPath(value.captureRoot) &&
    (value.readWaitMs === undefined ||
      (typeof value.readWaitMs === 'number' &&
        Number.isFinite(value.readWaitMs) &&
        value.readWaitMs > 0)) &&
    (value.healCleanConflictOperations === undefined ||
      (Array.isArray(value.healCleanConflictOperations) &&
        value.healCleanConflictOperations.every(
          (operation: unknown) =>
            typeof operation === 'string' &&
            operation.length > 0 &&
            operation.length <= 256,
        )))
  );
}

function isOptionalPath(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.length > 0);
}

export function isW5CommitLogRequest(
  value: unknown,
): value is W5CommitLogRequest {
  return (
    isRecord(value) &&
    isRequestId(value.id) &&
    isW5CommitLogMethod(value.method) &&
    Array.isArray(value.args)
  );
}

export function isW5CommitLogResponse(
  value: unknown,
): value is W5CommitLogResponse {
  if (!isRecord(value) || !isRequestId(value.id)) return false;
  if (value.ok === true) return 'result' in value;
  return value.ok === false && isWorkerError(value.error);
}

export function isW5CommitLogStartupMessage(
  value: unknown,
): value is W5CommitLogStartupMessage {
  if (!isRecord(value)) return false;
  if (value.type === 'ready') return isOptionalPath(value.captureRoot);
  if (value.type === 'step')
    return (
      W5_WORKER_STARTUP_STEPS.some((step) => step === value.step) &&
      typeof value.atMs === 'number' &&
      Number.isFinite(value.atMs)
    );
  return value.type === 'openFailed' && isWorkerError(value.error);
}

function isCommitIdList(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.every(
      (id: unknown) => typeof id === 'number' && Number.isSafeInteger(id),
    )
  );
}

function isRevisionMap(value: unknown): value is Record<string, number> {
  return (
    isRecord(value) &&
    Object.values(value).every(
      (revision: unknown) =>
        typeof revision === 'number' && Number.isSafeInteger(revision),
    )
  );
}

export type W5HostRecoveryReport = W5RecoveryReport & {
  reservations?: W5Reservation[];
};

export function isW5RecoveryReport(
  value: unknown,
): value is W5HostRecoveryReport {
  return (
    isRecord(value) &&
    (value.abandoned === undefined ||
      (Array.isArray(value.abandoned) &&
        value.abandoned.every(
          (entry: unknown) =>
            isRecord(entry) &&
            isRequestId(entry.commitId) &&
            typeof entry.operation === 'string' &&
            entry.operation.length > 0 &&
            entry.operation.length <= 256,
        ))) &&
    isCommitIdList(value.applied) &&
    isCommitIdList(value.recoveryRequired) &&
    (value.recoveryRequiredDetails === undefined ||
      (Array.isArray(value.recoveryRequiredDetails) &&
        value.recoveryRequiredDetails.every(
          (detail: unknown) =>
            isRecord(detail) &&
            isW5Revision(detail.commitId) &&
            isW5Revision(detail.conflictCount) &&
            isW5Revision(detail.writtenFileCount) &&
            typeof detail.unexpectedFailure === 'boolean',
        ))) &&
    (value.recoveryRequiredReservations === undefined ||
      (Array.isArray(value.recoveryRequiredReservations) &&
        value.recoveryRequiredReservations.every(
          (id: unknown) => typeof id === 'string',
        ))) &&
    (value.reservations === undefined ||
      (Array.isArray(value.reservations) &&
        value.reservations.every(
          (entry: unknown) =>
            isRecord(entry) &&
            typeof entry.reservationId === 'string' &&
            typeof entry.operation === 'string' &&
            (entry.state === 'reserved' ||
              entry.state === 'recovery-required') &&
            'diagnostics' in entry,
        ))) &&
    typeof value.interruptedReservations === 'number'
  );
}

export function isW5Revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isW5CommitOutcome(value: unknown): value is W5CommitOutcome {
  if (!isRecord(value) || typeof value.commitId !== 'number') return false;
  switch (value.status) {
    case 'replayed':
      return 'outcome' in value;
    case 'replay-expired':
      return Number.isSafeInteger(value.commitId) && value.commitId > 0;
    case 'applied':
      return isRevisionMap(value.revisions);
    case 'conflict':
      return (
        isRequestId(value.commitId) &&
        isRevisionMap(value.revisions) &&
        Array.isArray(value.conflicts) &&
        value.conflicts.length > 0 &&
        value.conflicts.every(isW5FileConflict)
      );
    case 'recovery-required':
      return (
        isRevisionMap(value.revisions) && isRecoveryRequiredApply(value.apply)
      );
    default:
      return false;
  }
}

function isRecoveryRequiredApply(
  value: unknown,
): value is Extract<W5ApplyResult, { status: 'recovery-required' }> {
  return (
    isRecord(value) &&
    value.status === 'recovery-required' &&
    Array.isArray(value.conflicts) &&
    Array.isArray(value.written)
  );
}

export function isW5RecoveryRetryOutcome(
  value: unknown,
): value is W5RecoveryRetryOutcome {
  if (!isRecord(value) || !isW5Revision(value.commitId) || value.commitId === 0)
    return false;
  switch (value.status) {
    case 'applied':
      return true;
    case 'recovery-required':
      return isRecoveryRequiredApply(value.apply);
    default:
      return false;
  }
}

export function readW5CommitLogRequestId(value: unknown): number | undefined {
  return isRecord(value) && isRequestId(value.id) ? value.id : undefined;
}

export function isW5ReceiptLookup(value: unknown): value is W5ReceiptLookup {
  if (!isRecord(value)) return false;
  switch (value.status) {
    case 'none':
    case 'key-reused':
      return true;
    case 'replay':
      return isW5Revision(value.commitId) && 'outcome' in value;
    case 'replay-expired':
      return isW5Revision(value.commitId);
    case 'commit-recovery-required':
      return isW5Revision(value.commitId) && 'diagnostics' in value;
    case 'in-progress':
      return typeof value.reservationId === 'string';
    case 'recovery-required':
      return typeof value.reservationId === 'string' && 'diagnostics' in value;
    default:
      return false;
  }
}

export function isW5BackupPosition(value: unknown): value is W5BackupPosition {
  return (
    isRecord(value) &&
    isW5Revision(value.commitId) &&
    isW5Revision(value.schemaVersion) &&
    value.schemaVersion > 0 &&
    isRecord(value.revisions) &&
    Object.values(value.revisions).every(isW5Revision)
  );
}
