import { sanitizedDestructiveCode } from './destructive-failure-code';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { archiveErrorWithFrames } from './archive-error-frames';
import {
  ARCHIVE_IO_GIT_RECOVERY_REQUIRED_CODE,
  ARCHIVE_IO_GIT_TIMEOUT_CODE,
  ARCHIVE_IO_PROTOCOL_VERSION,
  isArchiveIoResult,
  isArchiveIoResponse,
  type ArchiveIoOperationRequest,
  type ArchiveIoOperationType,
  type ArchiveIoResponse,
  type ArchiveIoResultMap,
} from './archive-io-protocol';

const STARTUP_TIMEOUT_MS = 10_000;
const REQUEST_ADMISSION_TIMEOUT_MS = 10_000;
const SHUTDOWN_WAIT_MS = 6_000;
const FORCED_CLEANUP_WAIT_MS = 6_000;

const ARCHIVE_IO_INTERRUPTED_MESSAGE =
  'Archive work was interrupted. Retry the operation.';

export interface ArchiveIoHelperProcess {
  postMessage(message: unknown): void;
  kill(): boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  once(event: 'exit', listener: () => void): unknown;
}

interface WorkerState {
  child: ArchiveIoHelperProcess;
  generation: number;
  ready: Promise<void>;
  resolveReady(): void;
  rejectReady(error: Error): void;
  exit: Promise<void>;
  resolveExit(): void;
}

interface PendingRequest {
  child: ArchiveIoHelperProcess;
  generation: number;
  request: ArchiveIoOperationRequest;
  childPids: Set<number>;
  result?: unknown;
  error?: Error;
  cleanupComplete: boolean;
  queuedAt: number;
  startedAt?: number;
  workerPid?: number;
  admissionTimer?: NodeJS.Timeout;
  resolveResult(value: unknown): void;
  reject(error: Error): void;
}

interface ArchiveIoDiagnosticFields {
  stage: 'queued' | 'started' | 'progress' | 'failed' | 'finished';
  generation?: number;
  workerPid?: number;
  queueWaitMs?: number;
  durationMs?: number;
  progressStage?: string;
  files?: number;
  bytes?: number;
  childCleanup?: 'not-required' | 'cooperative' | 'forced';
  outcome?: 'succeeded' | 'failed' | 'interrupted';
  errorCode?: string;
}

export interface ArchiveIoDiagnostic {
  version: 1;
  timestamp: string;
  kind: 'archive_io_operation';
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  providerType: 'unknown';
  archiveIoRequestId: string;
  archiveIoOperationId: string;
  archiveIoOperationType: ArchiveIoOperationType;
  archiveIoStage: ArchiveIoDiagnosticFields['stage'];
  archiveIoWorkerGeneration?: number;
  archiveIoWorkerPid?: number;
  archiveIoQueueWaitMs?: number;
  archiveIoDurationMs?: number;
  archiveIoProgressStage?: string;
  archiveIoFileCount?: number;
  archiveIoByteCount?: number;
  archiveIoChildCleanup?: ArchiveIoDiagnosticFields['childCleanup'];
  archiveIoOutcome?: ArchiveIoDiagnosticFields['outcome'];
  archiveIoErrorCode?: string;
}

export interface ArchiveIoRunnerHost {
  start(): ArchiveIoHelperProcess;
  killProcessGroup(pid: number, signal: 'SIGKILL'): Promise<void>;
  recordDiagnostic?(diagnostic: ArchiveIoDiagnostic): void;
}

export interface ArchiveIoRunner {
  readonly run: <T extends ArchiveIoOperationType>(
    request: Extract<ArchiveIoOperationRequest, { type: T }>,
    signal?: AbortSignal,
  ) => Promise<ArchiveIoResultMap[T]>;
  readonly shutdown: () => Promise<void>;
}

interface RunnerState {
  host: ArchiveIoRunnerHost;
  workerState: WorkerState | null;
  retiredWorkers: Set<WorkerState>;
  nextGeneration: number;
  shuttingDown: boolean;
  pending: Map<string, PendingRequest>;
  operations: Map<string, Promise<ArchiveIoResultMap[ArchiveIoOperationType]>>;
}

export function createArchiveIoRunner(
  host: ArchiveIoRunnerHost,
): ArchiveIoRunner {
  const runner: RunnerState = {
    host,
    workerState: null,
    retiredWorkers: new Set(),
    nextGeneration: 1,
    shuttingDown: false,
    pending: new Map(),
    operations: new Map(),
  };
  return {
    run: (request, signal) => runArchiveIoRequest(runner, request, signal),
    shutdown: () => shutdownArchiveIoRunner(runner),
  };
}

