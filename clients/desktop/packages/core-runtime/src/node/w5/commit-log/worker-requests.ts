import { WorkspaceConfigUnreadableError } from '../file-store';
import {
  w5UnderlyingDiagnostics,
  w5ErrorDiagnostics,
  isW5FilesystemCode,
} from '../error-diagnostics';
import { basename, join, resolve } from 'node:path';
import { readWorkspaceIndex } from '../../workspace/read-formats';
import { captureW5Files } from './capture';
import {
  isW5CaptureRequest,
  isW5CaptureWorkspaceId,
  w5CaptureFileComponents,
  type W5CaptureRequest,
  type W5CaptureResult,
  type W5ConfinedFileReaderSource,
} from './capture-contract';
import { workspaceCreationDiagnosticsSchema } from './reservation-diagnostics';
import {
  applyW5Commit,
  isCleanApplyConflict,
  preflightW5CommitFiles,
  type W5ApplyResult,
  type W5DurabilityPort,
  type W5RecoveryReport,
  type W5ProcessFileLock,
  isTransientUnwrittenApplyFailure,
} from './apply';
import {
  w5ResourceKey,
  type W5CommitLog,
  type W5CommitRequest,
  type W5Resource,
  type W5ReceiptKey,
} from './commit-log';
import {
  W5CommitLogError,
  W5FileWriteRefusedError,
  W5CommitRefusedError,
  W5ProcessFileLockTimeoutError,
} from './errors';
import { isRecord } from './is-record';
import { W5_LAUNCH_HEAL_OPERATIONS } from './apply-evidence';
import { fingerprintW5File } from './fingerprint';
import type {
  W5CommitLogRequest,
  W5CommitLogWorkerData,
  W5CommitLogWorkerError,
  W5CommitOutcome,
  W5RecoveryRetryOutcome,
} from './worker-contract';
import {
  W5CommitLogLanes,
  W5ReadLaneOverloadedError,
  type W5WriteScope,
} from './worker-lanes';

export const MALFORMED_REQUEST_MESSAGE =
  'The W5 commit log request is malformed';
const UNEXPECTED_FAILURE_MESSAGE = 'The W5 commit log call failed unexpectedly';
const CAPTURE_ATTEMPTS = 3;
const DEFAULT_READ_WAIT_MS = 10_000;

class W5CommitLogRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'W5CommitLogRequestError';
  }
}

export function toW5CommitLogWorkerError(
  error: unknown,
): W5CommitLogWorkerError {
  if (error instanceof WorkspaceConfigUnreadableError) {
    const { errorCode } = w5ErrorDiagnostics(error);
    return {
      kind: 'config-unreadable',
      message: new WorkspaceConfigUnreadableError().message,
      ...(isW5FilesystemCode(errorCode) && { errorCode }),
    };
  }
  if (error instanceof W5FileWriteRefusedError)
    return {
      kind: 'fingerprint-conflict',
      path: error.path,
      message: error.message,
    };
  if (error instanceof W5ProcessFileLockTimeoutError)
    return {
      kind: 'process-lock-timeout',
      path: error.path,
      message: error.message,
    };
  if (error instanceof W5CommitRefusedError) {
    return {
      kind: 'refused',
      reason: error.reason,
      message: error.message,
      details: { ...error.details },
    };
  }
  if (error instanceof W5CommitLogError) {
    return {
      kind: 'log',
      code: error.code,
      message: error.message,
      ...w5UnderlyingDiagnostics(error.underlying),
    };
  }
  if (error instanceof W5CommitLogRequestError) {
    return { kind: 'malformed', message: error.message };
  }
  if (error instanceof W5ReadLaneOverloadedError) {
    return { kind: 'overloaded', message: error.message };
  }
  return { kind: 'failed', message: unexpectedFailureMessage(error) };
}

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function identifierField(error: object, field: string): string | undefined {
  const value: unknown = Reflect.get(error, field);
  return typeof value === 'string' && IDENTIFIER.test(value)
    ? value
    : undefined;
}

