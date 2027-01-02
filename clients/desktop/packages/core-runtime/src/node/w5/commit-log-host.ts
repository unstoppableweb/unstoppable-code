import type { CanopyDataFolderEvidence } from '@canopy/core-transport';
import { WorkspaceConfigUnreadableError } from './file-store';
import { w5UnderlyingFromDiagnostics } from './error-diagnostics';
import {
  dirname,
  isAbsolute,
  relative,
  resolve as resolvePath,
  sep,
} from 'node:path';
import { Worker } from 'node:worker_threads';
import type {
  W5BackupPosition,
  W5CommitRequest,
  W5ReceiptLookup,
  W5ReservationFailureDiagnostics,
  W5Resource,
} from './commit-log/commit-log';
import {
  W5CommitLogError,
  W5CommitRefusedError,
  W5ProcessFileLockTimeoutError,
  W5FileWriteRefusedError,
} from './commit-log/errors';
import type { WorkspaceCreationDiagnostics } from './commit-log/reservation-diagnostics';
import { W5ServiceHistoryError } from './service-history';
import {
  isW5CaptureRequest,
  isW5CaptureResult,
  freezeW5Capture,
  type W5CaptureRequest,
  type W5CaptureResult,
  isW5CommitLogResponse,
  isW5CommitLogStartupMessage,
  isW5CommitOutcome,
  isW5RecoveryReport,
  isW5RecoveryRetryOutcome,
  isW5Revision,
  isW5ReceiptLookup,
  isW5BackupPosition,
  type W5CommitLogMethod,
  type W5CommitLogRequest,
  type W5CommitLogHostWorkerData,
  type W5CommitLogWorkerError,
  type W5CommitOutcome,
  type W5HostRecoveryReport,
  type W5RecoveryRetryOutcome,
  type W5StartupStep,
  w5ClockMs,
} from './commit-log/worker-contract';
import type {
  W5CommitLogHostPort,
  W5CaptureOptions,
} from './commit-log-file-store';

const WORKER_NAME = 'w5-commit-log';
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_QUEUED_READ_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_QUEUED_CALLS = 256;
const DEFAULT_READ_CONCURRENCY = 8;
const READ_METHODS: ReadonlySet<W5CommitLogMethod> = new Set([
  'capture',
  'revision',
  'recoveryReport',
]);
const EXCLUSIVE_METHODS: ReadonlySet<W5CommitLogMethod> = new Set([
  'resolveRecovery',
  'retryRecoveryRequiredCommit',
  'abandonRecoveryRequiredCommit',
]);
const DEFAULT_WORKER_EXIT_WAIT_MS = 2_000;
const SLOW_STARTUP_MS = 2_000;

export interface W5CommitLogHostOptions {
  dbPath: string;
  root: string;
  dataRoot?: string;
  healCleanConflictOperations?: readonly string[];
  confinementAddon?: string | undefined;
  workerEntry: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  queuedReadTimeoutMs?: number;
  warn?: (message: string, context: Record<string, unknown>) => void;
  shutdownTimeoutMs?: number;
  maxQueuedCalls?: number;
  maxQueuedReads?: number;
  readConcurrency?: number;
  workerExitWaitMs?: number;
  admission?: () => Promise<void>;
  requestAdmission?: (request: W5CommitLogRequest) => Promise<void>;
  snapshotOnly?: true;
}

export type W5CommitLogHostFailure =
  | 'unavailable'
  | 'outcome-unknown'
  | 'malformed';

export class W5CommitLogHostError extends Error {
  constructor(
    readonly reason: W5CommitLogHostFailure,
    message: string,
    readonly unavailableCause?:
      | 'queue-full'
      | 'queued-wait'
      | 'no-ready-worker',
  ) {
    super(message);
    this.name = 'W5CommitLogHostError';
  }
}

export class W5DataFolderRefusedError extends W5CommitLogHostError {
  constructor(
    readonly evidence: CanopyDataFolderEvidence,
    message = `The W5 commit log is not admitted in this process (data folder evidence: ${evidence})`,
  ) {
    super('unavailable', message);
  }
}

export class W5CommitLogStartupTimeoutError extends W5CommitLogHostError {
  constructor(
    readonly step: W5StartupStep,
    message = 'The W5 commit log did not start',
  ) {
    super('unavailable', message);
  }
}