function recordArchiveIoDiagnostic(
  runner: RunnerState,
  request: ArchiveIoOperationRequest,
  fields: ArchiveIoDiagnosticFields,
): void {
  try {
    runner.host.recordDiagnostic?.({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'archive_io_operation',
      sessionKey: request.operationId,
      projectId: request.projectId,
      worktreeId: request.containerId,
      chatId: '',
      providerType: 'unknown',
      archiveIoRequestId: request.requestId,
      archiveIoOperationId: request.operationId,
      archiveIoOperationType: request.type,
      archiveIoStage: fields.stage,
      archiveIoWorkerGeneration: fields.generation,
      archiveIoWorkerPid: fields.workerPid,
      archiveIoQueueWaitMs: fields.queueWaitMs,
      archiveIoDurationMs: fields.durationMs,
      archiveIoProgressStage: fields.progressStage,
      archiveIoFileCount: fields.files,
      archiveIoByteCount: fields.bytes,
      archiveIoChildCleanup: fields.childCleanup,
      archiveIoOutcome: fields.outcome,
      archiveIoErrorCode: fields.errorCode,
    });
  } catch {}
}

function operationKey(request: ArchiveIoOperationRequest): string {
  return `${request.type}\0${request.operationId}`;
}

function post(child: ArchiveIoHelperProcess, message: unknown): void {
  child.postMessage(message);
}

function unwrapResponse(message: unknown): ArchiveIoResponse | null {
  if (isArchiveIoResponse(message)) return message;
  if (
    typeof message === 'object' &&
    message !== null &&
    'data' in message &&
    isArchiveIoResponse(message.data)
  ) {
    return message.data;
  }
  return null;
}

function settlePending(runner: RunnerState, requestId: string): void {
  const record = runner.pending.get(requestId);
  if (!record || !record.cleanupComplete) return;
  if (!record.error && record.result === undefined) return;
  runner.pending.delete(requestId);
  if (record.admissionTimer) clearTimeout(record.admissionTimer);
  if (record.error) record.reject(record.error);
  else record.resolveResult(record.result);
}

function finishCleanup(
  runner: RunnerState,
  record: PendingRequest,
  childCleanup: 'not-required' | 'cooperative' | 'forced',
): void {
  record.cleanupComplete = true;
  recordArchiveIoDiagnostic(runner, record.request, {
    stage: 'finished',
    generation: record.generation,
    workerPid: record.workerPid,
    durationMs:
      record.startedAt === undefined
        ? undefined
        : Date.now() - record.startedAt,
    childCleanup,
    outcome: record.error ? 'failed' : 'succeeded',
  });
  settlePending(runner, record.request.requestId);
}

function handleMessage(
  runner: RunnerState,
  state: WorkerState,
  message: unknown,
): void {
  const response = unwrapResponse(message);
  if (!response || runner.workerState?.generation !== state.generation) return;
  if (response.type === 'ready') {
    state.resolveReady();
    return;
  }
  if (response.type === 'shutdown-complete') return;
  const record = runner.pending.get(response.requestId);
  if (
    !record ||
    record.child !== state.child ||
    record.generation !== state.generation
  ) {
    return;
  }
  if (record.admissionTimer) {
    clearTimeout(record.admissionTimer);
    record.admissionTimer = undefined;
  }
  if (response.type === 'child-started') {
    record.childPids.add(response.pid);
  } else if (response.type === 'child-exited') {
    record.childPids.delete(response.pid);
  } else if (response.type === 'result') {
    if (response.operationType !== record.request.type) {
      record.error = new Error(ARCHIVE_IO_INTERRUPTED_MESSAGE);
    } else {
      record.result = response.result;
    }
  } else if (response.type === 'error') {
    record.error = archiveErrorWithFrames(
      response.message,
      response.frames ?? [],
    );
    if (response.code === ARCHIVE_IO_GIT_TIMEOUT_CODE) {
      Object.assign(record.error, { code: 'ETIMEDOUT', killed: true });
    } else if (response.code === ARCHIVE_IO_GIT_RECOVERY_REQUIRED_CODE) {
      Object.assign(record.error, { code: response.code });
    } else {
      const diagnostic = sanitizedDestructiveCode(response.failureCode);
      const code =
        response.code === 'ARCHIVE_IO_FAILED' &&
        diagnostic !== 'unknown' &&
        diagnostic !== 'Error' &&
        !diagnostic.startsWith('ARCHIVE_IO_')
          ? diagnostic
          : sanitizedDestructiveCode(response.code);
      if (code !== 'unknown') Object.assign(record.error, { code });
      if (code === 'external.removal_not_permitted')
        classifyError(record.error, code);
    }
    recordArchiveIoDiagnostic(runner, record.request, {
      stage: 'failed',
      generation: record.generation,
      workerPid: record.workerPid,
      durationMs:
        record.startedAt === undefined
          ? undefined
          : Date.now() - record.startedAt,
      outcome:
        response.code === 'ARCHIVE_IO_FAILED' ||
        response.code === ARCHIVE_IO_GIT_RECOVERY_REQUIRED_CODE
          ? 'failed'
          : 'interrupted',
      errorCode: response.code,
    });
  } else if (response.type === 'cleanup-complete') {
    if (record.childPids.size > 0) {
      record.error = new Error(ARCHIVE_IO_INTERRUPTED_MESSAGE);
      const pids = Array.from(record.childPids);
      void Promise.allSettled(
        pids.map((pid) => runner.host.killProcessGroup(pid, 'SIGKILL')),
      ).then(() => {
        for (const pid of pids) record.childPids.delete(pid);
        finishCleanup(runner, record, 'forced');
      });
      return;
    }
    finishCleanup(runner, record, response.childCleanup);
    return;
  } else if (response.type === 'started') {
    record.startedAt = Date.now();
    record.workerPid = response.workerPid;
    recordArchiveIoDiagnostic(runner, record.request, {
      stage: 'started',
      generation: record.generation,
      workerPid: response.workerPid,
      queueWaitMs: record.startedAt - record.queuedAt,
    });
  } else if (response.type === 'progress') {
    recordArchiveIoDiagnostic(runner, record.request, {
      stage: 'progress',
      generation: record.generation,
      workerPid: record.workerPid,
      progressStage: response.stage,
      files: response.files,
      bytes: response.bytes,
    });
  }
  settlePending(runner, response.requestId);
}