function unexpectedFailureMessage(error: unknown): string {
  if (typeof error !== 'object' || error === null)
    return UNEXPECTED_FAILURE_MESSAGE;
  const name = identifierField(error, 'name');
  if (name === undefined) return UNEXPECTED_FAILURE_MESSAGE;
  const code = identifierField(error, 'code');
  return `${UNEXPECTED_FAILURE_MESSAGE} (${code === undefined ? name : `${name} ${code}`})`;
}

function isResource(value: unknown): value is W5Resource {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case 'workspaces':
      return true;
    case 'workspace':
    case 'worktrees':
      return typeof value.workspaceId === 'string';
    case 'worktree':
      return (
        typeof value.workspaceId === 'string' &&
        typeof value.worktreeId === 'string'
      );
    default:
      return false;
  }
}

function isReceipt(
  value: unknown,
): value is W5ReceiptKey & { fingerprint: string } {
  return (
    isRecord(value) &&
    typeof value.caller === 'string' &&
    typeof value.operation === 'string' &&
    typeof value.idempotencyKey === 'string' &&
    typeof value.fingerprint === 'string'
  );
}

function isExpectedRevision(value: unknown): boolean {
  return (
    isRecord(value) &&
    isResource(value.resource) &&
    typeof value.revision === 'number' &&
    Number.isSafeInteger(value.revision)
  );
}

function isReservationId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isCommitId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isCommitRequest(value: unknown): value is W5CommitRequest {
  return (
    isRecord(value) &&
    typeof value.operation === 'string' &&
    (value.receipt === undefined || isReceipt(value.receipt)) &&
    (value.expectedRevisions === undefined ||
      (Array.isArray(value.expectedRevisions) &&
        value.expectedRevisions.every(isExpectedRevision))) &&
    (value.reservationId === undefined ||
      typeof value.reservationId === 'string') &&
    'outcome' in value &&
    Array.isArray(value.advance) &&
    value.advance.every(isResource) &&
    Array.isArray(value.files) &&
    value.files.every(
      (file: unknown) =>
        isRecord(file) &&
        typeof file.path === 'string' &&
        (file.contents === null || typeof file.contents === 'string') &&
        (file.previousFingerprint === null ||
          typeof file.previousFingerprint === 'string'),
    )
  );
}

export class W5CommitLogRequestHandler {
  private readonly lanes = new W5CommitLogLanes();

  constructor(
    private readonly log: W5CommitLog,
    private readonly data: W5CommitLogWorkerData,
    private readonly recovery: W5RecoveryReport,
    private readonly durability: W5DurabilityPort,
    private readonly platform: NodeJS.Platform | null,
    private readonly confined?: W5ConfinedFileReaderSource,
    private readonly processLock?: W5ProcessFileLock,
  ) {}

  dispatch(request: W5CommitLogRequest): Promise<unknown> {
    switch (request.method) {
      case 'capture':
        return this.lanes.read(() => this.captureBesideWrites(request));
      case 'revision':
        return this.lanes.read(async () => {
          const [first] = request.args;
          if (isResource(first))
            await this.lanes.settled(w5ResourceKey(first), this.readWaitMs());
          return this.run(request);
        });
      case 'recoveryReport':
        return this.lanes.read(() => this.run(request));
      case 'resolveRecovery':
      case 'retryRecoveryRequiredCommit':
      case 'abandonRecoveryRequiredCommit':
        return this.lanes.exclusive(() => this.run(request));
      default:
        return this.lanes.write(
          () => this.writeScope(request),
          () => this.run(request),
        );
    }
  }

  private readWaitMs(): number {
    return this.data.readWaitMs ?? DEFAULT_READ_WAIT_MS;
  }