type W5CommitLogCallError =
  | WorkspaceConfigUnreadableError
  | W5CommitLogError
  | W5ProcessFileLockTimeoutError
  | W5FileWriteRefusedError
  | W5CommitRefusedError
  | W5CommitLogHostError;

function toCallError(error: W5CommitLogWorkerError): W5CommitLogCallError {
  switch (error.kind) {
    case 'fingerprint-conflict':
      return new W5FileWriteRefusedError(error.path);
    case 'process-lock-timeout':
      return new W5ProcessFileLockTimeoutError(error.path);
    case 'config-unreadable':
      return new WorkspaceConfigUnreadableError(
        error.errorCode === undefined ? undefined : { code: error.errorCode },
      );
    case 'log':
      return new W5CommitLogError(
        error.code,
        error.message,
        w5UnderlyingFromDiagnostics(error),
      );
    case 'refused':
      return new W5CommitRefusedError(
        error.reason,
        error.message,
        error.details,
      );
    case 'malformed':
      return new W5CommitLogHostError('malformed', error.message);
    case 'failed':
      return new W5CommitLogHostError('outcome-unknown', error.message);
    case 'overloaded':
      return new W5CommitLogHostError(
        'unavailable',
        error.message,
        'queued-wait',
      );
  }
}

function unavailable(message: string): W5CommitLogHostError {
  return new W5CommitLogHostError('unavailable', message);
}

function outcomeUnknown(message: string): W5CommitLogHostError {
  return new W5CommitLogHostError('outcome-unknown', message);
}

function unexpectedResult(): W5CommitLogHostError {
  return outcomeUnknown('The W5 commit log sent an unexpected result');
}