async function terminateTrackedChildren(
  runner: RunnerState,
  state: WorkerState,
): Promise<void> {
  const pids = new Set<number>();
  for (const record of Array.from(runner.pending.values())) {
    if (
      record.child === state.child &&
      record.generation === state.generation
    ) {
      for (const pid of Array.from(record.childPids)) pids.add(pid);
    }
  }
  await Promise.allSettled(
    Array.from(pids, (pid) => runner.host.killProcessGroup(pid, 'SIGKILL')),
  );
}

function createWorkerState(runner: RunnerState): WorkerState {
  const child = runner.host.start();
  let resolveReady = (): void => undefined;
  let rejectReady: (error: Error) => void = () => undefined;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let resolveExit = (): void => undefined;
  const exit = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const state: WorkerState = {
    child,
    generation: runner.nextGeneration++,
    ready,
    resolveReady,
    rejectReady,
    exit,
    resolveExit,
  };
  child.on('message', (message) => {
    if (!unwrapResponse(message)) {
      void terminateTrackedChildren(runner, state);
      try {
        child.kill();
      } catch {}
      return;
    }
    handleMessage(runner, state, message);
  });
  child.once('exit', () => {
    void (async (): Promise<void> => {
      if (runner.workerState === state) runner.workerState = null;
      state.rejectReady(new Error(ARCHIVE_IO_INTERRUPTED_MESSAGE));
      await terminateTrackedChildren(runner, state);
      for (const [requestId, record] of Array.from(runner.pending.entries())) {
        if (record.child === child && record.generation === state.generation) {
          runner.pending.delete(requestId);
          if (record.admissionTimer) clearTimeout(record.admissionTimer);
          recordArchiveIoDiagnostic(runner, record.request, {
            stage: 'failed',
            generation: record.generation,
            workerPid: record.workerPid,
            durationMs:
              record.startedAt === undefined
                ? undefined
                : Date.now() - record.startedAt,
            outcome: 'interrupted',
            errorCode: 'ARCHIVE_IO_WORKER_EXITED',
          });
          record.reject(new Error(ARCHIVE_IO_INTERRUPTED_MESSAGE));
        }
      }
      state.resolveExit();
      runner.retiredWorkers.delete(state);
    })();
  });
  return state;
}