  private writeScope(request: W5CommitLogRequest): W5WriteScope {
    const pending = this.log.listPendingCommits();
    const files = new Set(
      pending.flatMap((commit) =>
        commit.files.map((file) => resolve(file.path)),
      ),
    );
    const [first] = request.args;
    const commit =
      request.method === 'commit' && isCommitRequest(first) ? first : undefined;
    for (const file of commit?.files ?? []) files.add(resolve(file.path));
    return {
      files,
      advances:
        pending.length > 0
          ? 'any'
          : new Set((commit?.advance ?? []).map(w5ResourceKey)),
    };
  }

  private async captureBesideWrites(
    request: W5CommitLogRequest,
  ): Promise<W5CaptureResult> {
    const [first] = request.args;
    if (request.args.length !== 1 || !isW5CaptureRequest(first))
      throw malformed();
    for (let attempt = 0; attempt < CAPTURE_ATTEMPTS; attempt += 1) {
      const captured = await this.lanes.observe(async (overlap) => {
        const result = await this.capture(first);
        const root = resolve(this.data.root);
        const consistent =
          !result.log.files.some((row) => row.state === 'committed') &&
          !overlap.advanced(Object.keys(result.log.revisions)) &&
          !overlap.touched(
            result.files.map((image) =>
              join(root, ...w5CaptureFileComponents(image)),
            ),
          );
        return { result, consistent };
      });
      if (captured.consistent) return captured.result;
    }
    return this.lanes.whileWritesIdle(
      () => this.capture(first),
      this.readWaitMs(),
    );
  }

  private capture(request: W5CaptureRequest): Promise<W5CaptureResult> {
    return captureW5Files(
      this.log,
      this.data.root,
      request,
      this.platform,
      this.confined,
      this.data.captureRoot,
    );
  }

