import { executionSecretFingerprints } from '../../execution-secrets';
import { createHash, randomUUID } from 'node:crypto';

import {
  OPERATION_TERMINAL_STATUSES,
  WorkerPipelineControlResultSchema,
  WorkerPipelineExecutionResultSchema,
  WorkerPipelineRecoveryCheckpointResultSchema,
  WorkerPipelineRecoverySweepResultSchema,
  type CanopyErrorPayload,
  type OperationFailure,
  type OperationOrigin,
  type OperationOwner,
  type WorkerPipelineCancelMode,
  type WorkerPipelineControlOutcome,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineRecoveryCheckpointResult,
  type WorkerPipelineRecoverySweepResult,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';

import { canopyInvalidArgumentError } from '../../../runtime/errors';
import type {
  LocalWorkerDispatchResult,
  LocalWorkerExecution,
} from '../../operations/local-worker';
import type { OperationAcceptResult } from '../../operations/ledger';
import type { OperationServicePort } from '../../operations/service';
import {
  isTerminalPipelineExecution,
  type PipelineControlRequest,
  type PipelineExecutionWorker,
} from './worker-pipelines';

export const CORE_PIPELINE_RUN_KIND = 'core.pipeline.run';
export const CORE_PIPELINE_CANCEL_KIND = 'core.pipeline.cancel';
export const CORE_PIPELINE_CONTROL_KIND = 'core.pipeline.control';
export const CORE_PIPELINE_RECOVERY_KIND = 'core.pipeline.recovery';
const WORKER_SWEEP = 'worker.pipeline.recovery.sweep';
const WORKER_CHECKPOINT = 'worker.pipeline.recovery.checkpoint';
const SYSTEM = 'local-desktop-runtime';
const WORKER_START = 'worker.pipeline.execution.start';
const RECOVERY_RECEIPT_CALLER = 'core.pipeline.recovery';
const CONTROL_RECEIPT_CALLER = 'core.pipeline.control';

function digest(value: unknown): string {
  return `sha256:${createHash('sha256')
    .update(stableStringify(value) ?? 'null')
    .digest('hex')}`;
}
const WORKER_CANCEL = 'worker.pipeline.execution.cancel';

const OUTCOME_UNKNOWN: CanopyErrorPayload = {
  kind: 'unavailable',
  code: 'core.delegation.outcomeUnknown',
  message: 'The local worker did not report how this workflow request ended.',
  retry: { kind: 'never' },
};

const TERMINAL_OPERATION_STATUSES: ReadonlySet<string> = new Set(
  OPERATION_TERMINAL_STATUSES,
);

const RUN_FAILED: CanopyErrorPayload = {
  kind: 'failed_precondition',
  message: 'The workflow run failed.',
  retry: { kind: 'never' },
};

function isPlaneQualifiedCode(
  code: string,
): code is `core.${string}.${string}` | `worker.${string}.${string}` {
  return /^(core|worker)\.[^.]+\..+$/.test(code);
}

function toErrorPayload(failure: OperationFailure | null): CanopyErrorPayload {
  if (!failure) return OUTCOME_UNKNOWN;
  const { code, ...rest } = failure;
  return code !== undefined && isPlaneQualifiedCode(code)
    ? { ...rest, code }
    : rest;
}

export interface CorePipelineStartRequest {
  params: WorkerPipelineExecutionStartParams;
  origin: OperationOrigin;
  owner: OperationOwner;
}

export type CorePipelineRequestResult =
  | {
      status: 'completed';
      operationId: string;
      execution: WorkerPipelineExecution;
    }
  | {
      status: 'failed' | 'cancelled';
      operationId: string;
      error: CanopyErrorPayload | null;
    };

interface AdmittedControl {
  controlId: string;
  runId: string;
  replayed: boolean;
}

const RECOVERY_FAILED: CanopyErrorPayload = {
  kind: 'internal',
  message: 'Workflow run recovery could not be dispatched.',
  retry: { kind: 'never' },
};

export type CorePipelineRecoveryResult<T> =
  | { status: 'completed'; operationId: string; result: T }
  | {
      status: 'failed' | 'cancelled';
      operationId: string;
      error: CanopyErrorPayload | null;
    };

export interface CorePipelineControlRequest {
  control: PipelineControlRequest;
  origin: OperationOrigin;
  owner: OperationOwner;
}

export type CorePipelineControlResult =
  | {
      status: 'completed';
      operationId: string;
      outcome: WorkerPipelineControlOutcome;
      execution: WorkerPipelineExecution;
    }
  | {
      status: 'failed' | 'cancelled';
      operationId: string;
      error: CanopyErrorPayload | null;
    };

export function pipelineControlTarget(control: PipelineControlRequest): string {
  return control.operation === 'worker.pipeline.execution.retry' &&
    control.params.mode === 'from_start' &&
    control.params.newExecutionId !== undefined
    ? control.params.newExecutionId
    : control.params.executionId;
}

function controlResult(
  operationId: string,
  dispatched: LocalWorkerDispatchResult,
): CorePipelineControlResult {
  const child = dispatched.operation;
  const reply = WorkerPipelineControlResultSchema.safeParse(dispatched.result);
  if (child.status === 'completed' && reply.success)
    return { status: 'completed', operationId, ...reply.data };
  return child.status === 'cancelled'
    ? { status: 'cancelled', operationId, error: null }
    : { status: 'failed', operationId, error: toErrorPayload(child.error) };
}

function requestResult(
  operationId: string,
  dispatched: LocalWorkerDispatchResult,
): CorePipelineRequestResult {
  const child = dispatched.operation;
  const reply = WorkerPipelineExecutionResultSchema.safeParse(
    dispatched.result,
  );
  if (child.status === 'completed' && reply.success)
    return {
      status: 'completed',
      operationId,
      execution: reply.data.execution,
    };
  return child.status === 'cancelled'
    ? { status: 'cancelled', operationId, error: null }
    : { status: 'failed', operationId, error: toErrorPayload(child.error) };
}

export class CorePipelineRuns {
  private readonly runs = new Map<string, string>();
  private readonly following = new Map<string, () => void>();
  private readonly paused = new Set<string>();
  private readonly starting = new Map<string, Promise<unknown>>();
  private readonly admitting = new Map<string, Promise<AdmittedControl>>();
  private readonly controlling = new Map<string, number>();
  private readonly idle = new Set<string>();
  private readonly cancels = new Map<
    string,
    Promise<CorePipelineRequestResult>
  >();

  constructor(
    private readonly options: {
      operations: OperationServicePort;
      localWorker: LocalWorkerExecution;
      worker: Pick<PipelineExecutionWorker, 'get' | 'observe'>;
    },
  ) {
    options.operations.registerDomain({
      domain: 'core.pipeline',
      kinds: [
        CORE_PIPELINE_RUN_KIND,
        CORE_PIPELINE_CANCEL_KIND,
        CORE_PIPELINE_CONTROL_KIND,
        CORE_PIPELINE_RECOVERY_KIND,
      ],
      restartClass: 'lost',
      cancel: (operation, request) => {
        const { executionId } = operation.scope;
        if (operation.kind !== CORE_PIPELINE_RUN_KIND || !executionId)
          return Promise.resolve('cancelled');
        void this.afterStart(executionId)
          .then(() =>
            this.cancelSeparately(executionId, request.requestedBy, 'finalize'),
          )
          .catch(() => undefined);
        return Promise.resolve('requested');
      },
    });
  }

  async start(
    request: CorePipelineStartRequest,
  ): Promise<CorePipelineRequestResult> {
    const { executionId } = request.params;
    const started = this.startRun(request);
    this.starting.set(executionId, started);
    try {
      return await started;
    } finally {
      if (this.starting.get(executionId) === started)
        this.starting.delete(executionId);
    }
  }

  private async afterStart(executionId: string): Promise<void> {
    await this.starting.get(executionId)?.catch(() => undefined);
  }

  private async startRun(
    request: CorePipelineStartRequest,
  ): Promise<CorePipelineRequestResult> {
    const { operations, localWorker } = this.options;
    const { params } = request;
    const admitted = await operations.admit({
      kind: CORE_PIPELINE_RUN_KIND,
      status: 'running',
      origin: request.origin,
      owner: request.owner,
      scope: {
        ...(params.workspaceId !== null
          ? { workspaceId: params.workspaceId }
          : {}),
        ...(params.worktreeId !== null
          ? { worktreeId: params.worktreeId }
          : {}),
        executionId: params.executionId,
      },
    });
    const run = admitted.operation;
    let dispatched: LocalWorkerDispatchResult;
    try {
      dispatched = await localWorker.dispatch({
        parentOperationId: run.operationId,
        operation: WORKER_START,
        params,
        idempotencyKey: params.executionId,
        ...(params.secrets?.length
          ? { secrets: executionSecretFingerprints(params.secrets) }
          : {}),
      });
    } catch (error) {
      await operations.finishOrRecord(run.operationId, {
        status: 'failed',
        error: {
          kind: 'internal',
          message: 'This workflow run could not be dispatched.',
          retry: { kind: 'never' },
        },
      });
      throw error;
    }
    const result = requestResult(run.operationId, dispatched);
    if (result.status !== 'completed') {
      await operations.finishOrRecord(
        run.operationId,
        result.status === 'cancelled'
          ? { status: 'cancelled' }
          : { status: 'failed', error: result.error ?? OUTCOME_UNKNOWN },
      );
      return result;
    }
    this.runs.set(params.executionId, run.operationId);
    this.follow(params.executionId);
    return result;
  }

  async control(
    request: CorePipelineControlRequest,
  ): Promise<CorePipelineControlResult> {
    const { control } = request;
    const target = pipelineControlTarget(control);
    await this.afterStart(control.params.executionId);
    await this.afterStart(target);
    const admitted = await this.admitControl(target, request);
    return this.dispatchControl(admitted, target, request);
  }

  private admitControl(
    target: string,
    request: CorePipelineControlRequest,
  ): Promise<AdmittedControl> {
    const previous = this.admitting.get(target) ?? Promise.resolve();
    const admission = previous
      .catch(() => undefined)
      .then(async (): Promise<AdmittedControl> => {
        const { operations } = this.options;
        const receipt = {
          caller: CONTROL_RECEIPT_CALLER,
          idempotencyKey: request.control.params.requestId,
          fingerprint: digest(request.control),
        };
        const admitIn = (runId: string): Promise<OperationAcceptResult> =>
          operations.admit({
            kind: CORE_PIPELINE_CONTROL_KIND,
            status: 'running',
            origin: request.origin,
            owner: request.owner,
            scope: { executionId: target },
            parentOperationId: runId,
            receipt,
          });
        const recorded = await operations.lookupReceipt(
          CORE_PIPELINE_CONTROL_KIND,
          receipt,
        );
        let admitted: OperationAcceptResult | undefined;
        if (recorded.status === 'key-reused')
          throw canopyInvalidArgumentError(
            'This workflow control was already requested with other details.',
          );
        if (recorded.status !== 'none') {
          admitted = await admitIn(
            recorded.operation.parentOperationId ?? target,
          );
        } else {
          const live = await this.liveRun(target);
          if (live !== undefined)
            admitted = await admitIn(live).catch(() => undefined);
        }
        if (admitted === undefined) {
          const run = await operations.admit({
            kind: CORE_PIPELINE_RUN_KIND,
            status: 'running',
            origin: request.origin,
            owner: request.owner,
            scope: { executionId: target },
          });
          const runId = run.operation.operationId;
          const superseded = this.runs.get(target);
          this.runs.set(target, runId);
          this.idle.add(runId);
          if (superseded !== undefined) this.retire(target, superseded);
          admitted = await admitIn(runId);
        }
        const runId = admitted.operation.parentOperationId ?? '';
        this.controlling.set(runId, (this.controlling.get(runId) ?? 0) + 1);
        return {
          controlId: admitted.operation.operationId,
          runId,
          replayed: admitted.status !== 'accepted',
        };
      });
    this.admitting.set(target, admission);
    return admission.finally(() => {
      if (this.admitting.get(target) === admission)
        this.admitting.delete(target);
    });
  }

  private retire(executionId: string, runId: string): void {
    this.following.get(executionId)?.();
    this.paused.delete(executionId);
    this.idle.delete(runId);
    void this.options.operations.finishOrRecord(runId, { status: 'cancelled' });
  }

  private async adopt(
    target: string,
    request: CorePipelineControlRequest,
  ): Promise<void> {
    const current = await this.options.worker.get(target).catch(() => null);
    if (current === null || isTerminalPipelineExecution(current)) return;
    const run = await this.options.operations
      .admit({
        kind: CORE_PIPELINE_RUN_KIND,
        status: 'running',
        origin: request.origin,
        owner: request.owner,
        scope: { executionId: target },
      })
      .catch(() => null);
    if (run === null || this.runs.has(target)) {
      if (run !== null)
        void this.options.operations.finishOrRecord(run.operation.operationId, {
          status: 'cancelled',
        });
      return;
    }
    this.runs.set(target, run.operation.operationId);
    this.follow(target);
  }

  async sweep(
    executionIds: readonly string[],
    requestId: string = randomUUID(),
  ): Promise<CorePipelineRecoveryResult<WorkerPipelineRecoverySweepResult>> {
    const params = { requestId, executionIds: [...executionIds] };
    const recorded = await this.dispatchRecovery(
      WORKER_SWEEP,
      'startup-sweep',
      params,
    );
    const reply = WorkerPipelineRecoverySweepResultSchema.safeParse(
      recorded.dispatched.result,
    );
    return this.finishRecovery(recorded, reply.success ? reply.data : null);
  }

  async checkpoint(
    requestId: string = randomUUID(),
  ): Promise<
    CorePipelineRecoveryResult<WorkerPipelineRecoveryCheckpointResult>
  > {
    const recorded = await this.dispatchRecovery(
      WORKER_CHECKPOINT,
      'shutdown-checkpoint',
      { requestId },
    );
    const reply = WorkerPipelineRecoveryCheckpointResultSchema.safeParse(
      recorded.dispatched.result,
    );
    return this.finishRecovery(recorded, reply.success ? reply.data : null);
  }

  private async dispatchRecovery(
    operation: typeof WORKER_SWEEP | typeof WORKER_CHECKPOINT,
    sourceId: string,
    params: { requestId: string },
  ): Promise<{
    operationId: string;
    replayed: boolean;
    dispatched: LocalWorkerDispatchResult;
  }> {
    const { operations, localWorker } = this.options;
    const admitted = await operations.admit({
      kind: CORE_PIPELINE_RECOVERY_KIND,
      status: 'running',
      origin: { kind: 'system', sourceId },
      owner: { kind: 'system', id: SYSTEM },
      receipt: {
        caller: RECOVERY_RECEIPT_CALLER,
        idempotencyKey: params.requestId,
        fingerprint: digest({ operation, params }),
      },
    });
    const operationId = admitted.operation.operationId;
    const replayed = admitted.status !== 'accepted';
    try {
      return {
        operationId,
        replayed,
        dispatched: await localWorker.dispatch({
          parentOperationId: operationId,
          operation,
          params,
          idempotencyKey: params.requestId,
        }),
      };
    } catch (error) {
      if (!replayed)
        await operations.finishOrRecord(operationId, {
          status: 'failed',
          error: RECOVERY_FAILED,
        });
      throw error;
    }
  }

  private async finishRecovery<T extends Record<string, number>>(
    {
      operationId,
      replayed,
      dispatched,
    }: {
      operationId: string;
      replayed: boolean;
      dispatched: LocalWorkerDispatchResult;
    },
    reply: T | null,
  ): Promise<CorePipelineRecoveryResult<T>> {
    const child = dispatched.operation;
    const result: CorePipelineRecoveryResult<T> =
      child.status === 'completed' && reply !== null
        ? { status: 'completed', operationId, result: reply }
        : {
            status: child.status === 'cancelled' ? 'cancelled' : 'failed',
            operationId,
            error: toErrorPayload(child.error),
          };
    if (replayed) return result;
    await this.options.operations.finishOrRecord(
      operationId,
      result.status === 'completed'
        ? { status: 'completed', outcome: result.result }
        : result.status === 'cancelled'
          ? { status: 'cancelled' }
          : { status: 'failed', error: result.error ?? OUTCOME_UNKNOWN },
    );
    return result;
  }

  private async liveRun(executionId: string): Promise<string | undefined> {
    const runId = this.runs.get(executionId);
    if (runId === undefined) return undefined;
    const run = await this.options.operations.get(runId);
    return run &&
      !TERMINAL_OPERATION_STATUSES.has(run.status) &&
      !run.cancellation
      ? runId
      : undefined;
  }

  private async dispatchControl(
    { controlId, runId, replayed }: AdmittedControl,
    target: string,
    request: CorePipelineControlRequest,
  ): Promise<CorePipelineControlResult> {
    const { control } = request;
    const { operations } = this.options;
    let result: CorePipelineControlResult;
    try {
      const dispatched = await this.options.localWorker.dispatch({
        parentOperationId: controlId,
        operation: control.operation,
        params: control.params,
        idempotencyKey: control.params.requestId,
        ...('secrets' in control.params && control.params.secrets?.length
          ? { secrets: executionSecretFingerprints(control.params.secrets) }
          : {}),
      });
      result = controlResult(runId, dispatched);
    } catch (error) {
      const dispatchFailed = {
        status: 'failed' as const,
        error: {
          kind: 'internal' as const,
          message: 'This workflow control could not be dispatched.',
          retry: { kind: 'never' as const },
        },
      };
      if (!replayed) void operations.finishOrRecord(controlId, dispatchFailed);
      this.afterControl(runId, target, dispatchFailed);
      throw error;
    }
    if (!replayed)
      void operations.finishOrRecord(
        controlId,
        result.status === 'completed'
          ? { status: 'completed', outcome: { outcome: result.outcome } }
          : result.status === 'cancelled'
            ? { status: 'cancelled' }
            : { status: 'failed', error: result.error ?? OUTCOME_UNKNOWN },
      );
    if (result.status === 'completed' && result.outcome === 'started') {
      this.idle.delete(runId);
      this.afterControl(runId, target, null);
      const holder = this.runs.get(target);
      if (
        !replayed &&
        holder === undefined &&
        !isTerminalPipelineExecution(result.execution)
      ) {
        await this.adopt(target, request);
        return result;
      }
      if (holder !== runId) return result;
      if (isTerminalPipelineExecution(result.execution))
        this.settle(target, result.execution);
      else this.follow(target);
      return result;
    }
    if (
      result.status === 'completed' &&
      !this.idle.has(runId) &&
      this.runs.get(target) === runId &&
      isTerminalPipelineExecution(result.execution)
    )
      this.settle(target, result.execution);
    this.afterControl(
      runId,
      target,
      result.status === 'completed'
        ? { status: 'completed', outcome: { outcome: result.outcome } }
        : result.status === 'cancelled'
          ? { status: 'cancelled' }
          : { status: 'failed', error: result.error ?? OUTCOME_UNKNOWN },
    );
    return result;
  }

  private afterControl(
    runId: string,
    target: string,
    terminal: Parameters<OperationServicePort['finish']>[1] | null,
  ): void {
    const remaining = (this.controlling.get(runId) ?? 1) - 1;
    if (remaining > 0) {
      this.controlling.set(runId, remaining);
      return;
    }
    this.controlling.delete(runId);
    if (terminal === null || !this.idle.has(runId)) return;
    this.idle.delete(runId);
    if (this.runs.get(target) === runId) this.runs.delete(target);
    void this.options.operations.finishOrRecord(runId, terminal);
  }

  reattach(executionId: string): void {
    if (this.runs.has(executionId)) this.follow(executionId);
  }

  async cancel(
    executionId: string,
    requestedBy: string,
    mode: WorkerPipelineCancelMode = 'finalize',
  ): Promise<CorePipelineRequestResult> {
    await this.afterStart(executionId);
    const runId = this.runs.get(executionId);
    if (runId !== undefined) {
      const run = await this.options.operations.get(runId);
      if (
        run &&
        !TERMINAL_OPERATION_STATUSES.has(run.status) &&
        !run.cancellation
      ) {
        try {
          return await this.dispatchCancel(
            runId,
            executionId,
            requestedBy,
            mode,
          );
        } catch (error) {
          const after = await this.options.operations.get(runId);
          if (
            !after ||
            (!TERMINAL_OPERATION_STATUSES.has(after.status) &&
              !after.cancellation)
          )
            throw error;
        }
      }
    }
    return this.cancelSeparately(executionId, requestedBy, mode);
  }

  private settle(
    executionId: string,
    execution: WorkerPipelineExecution,
  ): void {
    const runId = this.runs.get(executionId);
    if (runId === undefined || !isTerminalPipelineExecution(execution)) return;
    this.following.get(executionId)?.();
    this.runs.delete(executionId);
    this.paused.delete(executionId);
    void this.options.operations.finishOrRecord(
      runId,
      execution.status === 'success'
        ? { status: 'completed' }
        : execution.status === 'cancelled'
          ? { status: 'cancelled' }
          : { status: 'failed', error: RUN_FAILED },
    );
  }

  private async cancelSeparately(
    executionId: string,
    requestedBy: string,
    mode: WorkerPipelineCancelMode,
  ): Promise<CorePipelineRequestResult> {
    const { operations } = this.options;
    const admitted = await operations.admit({
      kind: CORE_PIPELINE_CANCEL_KIND,
      status: 'running',
      origin: { kind: 'client', sourceId: requestedBy },
      owner: { kind: 'principal', id: requestedBy },
      scope: { executionId },
    });
    const parent = admitted.operation;
    try {
      const result = await this.dispatchCancel(
        parent.operationId,
        executionId,
        requestedBy,
        mode,
      );
      await operations.finishOrRecord(
        parent.operationId,
        result.status === 'completed'
          ? { status: 'completed' }
          : result.status === 'cancelled'
            ? { status: 'cancelled' }
            : { status: 'failed', error: result.error ?? OUTCOME_UNKNOWN },
      );
      return result;
    } catch (error) {
      await operations.finishOrRecord(parent.operationId, {
        status: 'failed',
        error: RUN_FAILED,
      });
      throw error;
    }
  }

  private dispatchCancel(
    parentOperationId: string,
    executionId: string,
    requestedBy: string,
    mode: WorkerPipelineCancelMode,
  ): Promise<CorePipelineRequestResult> {
    const key = `${parentOperationId}:${mode}`;
    const existing = this.cancels.get(key);
    if (existing) return existing;
    const pending = this.options.localWorker
      .dispatch({
        parentOperationId,
        operation: WORKER_CANCEL,
        params: { executionId, ...(mode === 'drain' && { mode }) },
        idempotencyKey: `cancel:${requestedBy}:${randomUUID()}`,
      })
      .then((dispatched) => {
        const result = requestResult(parentOperationId, dispatched);
        if (result.status === 'completed')
          this.settle(executionId, result.execution);
        return result;
      })
      .finally(() => this.cancels.delete(key));
    this.cancels.set(key, pending);
    return pending;
  }

  private follow(executionId: string): void {
    const { operations, worker } = this.options;
    this.following.get(executionId)?.();
    this.following.delete(executionId);
    let stop: (() => void) | null = null;
    let done = false;
    const release = (): void => {
      done = true;
      stop?.();
      if (this.following.get(executionId) === release)
        this.following.delete(executionId);
    };
    const apply = (execution: WorkerPipelineExecution): void => {
      const runId = this.runs.get(executionId);
      if (done || runId === undefined) return;
      if (isTerminalPipelineExecution(execution)) {
        release();
        this.settle(executionId, execution);
        return;
      }
      const pausedNow = execution.status === 'paused';
      if (pausedNow === this.paused.has(executionId)) return;
      if (pausedNow) this.paused.add(executionId);
      else this.paused.delete(executionId);
      void operations.transitionOrRecord(
        runId,
        pausedNow ? 'paused' : 'running',
      );
    };
    let observed = false;
    stop = worker.observe(executionId, {
      onExecution: (_event, execution) => {
        observed = true;
        apply(execution);
      },
      onOutput: () => undefined,
    });
    if (stop === null) {
      void worker
        .get(executionId)
        .then((execution) => {
          if (execution) apply(execution);
        })
        .catch(() => undefined);
      return;
    }
    if (done) {
      stop();
      return;
    }
    this.following.set(executionId, release);
    void worker
      .get(executionId)
      .then((execution) => {
        if (execution && !observed) apply(execution);
      })
      .catch(() => undefined);
  }
}