async function ensureWorker(runner: RunnerState): Promise<WorkerState> {
  if (runner.shuttingDown) throw new Error(ARCHIVE_IO_INTERRUPTED_MESSAGE);
  const state = runner.workerState ?? createWorkerState(runner);
  runner.workerState = state;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      state.ready,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(ARCHIVE_IO_INTERRUPTED_MESSAGE)),
          STARTUP_TIMEOUT_MS,
        );
        timer.unref?.();
      }),
    ]);
    return state;
  } catch (error) {
    try {
      state.child.kill();
    } catch {}
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function runArchiveIoRequest<T extends ArchiveIoOperationType>(
  runner: RunnerState,
  request: Extract<ArchiveIoOperationRequest, { type: T }>,
  signal?: AbortSignal,
): Promise<ArchiveIoResultMap[T]> {
  const key = operationKey(request);
  const joined = runner.operations.get(key);
  if (joined) {
    return joined.then((result) => {
      if (!isArchiveIoResult(request.type, result)) {
        throw new Error(ARCHIVE_IO_INTERRUPTED_MESSAGE);
      }
      return result;
    });
  }
  const queuedAt = Date.now();
  recordArchiveIoDiagnostic(runner, request, { stage: 'queued' });
  let requestAdmitted = false;
  const running = (async (): Promise<ArchiveIoResultMap[T]> => {
    const state = await ensureWorker(runner);
    if (signal?.aborted) throw new Error('Archive I/O request cancelled.');
    return new Promise<ArchiveIoResultMap[T]>((resolve, reject) => {
      const abort = (): void => {
        if (
          runner.workerState !== state ||
          !runner.pending.has(request.requestId)
        )
          return;
        post(state.child, {
          version: ARCHIVE_IO_PROTOCOL_VERSION,
          type: 'cancel',
          requestId: request.requestId,
          operationId: request.operationId,
        });
      };
      const finishResolve = (value: ArchiveIoResultMap[T]): void => {
        signal?.removeEventListener('abort', abort);
        resolve(value);
      };
      const finishReject = (error: Error): void => {
        signal?.removeEventListener('abort', abort);
        reject(error);
      };
      const record: PendingRequest = {
        child: state.child,
        generation: state.generation,
        request,
        childPids: new Set(),
        cleanupComplete: false,
        queuedAt,
        resolveResult: (value: unknown): void => {
          if (!isArchiveIoResult(request.type, value)) {
            finishReject(new Error(ARCHIVE_IO_INTERRUPTED_MESSAGE));
            return;
          }
          finishResolve(value);
        },
        reject: finishReject,
      };
      runner.pending.set(request.requestId, record);
      requestAdmitted = true;
      signal?.addEventListener('abort', abort, { once: true });
      try {
        post(state.child, request);
        record.admissionTimer = setTimeout(() => {
          if (runner.pending.get(request.requestId) !== record) return;
          if (runner.workerState === state) {
            runner.retiredWorkers.add(state);
            runner.workerState = null;
          }
          const affected = Array.from(runner.pending.values()).filter(
            (candidate) =>
              candidate.child === state.child &&
              candidate.generation === state.generation,
          );
          for (const candidate of affected) {
            if (candidate.admissionTimer) {
              clearTimeout(candidate.admissionTimer);
              candidate.admissionTimer = undefined;
            }
          }
          let killFailed = false;
          try {
            killFailed = state.child.kill() === false;
          } catch {
            killFailed = true;
          }
          void terminateTrackedChildren(runner, state);
          for (const candidate of affected) {
            recordArchiveIoDiagnostic(runner, candidate.request, {
              stage: 'failed',
              generation: state.generation,
              outcome: 'interrupted',
              errorCode: killFailed
                ? 'ARCHIVE_IO_ADMISSION_KILL_FAILED'
                : 'ARCHIVE_IO_ADMISSION_TIMEOUT',
            });
          }
        }, REQUEST_ADMISSION_TIMEOUT_MS);
        record.admissionTimer.unref?.();
      } catch {
        runner.pending.delete(request.requestId);
        if (record.admissionTimer) clearTimeout(record.admissionTimer);
        finishReject(new Error(ARCHIVE_IO_INTERRUPTED_MESSAGE));
      }
      if (signal?.aborted) abort();
    });
  })()
    .catch((error: unknown) => {
      if (!requestAdmitted) {
        recordArchiveIoDiagnostic(runner, request, {
          stage: 'failed',
          outcome: 'interrupted',
          errorCode: 'ARCHIVE_IO_TRANSPORT_FAILED',
        });
      }
      throw error;
    })
    .finally(() => {
      if (runner.operations.get(key) === running) runner.operations.delete(key);
    });
  runner.operations.set(key, running);
  return running;
}

async function waitBounded(
  promise: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const completed = await Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return completed;
}

async function shutdownArchiveIoRunner(runner: RunnerState): Promise<void> {
  runner.shuttingDown = true;
  const states = new Set(runner.retiredWorkers);
  if (runner.workerState) states.add(runner.workerState);
  await Promise.all(
    Array.from(states, async (state) => {
      try {
        post(state.child, {
          version: ARCHIVE_IO_PROTOCOL_VERSION,
          type: 'shutdown',
        });
      } catch {}
      if (await waitBounded(state.exit, SHUTDOWN_WAIT_MS)) return;
      try {
        state.child.kill();
      } catch {}
      await terminateTrackedChildren(runner, state);
      await waitBounded(state.exit, FORCED_CLEANUP_WAIT_MS);
    }),
  );
}