  async run(request: W5CommitLogRequest): Promise<unknown> {
    const [first] = request.args;
    switch (request.method) {
      case 'recoveryReport': {
        const reservations = this.log.listReservations();
        return {
          ...this.recovery,
          ...(reservations.length ? { reservations } : {}),
        };
      }
      case 'capture':
        if (request.args.length !== 1 || !isW5CaptureRequest(first))
          throw malformed();
        return this.capture(first);
      case 'snapshot':
        return this.log.snapshot();
      case 'revision':
        if (!isResource(first)) throw malformed();
        return this.log.revision(first);
      case 'lookupReceipt':
        if (!isReceipt(first)) throw malformed();
        return this.lockPending([], async () => {
          await this.finishPendingCommits();
          return this.log.lookupReceipt(first, first.fingerprint);
        });
      case 'reserve': {
        if (
          !isRecord(first) ||
          typeof first.reservationId !== 'string' ||
          typeof first.operation !== 'string' ||
          (first.receipt !== undefined &&
            (!isReceipt(first.receipt) ||
              first.operation !== first.receipt.operation))
        )
          throw malformed();
        const { reservationId, operation, receipt } = first;
        const workspaceIdentity = first.workspaceIdentity;
        const expectedRecords = first.expectedWorkspaceRecords;
        if (
          expectedRecords !== undefined &&
          (workspaceIdentity === undefined ||
            !isRecord(expectedRecords) ||
            ![expectedRecords.manifest, expectedRecords.worktrees].every(
              (value) =>
                value === null ||
                (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)),
            ) ||
            Object.keys(expectedRecords).some(
              (key) => key !== 'manifest' && key !== 'worktrees',
            ))
        )
          throw malformed();
        if (workspaceIdentity !== undefined) {
          if (!isW5CaptureWorkspaceId(workspaceIdentity)) throw malformed();
          await this.lockPending([], async () => {
            await this.finishPendingCommits();
            const captured = await captureW5Files(
              this.log,
              this.data.root,
              {
                files: [
                  { kind: 'index' },
                  { kind: 'manifest', workspaceId: workspaceIdentity },
                  { kind: 'worktrees', workspaceId: workspaceIdentity },
                ],
                discoverWorkspaces: false,
              },
              this.platform,
              this.confined,
              this.data.captureRoot,
            );
            const image = captured.files.find((file) => file.kind === 'index');
            const index = readWorkspaceIndex(
              image?.state === 'present'
                ? {
                    state: 'present',
                    raw: Buffer.from(image.base64, 'base64').toString('utf8'),
                  }
                : {
                    state: image?.state === 'absent' ? 'absent' : 'unreadable',
                  },
              () => undefined,
            );
            if (index.authority !== 'ok' && index.authority !== 'absent')
              throw new W5CommitRefusedError(
                'invalid-state',
                'The workspace index cannot prove identity availability.',
              );
            if (captured.files.some((file) => file.state === 'unreadable'))
              throw new W5CommitRefusedError(
                'invalid-state',
                'The workspace records cannot prove identity availability.',
              );
            if (
              index.entries.some(
                (entry) =>
                  entry.id.toLowerCase() === workspaceIdentity.toLowerCase(),
              ) ||
              captured.files.some((file) => {
                if (file.kind !== 'manifest' && file.kind !== 'worktrees')
                  return false;
                const expected = isRecord(expectedRecords)
                  ? expectedRecords[file.kind]
                  : null;
                return (
                  file.state === 'unreadable' ||
                  fingerprintW5File(
                    file.state === 'present'
                      ? Buffer.from(file.base64, 'base64').toString('utf8')
                      : null,
                  ) !== expected
                );
              })
            )
              throw new W5CommitRefusedError(
                'identity-conflict',
                'This workspace identity is already occupied.',
              );
            this.log.reserve({
              reservationId,
              operation,
              receipt,
              diagnostics: first.diagnostics ?? null,
              workspaceIdentity,
            });
          });
          return null;
        }
        this.log.reserve({
          reservationId: first.reservationId,
          operation: first.operation,
          receipt: first.receipt,
          diagnostics: first.diagnostics ?? null,
        });
        return null;
      }
      case 'updateReservationDiagnostics': {
        const diagnostics = workspaceCreationDiagnosticsSchema.safeParse(
          request.args[1],
        );
        if (typeof first !== 'string' || !diagnostics.success)
          throw malformed();
        this.log.updateReservationDiagnostics(first, diagnostics.data);
        return null;
      }
      case 'releaseReservation':
        if (typeof first !== 'string') throw malformed();
        this.log.releaseReservation(first);
        return null;
      case 'markReservationRecoveryRequired': {
        const diagnostics = request.args[1];
        if (
          typeof first !== 'string' ||
          !isRecord(diagnostics) ||
          typeof diagnostics.operation !== 'string' ||
          typeof diagnostics.errorName !== 'string' ||
          !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(diagnostics.errorName) ||
          (diagnostics.errorCode !== undefined &&
            (typeof diagnostics.errorCode !== 'string' ||
              !/^[A-Z][A-Z0-9_]{0,63}$/.test(diagnostics.errorCode)))
        )
          throw malformed();
        this.log.markReservationRecoveryRequired(first, {
          operation: diagnostics.operation,
          errorName: diagnostics.errorName,
          ...(diagnostics.errorCode === undefined
            ? {}
            : { errorCode: diagnostics.errorCode }),
        });
        return null;
      }
      case 'commit':
        if (!isCommitRequest(first)) throw malformed();
        return this.lockPending(
          first.files.map((file) => file.path),
          () => this.commit(first),
        );
      case 'resolveRecovery':
      case 'retryRecoveryRequiredCommit':
      case 'abandonRecoveryRequiredCommit':
        return this.recover(request.method, request.args);
    }
  }

  private async recover(
    method:
      | 'resolveRecovery'
      | 'retryRecoveryRequiredCommit'
      | 'abandonRecoveryRequiredCommit',
    args: readonly unknown[],
  ): Promise<W5RecoveryRetryOutcome | null> {
    const [id] = args;
    if (args.length !== 1) throw malformed();
    if (method === 'resolveRecovery') {
      if (!isReservationId(id)) throw malformed();
      this.log.resolveRecovery(id);
      return null;
    }
    if (!isCommitId(id)) throw malformed();
    if (method === 'retryRecoveryRequiredCommit')
      return this.lockPending(this.log.recoveryCommitPaths(id), () =>
        this.retryRecoveryRequiredCommit(id),
      );
    this.log.abandonRecoveryRequiredCommit(id);
    return null;
  }

  private async retryRecoveryRequiredCommit(
    commitId: number,
  ): Promise<W5RecoveryRetryOutcome> {
    await this.finishPendingCommits();
    this.log.retryRecoveryRequiredCommit(commitId);
    const pending = this.log
      .listPendingCommits()
      .find((commit) => commit.commitId === commitId);
    if (!pending) throw new Error(UNEXPECTED_FAILURE_MESSAGE);
    const applied = await applyW5Commit(this.log, pending, {
      root: this.data.root,
      durability: this.durability,
    });
    return applied.status === 'applied'
      ? { status: 'applied', commitId }
      : { status: 'recovery-required', commitId, apply: applied };
  }

  private async commit(request: W5CommitRequest): Promise<W5CommitOutcome> {
    await this.finishPendingCommits();
    if (
      this.processLock &&
      request.files.some(
        (file) => basename(file.path).toLowerCase() === 'worktrees.json',
      )
    ) {
      const lookup = request.receipt
        ? this.log.lookupReceipt(request.receipt, request.receipt.fingerprint)
        : undefined;
      if (
        !lookup ||
        lookup.status === 'none' ||
        (lookup.status === 'in-progress' &&
          lookup.reservationId === request.reservationId)
      ) {
        this.log.refuseInadmissibleCommit(request);
        await preflightW5CommitFiles(request.files, this.data.root);
      }
    }
    const result = this.log.commit(request);
    if (result.status === 'replayed' || result.status === 'replay-expired')
      return result;
    const pending = this.log
      .listPendingCommits()
      .find((commit) => commit.commitId === result.commitId);
    if (!pending) throw new Error(UNEXPECTED_FAILURE_MESSAGE);
    const applied = await applyW5Commit(this.log, pending, {
      root: this.data.root,
      durability: this.durability,
    });
    this.keepTransientFailurePending(result.commitId, applied);
    if (
      isCleanApplyConflict(applied) &&
      request.receipt === undefined &&
      request.reservationId === undefined
    ) {
      this.log.abandonRecoveryRequiredCommit(result.commitId);
      return {
        status: 'conflict',
        commitId: result.commitId,
        revisions: result.revisions,
        conflicts: applied.conflicts,
      };
    }
    return applied.status === 'applied'
      ? {
          status: 'applied',
          commitId: result.commitId,
          revisions: result.revisions,
        }
      : {
          status: 'recovery-required',
          commitId: result.commitId,
          revisions: result.revisions,
          apply: applied,
        };
  }

  private lockPending<T>(
    paths: readonly string[],
    work: () => Promise<T>,
  ): Promise<T> {
    const pending = this.log
      .listPendingCommits()
      .flatMap((commit) => commit.files.map((file) => file.path));
    return this.processLock
      ? this.processLock([...paths, ...pending], work)
      : work();
  }

  private async finishPendingCommits(): Promise<void> {
    for (const pending of this.log.listPendingCommits()) {
      const applied = await applyW5Commit(this.log, pending, {
        root: this.data.root,
        durability: this.durability,
      });
      this.keepTransientFailurePending(pending.commitId, applied);
    }
  }

  private keepTransientFailurePending(
    commitId: number,
    applied: W5ApplyResult,
  ): void {
    if (!isTransientUnwrittenApplyFailure(applied)) return;
    const row = this.log
      .listRecoveryRequiredCommits()
      .find((entry) => entry.commitId === commitId);
    if (
      row &&
      !row.hasReceipt &&
      W5_LAUNCH_HEAL_OPERATIONS.includes(row.operation)
    )
      this.log.retryRecoveryRequiredCommit(commitId);
  }
}

function malformed(): W5CommitLogRequestError {
  return new W5CommitLogRequestError(MALFORMED_REQUEST_MESSAGE);
}