function positiveOption(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive number`);
  }
  return value;
}

async function isAdmitted(admission: () => Promise<void>): Promise<boolean> {
  try {
    await admission();
    return true;
  } catch {
    return false;
  }
}

async function admissionRefusal(
  admission: () => Promise<void>,
): Promise<W5CommitLogHostError | undefined> {
  try {
    await admission();
    return undefined;
  } catch (error) {
    if (error instanceof W5ServiceHistoryError) {
      if (error.reason === 'scope-mismatch')
        return new W5DataFolderRefusedError('scope_mismatch');
      if (error.reason === 'invalid-evidence')
        return new W5DataFolderRefusedError('invalid_evidence');
    }
    return unavailable('The W5 commit log is not admitted in this process');
  }
}

async function waitAtMost(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isInside(folder: string, dataRoot: string): boolean {
  const path = relative(resolvePath(dataRoot), resolvePath(folder));
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function dataRootOption(
  options: W5CommitLogHostOptions,
): { dataRoot: string } | undefined {
  const { dataRoot } = options;
  if (dataRoot === undefined) return undefined;
  if (
    !isInside(options.root, dataRoot) ||
    !isInside(dirname(options.dbPath), dataRoot)
  ) {
    throw new RangeError('dataRoot must hold root and dbPath');
  }
  return { dataRoot };
}

function readWaitBound(options: W5CommitLogHostOptions): number {
  const request = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const queued = options.queuedReadTimeoutMs ?? DEFAULT_QUEUED_READ_TIMEOUT_MS;
  return Math.max(1, Math.min(queued, request / 2));
}

interface PendingCall {
  readonly request: W5CommitLogRequest;
  readonly lane: 'read' | 'write';
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: W5CommitLogCallError) => void;
  reanchored: boolean;
  readonly readySession: WorkerSession | undefined;
  queuedTimer: ReturnType<typeof setTimeout> | undefined;
  queuedDeadline: number | undefined;
}

interface StartedStep {
  readonly step: W5StartupStep;
  readonly atMs: number;
}

interface StartupTimes {
  readonly step: W5StartupStep;
  readonly stepMs: number;
  readonly elapsedMs: number;
  readonly finishedMs: Partial<Record<W5StartupStep, number>>;
}

function startupTimes(steps: readonly StartedStep[]): StartupTimes {
  const now = w5ClockMs();
  const running = steps[steps.length - 1];
  const finishedMs: Partial<Record<W5StartupStep, number>> = {};
  steps.slice(1).forEach((next, index) => {
    const { step, atMs } = steps[index];
    finishedMs[step] = Math.max(0, Math.round(next.atMs - atMs));
  });
  return {
    step: running.step,
    stepMs: Math.max(0, Math.round(now - running.atMs)),
    elapsedMs: Math.round(now - steps[0].atMs),
    finishedMs,
  };
}

interface WorkerSession {
  readonly worker: Worker;
  readonly startup: StartedStep[];
  readonly number: number;
  ready: boolean;
  anchored: boolean;
  write: PendingCall | undefined;
  readonly reads: Map<number, PendingCall>;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly idleWaiters: Array<() => void>;
}

export class W5CommitLogHost implements W5CommitLogHostPort {
  private readonly workerData: W5CommitLogHostWorkerData;
  private readonly workerEntry: string;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly queuedReadTimeoutMs: number;
  private readonly warn: (
    message: string,
    context: Record<string, unknown>,
  ) => void;
  private readonly shutdownTimeoutMs: number;
  private readonly maxQueuedCalls: number;
  private readonly maxQueuedReads: number;
  private readonly readConcurrency: number;
  private readonly workerExitWaitMs: number;
  private exitWaitStartedAt: number | undefined;
  private readonly admission: (() => Promise<void>) | undefined;
  private readonly requestAdmission:
    | ((request: W5CommitLogRequest) => Promise<void>)
    | undefined;
  private checkingRequest = false;
  private readonly snapshotOnly: boolean;
  private readonly writeQueue: PendingCall[] = [];
  private readonly readQueue: PendingCall[] = [];
  private readonly runningWorkers = new Set<Worker>();
  private session: WorkerSession | undefined;
  private anchoredCaptureRoot: string | undefined;
  private launching = false;
  private closing = false;
  private shutdownPromise: Promise<void> | undefined;
  private nextRequestId = 0;
  private started = 0;
  private recovered = 0;
  private readonly exitListeners = new Set<() => void>();

  constructor(options: W5CommitLogHostOptions) {
    this.workerData = {
      dbPath: options.dbPath,
      root: options.root,
      readWaitMs: readWaitBound(options),
      ...dataRootOption(options),
      ...(options.healCleanConflictOperations !== undefined && {
        healCleanConflictOperations: options.healCleanConflictOperations,
      }),
      ...(options.confinementAddon !== undefined && {
        confinementAddon: options.confinementAddon,
      }),
    };
    this.workerEntry = options.workerEntry;
    this.startupTimeoutMs = positiveOption(
      options.startupTimeoutMs,
      DEFAULT_STARTUP_TIMEOUT_MS,
      'startupTimeoutMs',
    );
    this.requestTimeoutMs = positiveOption(
      options.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
      'requestTimeoutMs',
    );
    this.queuedReadTimeoutMs = positiveOption(
      options.queuedReadTimeoutMs,
      DEFAULT_QUEUED_READ_TIMEOUT_MS,
      'queuedReadTimeoutMs',
    );
    this.warn =
      options.warn ??
      ((message, context): void => {
        process.stderr.write(`${message} ${JSON.stringify(context)}\n`);
      });
    this.shutdownTimeoutMs = positiveOption(
      options.shutdownTimeoutMs,
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
      'shutdownTimeoutMs',
    );
    this.maxQueuedCalls = positiveOption(
      options.maxQueuedCalls,
      DEFAULT_MAX_QUEUED_CALLS,
      'maxQueuedCalls',
    );
    this.maxQueuedReads = positiveOption(
      options.maxQueuedReads,
      this.maxQueuedCalls,
      'maxQueuedReads',
    );
    this.readConcurrency = positiveOption(
      options.readConcurrency,
      DEFAULT_READ_CONCURRENCY,
      'readConcurrency',
    );
    this.workerExitWaitMs = positiveOption(
      options.workerExitWaitMs,
      DEFAULT_WORKER_EXIT_WAIT_MS,
      'workerExitWaitMs',
    );
    this.admission = options.admission;
    this.requestAdmission = options.requestAdmission;
    this.snapshotOnly = options.snapshotOnly === true;
  }

  get runningWorkerCount(): number {
    return this.runningWorkers.size;
  }

  get root(): string {
    return this.workerData.root;
  }

  get captureRoot(): string | undefined {
    return this.anchoredCaptureRoot;
  }

  get workersStarted(): number {
    return this.started;
  }

  get recoveredWorker(): number {
    return this.recovered;
  }

  onWorkerExit(listener: () => void): () => void {
    this.exitListeners.add(listener);
    return (): void => {
      this.exitListeners.delete(listener);
    };
  }

  async recoveryReport(): Promise<W5HostRecoveryReport> {
    const result = await this.call('recoveryReport', []);
    if (!isW5RecoveryReport(result)) throw unexpectedResult();
    return result;
  }

  async commit(request: W5CommitRequest): Promise<W5CommitOutcome> {
    const result = await this.call('commit', [request]);
    if (!isW5CommitOutcome(result)) throw unexpectedResult();
    return result;
  }

  async lookupReceipt(
    receipt: NonNullable<W5CommitRequest['receipt']>,
  ): Promise<W5ReceiptLookup> {
    const result = await this.call('lookupReceipt', [receipt]);
    if (!isW5ReceiptLookup(result)) throw unexpectedResult();
    return result;
  }

  async reserve(input: {
    workspaceIdentity?: string;
    expectedWorkspaceRecords?: {
      manifest: string | null;
      worktrees: string | null;
    };
    reservationId: string;
    operation: string;
    receipt?: NonNullable<W5CommitRequest['receipt']>;
    diagnostics?: unknown;
  }): Promise<void> {
    const result = await this.call('reserve', [input]);
    if (result !== null) throw unexpectedResult();
  }

  async updateReservationDiagnostics(
    reservationId: string,
    diagnostics: WorkspaceCreationDiagnostics,
  ): Promise<void> {
    const result = await this.call('updateReservationDiagnostics', [
      reservationId,
      diagnostics,
    ]);
    if (result !== null) throw unexpectedResult();
  }

  async releaseReservation(reservationId: string): Promise<void> {
    const result = await this.call('releaseReservation', [reservationId]);
    if (result !== null) throw unexpectedResult();
  }

  async markReservationRecoveryRequired(
    reservationId: string,
    diagnostics: W5ReservationFailureDiagnostics,
  ): Promise<void> {
    const result = await this.call('markReservationRecoveryRequired', [
      reservationId,
      diagnostics,
    ]);
    if (result !== null) throw unexpectedResult();
  }

  async revision(resource: W5Resource): Promise<number> {
    const result = await this.call('revision', [resource]);
    if (!isW5Revision(result)) throw unexpectedResult();
    return result;
  }

  async snapshot(): Promise<W5BackupPosition> {
    const result = await this.call('snapshot', []);
    if (!isW5BackupPosition(result)) throw unexpectedResult();
    return { ...result, revisions: { ...result.revisions } };
  }

  async capture(
    request: W5CaptureRequest,
    _signal?: AbortSignal,
    options?: W5CaptureOptions,
  ): Promise<W5CaptureResult> {
    if (!isW5CaptureRequest(request))
      throw new W5CommitLogHostError(
        'malformed',
        'The W5 capture request is malformed',
      );
    const result = await this.call(
      'capture',
      [
        {
          files: request.files.map((file) => ({ ...file })),
          discoverWorkspaces: request.discoverWorkspaces,
        },
      ],
      options,
    );
    if (!isW5CaptureResult(result)) throw unexpectedResult();
    return freezeW5Capture(result);
  }

  async resolveRecovery(reservationId: string): Promise<void> {
    const result = await this.call('resolveRecovery', [reservationId]);
    if (result !== null) throw unexpectedResult();
  }

  async retryRecoveryRequiredCommit(
    commitId: number,
  ): Promise<W5RecoveryRetryOutcome> {
    const result = await this.call('retryRecoveryRequiredCommit', [commitId]);
    if (!isW5RecoveryRetryOutcome(result) || result.commitId !== commitId)
      throw unexpectedResult();
    return result;
  }

  async abandonRecoveryRequiredCommit(commitId: number): Promise<void> {
    const result = await this.call('abandonRecoveryRequiredCommit', [commitId]);
    if (result !== null) throw unexpectedResult();
  }

  shutdown(exitDeadline?: number): Promise<void> {
    if (!this.shutdownPromise) {
      this.closing = true;
      this.shutdownPromise = this.stop();
    }
    if (exitDeadline === undefined) return this.shutdownPromise;
    return this.shutdownPromise.then(async () => {
      if (this.runningWorkers.size === 0) return;
      const remaining = exitDeadline - performance.now();
      if (remaining > 0) await this.waitForWorkerExits(remaining);
      if (this.runningWorkers.size > 0) this.reportSlowExit('still running');
    });
  }

  private reportSlowExit(state: 'exited' | 'still running'): void {
    if (this.exitWaitStartedAt === undefined) return;
    const elapsedMs = Math.round(performance.now() - this.exitWaitStartedAt);
    if (state === 'exited' && elapsedMs < this.workerExitWaitMs) return;
    try {
      this.warn('W5 commit log worker exit delayed', {
        state,
        elapsedMs,
        workerNumber: this.started,
      });
    } catch {}
  }

  private call(
    method: W5CommitLogMethod,
    args: readonly unknown[],
    options?: W5CaptureOptions,
  ): Promise<unknown> {
    const readySession = options?.launch === 'never' ? this.session : undefined;
    if (options?.launch === 'never' && !readySession?.ready)
      return Promise.reject(
        new W5CommitLogHostError(
          'unavailable',
          'No ready W5 commit-log worker',
          'no-ready-worker',
        ),
      );
    if (this.snapshotOnly && method !== 'snapshot')
      return Promise.reject(
        unavailable('The W5 backup host permits snapshots only'),
      );
    if (this.closing) {
      return Promise.reject(unavailable('The W5 commit log is shut down'));
    }
    const lane =
      READ_METHODS.has(method) && !this.requestAdmission ? 'read' : 'write';
    const queue = lane === 'read' ? this.readQueue : this.writeQueue;
    if (
      queue.length >=
      (lane === 'read' ? this.maxQueuedReads : this.maxQueuedCalls)
    ) {
      return Promise.reject(
        new W5CommitLogHostError(
          'unavailable',
          'The W5 commit log is busy',
          'queue-full',
        ),
      );
    }
    this.nextRequestId += 1;
    const request: W5CommitLogRequest = {
      id: this.nextRequestId,
      method,
      args,
    };
    return new Promise<unknown>((resolve, reject) => {
      const call: PendingCall = {
        request,
        lane,
        timer: undefined,
        resolve,
        reject,
        reanchored: false,
        readySession,
        queuedTimer: undefined,
        queuedDeadline: undefined,
      };
      queue.push(call);
      this.armQueuedRead(call);
      this.pump();
    });
  }

  private armQueuedRead(call: PendingCall): void {
    const method = call.request.method;
    if (!READ_METHODS.has(method)) return;
    call.queuedDeadline = performance.now() + this.queuedReadTimeoutMs;
    call.queuedTimer = setTimeout(
      (): void => this.expireQueuedRead(call),
      this.queuedReadTimeoutMs,
    );
    call.queuedTimer.unref();
  }

  private expireQueuedRead(call: PendingCall): void {
    const queue = call.lane === 'read' ? this.readQueue : this.writeQueue;
    const index = queue.indexOf(call);
    if (index === -1) return;
    queue.splice(index, 1);
    this.clearQueuedTimer(call);
    call.reject(
      new W5CommitLogHostError(
        'unavailable',
        `The W5 commit log ${call.request.method} exceeded its queued wait; the call was not sent`,
        'queued-wait',
      ),
    );
  }

  private clearQueuedTimer(call: PendingCall): void {
    if (call.queuedTimer) clearTimeout(call.queuedTimer);
    call.queuedTimer = undefined;
  }

  private get queuedCalls(): number {
    return this.writeQueue.length + this.readQueue.length;
  }

  private async stop(): Promise<void> {
    this.rejectQueued(unavailable('The W5 commit log is shutting down'));
    const session = this.session;
    if (session) {
      if (!isIdle(session)) {
        await waitAtMost(this.whenIdle(session), this.shutdownTimeoutMs);
      }
      this.fail(
        session,
        outcomeUnknown('The W5 commit log shut down before it answered'),
      );
    }
    if (this.runningWorkers.size === 0) return;
    this.exitWaitStartedAt = performance.now();
    await this.waitForWorkerExits();
    if (this.runningWorkers.size > 0) this.reportSlowExit('still running');
  }

  private pump(): void {
    if (this.checkingRequest || this.closing || this.queuedCalls === 0) return;
    this.rejectStrandedPinnedCalls();
    if (this.queuedCalls === 0) return;
    const session = this.session;
    if (!session) {
      if (!this.launching) void this.launch();
      return;
    }
    if (!session.ready) return;
    this.pumpWrites(session);
    if (this.session === session && !this.checkingRequest)
      this.pumpReads(session);
  }

  private rejectStrandedPinnedCalls(): void {
    const session = this.session;
    for (const queue of [this.writeQueue, this.readQueue]) {
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        const call = queue[index];
        if (
          !call.readySession ||
          (call.readySession === session && session.ready)
        )
          continue;
        queue.splice(index, 1);
        this.rejectPinnedCall(call, 'No ready W5 commit-log worker');
      }
    }
  }

  private rejectPinnedCall(call: PendingCall, message: string): void {
    this.clearQueuedTimer(call);
    call.reject(
      new W5CommitLogHostError('unavailable', message, 'no-ready-worker'),
    );
  }

  private pumpWrites(session: WorkerSession): void {
    while (!this.closing && this.session === session && !session.write) {
      const next = this.writeQueue[0];
      if (!next) return;
      if (
        next.queuedDeadline !== undefined &&
        performance.now() >= next.queuedDeadline
      ) {
        this.expireQueuedRead(next);
        continue;
      }
      if (EXCLUSIVE_METHODS.has(next.request.method) && session.reads.size > 0)
        return;
      if (this.needsAnchor(session, next)) {
        if (next.readySession) {
          this.writeQueue.shift();
          this.rejectPinnedCall(
            next,
            'The ready worker has no anchored capture root',
          );
          continue;
        }
        if (!isIdle(session)) return;
        next.reanchored = true;
        this.replaceIdle(session);
        this.pump();
        return;
      }
      if (this.requestAdmission) {
        void this.admitRequest(session, next, this.requestAdmission);
        return;
      }
      this.writeQueue.shift();
      this.send(session, next);
    }
  }

  private pumpReads(session: WorkerSession): void {
    const exclusive = (call: PendingCall | undefined): boolean =>
      call !== undefined && EXCLUSIVE_METHODS.has(call.request.method);
    while (
      !this.closing &&
      this.session === session &&
      session.reads.size < this.readConcurrency &&
      !exclusive(session.write) &&
      !exclusive(this.writeQueue[0])
    ) {
      const next = this.readQueue[0];
      if (!next) return;
      if (
        next.queuedDeadline !== undefined &&
        performance.now() >= next.queuedDeadline
      ) {
        this.expireQueuedRead(next);
        continue;
      }
      if (this.needsAnchor(session, next)) {
        if (next.readySession) {
          this.readQueue.shift();
          this.rejectPinnedCall(
            next,
            'The ready worker has no anchored capture root',
          );
          continue;
        }
        if (!isIdle(session)) return;
        next.reanchored = true;
        this.replaceIdle(session);
        this.pump();
        return;
      }
      this.readQueue.shift();
      this.send(session, next);
    }
  }

  private async admitRequest(
    session: WorkerSession,
    call: PendingCall,
    admission: (request: W5CommitLogRequest) => Promise<void>,
  ): Promise<void> {
    this.checkingRequest = true;
    try {
      const admitted = await isAdmitted(() => admission(call.request));
      if (
        this.closing ||
        this.session !== session ||
        this.writeQueue[0] !== call
      )
        return;
      if (
        call.queuedDeadline !== undefined &&
        performance.now() >= call.queuedDeadline
      ) {
        this.expireQueuedRead(call);
        return;
      }
      this.writeQueue.shift();
      if (admitted) this.send(session, call);
      else {
        this.clearQueuedTimer(call);
        call.reject(unavailable('The W5 request is not admitted'));
      }
    } finally {
      this.checkingRequest = false;
      this.pump();
    }
  }

  private needsAnchor(session: WorkerSession, call: PendingCall): boolean {
    return (
      call.request.method === 'capture' &&
      !call.reanchored &&
      !session.anchored &&
      this.anchoredCaptureRoot === undefined
    );
  }

  private replaceIdle(session: WorkerSession): void {
    this.session = undefined;
    this.clearTimer(session);
    void session.worker.terminate().catch((): undefined => undefined);
  }

  private async launch(): Promise<void> {
    let refusal: W5CommitLogHostError | undefined;
    this.launching = true;
    try {
      if (this.runningWorkers.size > 0) await this.waitForWorkerExits();
      if (this.admission) refusal = await admissionRefusal(this.admission);
    } finally {
      this.launching = false;
    }
    if (this.closing || this.session || this.queuedCalls === 0) return;
    if (refusal) {
      this.rejectQueued(refusal);
      return;
    }
    if (this.runningWorkers.size > 0) {
      this.rejectQueued(
        unavailable('The previous W5 commit log worker has not stopped yet'),
      );
      return;
    }
    this.start();
    this.pump();
  }

  private start(): void {
    let worker: Worker;
    const createdAtMs = w5ClockMs();
    this.started += 1;
    try {
      worker = new Worker(this.workerEntry, {
        workerData: {
          ...this.workerData,
          ...(this.anchoredCaptureRoot !== undefined && {
            captureRoot: this.anchoredCaptureRoot,
          }),
        } satisfies W5CommitLogHostWorkerData,
        name: WORKER_NAME,
      });
    } catch {
      this.rejectQueued(unavailable('The W5 commit log could not start'));
      return;
    }
    worker.unref();
    const session: WorkerSession = {
      worker,
      startup: [{ step: 'start_thread', atMs: createdAtMs }],
      number: this.started,
      ready: false,
      anchored: false,
      write: undefined,
      reads: new Map(),
      timer: undefined,
      idleWaiters: [],
    };
    this.session = session;
    this.runningWorkers.add(worker);
    worker.on('online', (): void => {
      if (session.startup.length === 1)
        session.startup.push({ step: 'load_code', atMs: w5ClockMs() });
    });
    worker.on('message', (message: unknown): void =>
      this.receive(session, message),
    );
    worker.on('messageerror', (): void =>
      this.fail(
        session,
        outcomeUnknown('The W5 commit log sent an unreadable message'),
      ),
    );
    worker.on('error', (): void =>
      this.fail(session, outcomeUnknown('The W5 commit log stopped')),
    );
    worker.on('exit', (): void => {
      this.runningWorkers.delete(worker);
      this.reportSlowExit('exited');
      this.fail(session, outcomeUnknown('The W5 commit log stopped'));
      for (const listener of this.exitListeners) listener();
    });
    this.arm(session, undefined);
  }

  private send(session: WorkerSession, call: PendingCall): void {
    this.clearQueuedTimer(call);
    if (call.lane === 'read') session.reads.set(call.request.id, call);
    else session.write = call;
    this.arm(session, call);
    try {
      session.worker.postMessage(call.request);
    } catch {
      this.settle(session, call);
      call.reject(
        new W5CommitLogHostError(
          'malformed',
          'The W5 commit log request could not be sent',
        ),
      );
      if (isIdle(session)) this.notifyIdle(session);
    }
  }

  private settle(session: WorkerSession, call: PendingCall): void {
    if (call.timer) clearTimeout(call.timer);
    call.timer = undefined;
    if (session.write === call) session.write = undefined;
    session.reads.delete(call.request.id);
  }

  private inFlight(
    session: WorkerSession,
    id: number,
  ): PendingCall | undefined {
    if (session.write?.request.id === id) return session.write;
    return session.reads.get(id);
  }

  private receive(session: WorkerSession, message: unknown): void {
    if (this.session !== session) return;
    if (!session.ready) {
      this.receiveStartup(session, message);
      return;
    }
    const call = isW5CommitLogResponse(message)
      ? this.inFlight(session, message.id)
      : undefined;
    if (!call || !isW5CommitLogResponse(message)) {
      this.fail(
        session,
        outcomeUnknown('The W5 commit log sent an unexpected message'),
      );
      return;
    }
    if (!message.ok && message.error.kind === 'failed') {
      this.fail(session, toCallError(message.error));
      return;
    }
    this.settle(session, call);
    if (message.ok) {
      call.resolve(message.result);
    } else {
      call.reject(toCallError(message.error));
    }
    if (isIdle(session)) this.notifyIdle(session);
    this.pump();
  }

  private receiveStartup(session: WorkerSession, message: unknown): void {
    if (!isW5CommitLogStartupMessage(message)) {
      this.fail(
        session,
        outcomeUnknown('The W5 commit log sent an unexpected message'),
      );
      return;
    }
    if (message.type === 'step') {
      session.startup.push({ step: message.step, atMs: message.atMs });
      return;
    }
    const times = startupTimes(session.startup);
    if (times.elapsedMs >= SLOW_STARTUP_MS)
      this.reportStartup('W5 commit log start was slow', session, times);
    if (message.type === 'openFailed') {
      const error = toCallError(message.error);
      this.fail(
        session,
        error,
        error instanceof W5CommitLogHostError
          ? unavailable(error.message)
          : error,
      );
      return;
    }
    session.ready = true;
    this.recovered = session.number;
    session.anchored = message.captureRoot !== undefined;
    this.anchoredCaptureRoot ??= message.captureRoot;
    this.clearTimer(session);
    this.pump();
  }

  private reportStartup(
    message: string,
    session: WorkerSession,
    times: StartupTimes,
  ): void {
    try {
      this.warn(message, { ...times, workerNumber: session.number });
    } catch {}
  }

  private fail(
    session: WorkerSession,
    sentError: W5CommitLogCallError,
    queuedError: W5CommitLogCallError = unavailable(sentError.message),
  ): void {
    if (this.session !== session) return;
    this.session = undefined;
    this.clearTimer(session);
    const write = session.write;
    const reads = [...session.reads.values()];
    if (write) this.settle(session, write);
    for (const read of reads) this.settle(session, read);
    write?.reject(sentError);
    for (const read of reads) read.reject(queuedError);
    this.rejectQueued(queuedError);
    this.notifyIdle(session);
    void session.worker.terminate().catch((): undefined => undefined);
  }

  private arm(session: WorkerSession, call: PendingCall | undefined): void {
    const startedAt = performance.now();
    const slot: { timer: ReturnType<typeof setTimeout> | undefined } =
      call ?? session;
    slot.timer = setTimeout(
      (): void => {
        if (this.session !== session) return;
        if (call === undefined) {
          const times = startupTimes(session.startup);
          this.reportStartup('W5 commit log start timed out', session, times);
          const error = new W5CommitLogStartupTimeoutError(times.step);
          this.fail(session, error, error);
          return;
        }
        if (this.inFlight(session, call.request.id) !== call) return;
        const method = call.request.method;
        const context = {
          method,
          elapsedMs: Math.round(performance.now() - startedAt),
          queueDepth: this.queuedCalls,
          workerNumber: session.number,
        };
        try {
          this.warn('W5 commit log request timed out', context);
        } catch {}
        this.fail(
          session,
          outcomeUnknown(
            `The W5 commit log did not answer: ${method}, elapsed ${context.elapsedMs} ms, queue depth ${context.queueDepth}, worker ${context.workerNumber}`,
          ),
          unavailable(
            `The W5 commit log worker timed out running ${method}; this call was not sent`,
          ),
        );
      },
      call === undefined ? this.startupTimeoutMs : this.requestTimeoutMs,
    );
    slot.timer.unref();
  }

  private clearTimer(session: WorkerSession): void {
    if (session.timer) clearTimeout(session.timer);
    session.timer = undefined;
  }

  private rejectQueued(error: W5CommitLogCallError): void {
    for (const call of [
      ...this.writeQueue.splice(0),
      ...this.readQueue.splice(0),
    ]) {
      this.clearQueuedTimer(call);
      call.reject(
        call.readySession
          ? new W5CommitLogHostError(
              'unavailable',
              'No ready W5 commit-log worker',
              'no-ready-worker',
            )
          : error,
      );
    }
  }

  private whenIdle(session: WorkerSession): Promise<void> {
    if (isIdle(session)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      session.idleWaiters.push(resolve);
    });
  }

  private notifyIdle(session: WorkerSession): void {
    for (const resolve of session.idleWaiters.splice(0)) resolve();
  }

  private waitForWorkerExits(timeoutMs = this.workerExitWaitMs): Promise<void> {
    if (this.runningWorkers.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      const unsubscribe = this.onWorkerExit(() => {
        if (this.runningWorkers.size === 0) finish();
      });
    });
  }
}

function isIdle(session: WorkerSession): boolean {
  return session.write === undefined && session.reads.size === 0;
}
