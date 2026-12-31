import 'server-only';
import { createHash } from 'node:crypto';
import {
  CanopyErrorPayloadSchema,
  OperationFailureSchema,
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WorkerPipelineControlResultSchema,
  isTerminalOperationStatus,
  type CanopyErrorPayload,
  type CanopyJsonValue,
  type WorkerPipelineControlResult,
  type WorkerPipelineExecutionResumeParams,
  type WorkerPipelineExecutionRetryParams,
  type WorkerPipelineMatrixJobRetryParams,
  type WorkerPipelineMatrixVariantCancelParams,
  type WorkerPipelinePauseDetail,
  type WorkerPipelinePauseResponse,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import { validatePauseInputAnswerErrors } from '@canopy/pipeline-interop/pause-input-validation';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  WEB_CORE_KEYED_META,
  WEB_CORE_KEY_REUSED_MESSAGE,
  WebCoreError,
  defineWebCoreOperation,
  refuse,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';
import { CloudRunnerCallError } from './cloud-runner-binding';
import type { CloudRunnerControl } from './cloud-runner-client';
import type { CloudRunRunners } from './cloud-runner-registry';
import { cloudRunExecution } from './cloud-run-projection';
import type { CloudRunReads } from './cloud-run-reads';
import type { WebCoreOperationView } from './run-records';

export const WEB_CORE_PIPELINE_CONTROL_KIND = 'core.pipeline.control';

export type CloudRunControlAnswer =
  | { readonly ok: true; readonly result: WorkerPipelineControlResult }
  | { readonly ok: false; readonly error: CanopyErrorPayload };

export interface CloudRunControlReceipts {
  claim(input: {
    readonly run: WebCoreOperationView;
    readonly caller: string;
    readonly requestId: string;
    readonly fingerprint: string;
    readonly now: Date;
  }): Promise<{
    readonly operation: WebCoreOperationView;
    readonly created: boolean;
  }>;
  finish(input: {
    readonly operation: WebCoreOperationView;
    readonly answer: CloudRunControlAnswer;
    readonly now: Date;
  }): Promise<WebCoreOperationView>;
}

export interface CloudRunControlDeps {
  readonly reads: CloudRunReads;
  readonly runners: CloudRunRunners;
  readonly receipts: CloudRunControlReceipts;
  readonly replay: {
    authorize(
      session: WebCoreSession,
      request: {
        readonly operationId: string;
        readonly control: 'resume' | 'retry' | 'rerun';
      },
    ): Promise<unknown>;
    rerun(
      session: WebCoreSession,
      request: {
        readonly operationId: string;
        readonly newOperationId?: string;
        readonly idempotencyKey: string;
      },
    ): Promise<{ readonly operation: WebCoreOperationView }>;
  };
  readonly now: () => Date;
  readonly runnerTimeoutMs: number;
  readonly deferResume?: (
    run: WebCoreOperationView,
    params: WorkerPipelineExecutionResumeParams,
    caller: string,
  ) => Promise<boolean>;
  readonly resumeReplayed?: (
    run: WebCoreOperationView,
    requestId: string,
    caller: string,
  ) => Promise<boolean>;
}

function executionNotFound(): WebCoreError {
  return refuse('not_found', 'This run was not found.', {
    code: 'worker.pipeline.executionNotFound',
  });
}

function controlFailed(message: string): WebCoreError {
  return refuse('failed_precondition', message, {
    code: 'worker.pipeline.controlFailed',
    retry: { kind: 'after_refresh', resource: 'worker.pipeline.execution.get' },
  });
}

export function cloudRunRunnerUnavailable(message: string): WebCoreError {
  return refuse('failed_precondition', message, {
    code: 'worker.pipeline.launchUnavailable',
  });
}

function asControlRefusal(error: WebCoreError): WebCoreError {
  const { kind, message, code, details } = error.payload;
  const reason: Record<string, CanopyJsonValue> =
    code === undefined ? {} : { reason: code };
  if (kind === 'permission_denied' || kind === 'not_found')
    return refuse('not_found', message, {
      code: 'worker.pipeline.executionNotFound',
      details: { ...reason },
    });
  if (kind === 'unavailable' || kind === 'deadline_exceeded')
    return refuse(kind, message, {
      details: { ...reason },
      retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
    });
  return refuse(
    kind === 'invalid_argument' ? 'invalid_argument' : 'failed_precondition',
    message,
    {
      code: 'worker.pipeline.controlFailed',
      details:
        details === undefined ? { ...reason } : { ...reason, fence: details },
      retry:
        kind === 'invalid_argument'
          ? { kind: 'never' }
          : {
              kind: 'after_refresh',
              resource: 'worker.pipeline.execution.get',
            },
    },
  );
}

async function fenced<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof WebCoreError) throw asControlRefusal(error);
    throw error;
  }
}

const TRANSIENT_KINDS: ReadonlySet<CanopyErrorPayload['kind']> = new Set([
  'unavailable',
  'deadline_exceeded',
  'cancelled',
]);

export function isUnservedControlRefusal(error: CanopyErrorPayload): boolean {
  return (
    error.kind === 'capability_unavailable' ||
    (error.kind === 'invalid_argument' && error.code === undefined) ||
    error.code === 'worker.pipeline.launchUnavailable'
  );
}

export interface PauseAnswerProblem {
  readonly checkpointId: string | null;
  readonly field?: string;
  readonly message: string;
}

export function checkCloudRunPauseResponses(
  pending: readonly WorkerPipelinePauseDetail[],
  responses: readonly WorkerPipelinePauseResponse[],
): { readonly stale: boolean; readonly problems: PauseAnswerProblem[] } {
  const problems: PauseAnswerProblem[] = [];
  const seen = new Set<string>();
  let stale = false;
  for (const response of responses) {
    const locator = `${response.jobId}\u0000${response.stepId}`;
    if (seen.has(locator)) {
      problems.push({
        checkpointId: response.checkpointId ?? null,
        message: `Duplicate pause response for "${response.jobId}.${response.stepId}"`,
      });
      continue;
    }
    seen.add(locator);
    const pause = pending.find(
      (candidate) =>
        candidate.jobId === response.jobId &&
        candidate.stepId === response.stepId,
    );
    if (
      pause === undefined ||
      (response.checkpointId !== undefined &&
        response.checkpointId !== pause.id)
    ) {
      stale = true;
      continue;
    }
    const answers = response.answers ?? {};
    if (pause.request === undefined) {
      if (
        pause.requestUnavailableReason === undefined &&
        Object.keys(answers).length > 0
      )
        problems.push({
          checkpointId: pause.id,
          message: `Checkpoint "${pause.id}" does not accept answers`,
        });
      continue;
    }
    const merged: Record<string, string | number | boolean> = {};
    for (const field of pause.request.fields)
      if (field.default !== undefined) merged[field.key] = field.default;
    for (const error of validatePauseInputAnswerErrors(
      {
        ...(pause.request.title === undefined
          ? {}
          : { title: pause.request.title }),
        ...(pause.request.message === undefined
          ? {}
          : { message: pause.request.message }),
        fields: pause.request.fields.map((field) => ({
          ...field,
          ...(field.options === undefined
            ? {}
            : { options: [...field.options] }),
        })),
      },
      { ...merged, ...answers },
    ))
      problems.push({
        checkpointId: pause.id,
        ...(error.field === undefined ? {} : { field: error.field }),
        message: error.message,
      });
  }
  return { stale, problems };
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface CloudRunControls {
  control(
    session: WebCoreSession,
    request: CloudRunnerControl,
  ): Promise<WorkerPipelineControlResult>;
}

export function createCloudRunControls(
  deps: CloudRunControlDeps,
): CloudRunControls {
  async function onRunner(
    control: CloudRunnerControl,
    runner: NonNullable<ReturnType<CloudRunRunners['runnerOf']>>,
  ): Promise<WorkerPipelineControlResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        runner.runControl(control),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                refuse(
                  'unavailable',
                  'The cloud runner did not answer in time. Send the control again with the same request id.',
                  { retry: { kind: 'same_idempotency_key', delayMs: 1_000 } },
                ),
              ),
            deps.runnerTimeoutMs,
          );
        }),
      ]);
    } catch (error) {
      if (error instanceof WebCoreError) throw error;
      if (error instanceof CloudRunnerCallError) {
        if (isUnservedControlRefusal(error.payload))
          throw cloudRunRunnerUnavailable(
            "This run's cloud runner can't take this control yet.",
          );
        throw new WebCoreError(error.payload);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function answer(
    session: WebCoreSession,
    run: WebCoreOperationView,
    request: CloudRunnerControl,
  ): Promise<WorkerPipelineControlResult> {
    const id = run.record.operationId;
    const ended = isTerminalOperationStatus(run.record.status);
    if ('secrets' in request.params && request.params.secrets !== undefined)
      throw refuse(
        'capability_unavailable',
        "Cloud runs don't take secret bindings yet.",
      );
    switch (request.operation) {
      case 'worker.pipeline.execution.resume': {
        await fenced(() =>
          deps.replay.authorize(session, {
            operationId: id,
            control: 'resume',
          }),
        );
        return resume(session.principalId, run, request.params);
      }
      case 'worker.pipeline.execution.retry': {
        if (request.params.mode === 'from_start') {
          const rerun = await fenced(() =>
            deps.replay.rerun(session, {
              operationId: id,
              ...(request.params.newExecutionId === undefined
                ? {}
                : { newOperationId: request.params.newExecutionId }),
              idempotencyKey: request.params.requestId,
            }),
          );
          return {
            outcome: 'started',
            execution: (await deps.reads.view(rerun.operation, false))
              .execution,
          };
        }
        await fenced(() =>
          deps.replay.authorize(session, { operationId: id, control: 'retry' }),
        );
        if (ended)
          throw cloudRunRunnerUnavailable(
            'A cloud run that ended runs again as a new run for now. Start it over instead.',
          );
        return forward(run, request);
      }
      case 'worker.pipeline.matrixJob.retry':
        await fenced(() =>
          deps.replay.authorize(session, { operationId: id, control: 'retry' }),
        );
        if (ended)
          throw cloudRunRunnerUnavailable(
            'A cloud run that ended runs again as a new run for now. Start it over instead.',
          );
        return forward(run, request);
      case 'worker.pipeline.matrixVariant.cancel':
        if (ended) throw controlFailed('This run has ended.');
        return forward(run, request);
    }
  }

  async function resume(
    caller: string,
    run: WebCoreOperationView,
    params: WorkerPipelineExecutionResumeParams,
  ): Promise<WorkerPipelineControlResult> {
    const view = await deps.reads.view(run, true);
    const { execution } = view;
    const stale = (): WorkerPipelineControlResult => {
      if (params.allowStaleNoop === true)
        return { outcome: 'stale_noop', execution };
      throw controlFailed(
        'The pauses this resume answers are no longer current.',
      );
    };
    const deferrable =
      deps.deferResume !== undefined &&
      run.record.status === 'paused' &&
      deps.runners.runnerOf(run.record.operationId) === null;
    if (
      deps.resumeReplayed !== undefined &&
      (await deps.resumeReplayed(run, params.requestId, caller))
    )
      return { outcome: 'updated', execution: cloudRunExecution(run, null) };
    if (!deferrable) {
      if (execution.status === 'running' || execution.status === 'pending')
        return { outcome: 'already_running', execution };
      if (execution.status !== 'paused') return stale();
    }
    const detail = view.detail;
    const pausedOnRunner = execution.status === 'paused';
    if (pausedOnRunner && detail === undefined) return stale();
    if (
      pausedOnRunner &&
      detail !== undefined &&
      params.statusReasonIds !== undefined &&
      !params.statusReasonIds.some((reasonId) =>
        detail.statusReasons.some((reason) => reason.id === reasonId),
      )
    )
      return stale();
    if (
      pausedOnRunner &&
      detail !== undefined &&
      params.pauseResponses !== undefined
    ) {
      const checked = checkCloudRunPauseResponses(
        detail.pendingPauses,
        params.pauseResponses,
      );
      if (checked.problems.length > 0)
        throw refuse('invalid_argument', 'Some answers do not fit the pause.', {
          code: 'worker.pipeline.controlFailed',
          details: {
            problems: checked.problems.map((problem) => ({
              checkpointId: problem.checkpointId,
              ...(problem.field === undefined ? {} : { field: problem.field }),
              message: problem.message,
            })),
          },
        });
      if (checked.stale) return stale();
    }
    if (
      deferrable &&
      deps.deferResume !== undefined &&
      (await deps.deferResume(run, params, caller))
    )
      return { outcome: 'updated', execution: cloudRunExecution(run, null) };
    return forward(run, {
      operation: 'worker.pipeline.execution.resume',
      params,
    });
  }

  async function forward(
    run: WebCoreOperationView,
    control: CloudRunnerControl,
  ): Promise<WorkerPipelineControlResult> {
    const runner = deps.runners.runnerOf(run.record.operationId);
    if (runner === null)
      throw cloudRunRunnerUnavailable(
        "This run's cloud runner isn't connected, so it can't take this control now.",
      );
    const result = await onRunner(control, runner);
    return {
      outcome: result.outcome,
      execution: cloudRunExecution(run, result.execution, { live: true }),
    };
  }

  return {
    async control(session, request) {
      const run = await deps.reads.run(session, request.params.executionId);
      if (run === null) throw executionNotFound();
      const { requestId } = request.params;
      const fingerprint = sha256(
        stableStringify({
          operation: request.operation,
          params: request.params,
        }),
      );
      const claimed = await deps.receipts.claim({
        run,
        caller: session.principalId,
        requestId,
        fingerprint,
        now: deps.now(),
      });
      if (!claimed.created) {
        const { record } = claimed.operation;
        if (record.status === 'completed') {
          const replayed = WorkerPipelineControlResultSchema.safeParse(
            record.outcome,
          );
          if (replayed.success) return replayed.data;
        }
        const refused = CanopyErrorPayloadSchema.safeParse(record.error);
        if (record.status === 'failed' && refused.success)
          throw new WebCoreError(refused.data);
      }
      let result: WorkerPipelineControlResult;
      try {
        result = await answer(session, run, request);
      } catch (error) {
        if (
          error instanceof WebCoreError &&
          !TRANSIENT_KINDS.has(error.payload.kind)
        )
          await deps.receipts.finish({
            operation: claimed.operation,
            answer: { ok: false, error: error.payload },
            now: deps.now(),
          });
        throw error;
      }
      const stored = await deps.receipts.finish({
        operation: claimed.operation,
        answer: { ok: true, result },
        now: deps.now(),
      });
      const replayed = WorkerPipelineControlResultSchema.safeParse(
        stored.record.outcome,
      );
      return replayed.success ? replayed.data : result;
    },
  };
}

const DEFINITIONS = WORKER_PIPELINE_INSTRUCTION_DEFINITIONS;

async function productionControls(): Promise<CloudRunControls> {
  const [records, service, registry, reads] = await Promise.all([
    import('@/lib/web-core/run-records'),
    import('@/lib/web-core/cloud-run-service'),
    import('@/lib/web-core/cloud-runner-registry'),
    import('@/lib/web-core/cloud-run-reads'),
  ]);
  return createCloudRunControls({
    reads: await reads.webCoreCloudRunReads(),
    runners: registry.WEB_CORE_CLOUD_RUN_RUNNERS,
    receipts: {
      async claim({ run, caller, requestId, fingerprint, now }) {
        try {
          return await records.createWebCoreOperation({
            kind: WEB_CORE_PIPELINE_CONTROL_KIND,
            status: 'running',
            parentOperationId: run.record.operationId,
            scope: { executionId: run.record.operationId },
            owner: run.record.owner,
            origin: { kind: 'client', sourceId: caller },
            initiatorId: caller,
            receipt: { caller, idempotencyKey: requestId, fingerprint },
            now,
          });
        } catch (error) {
          if (
            error instanceof records.WebCoreRunRecordError &&
            error.code === 'conflict'
          )
            throw refuse('invalid_argument', WEB_CORE_KEY_REUSED_MESSAGE);
          throw error;
        }
      },
      async finish({ operation, answer, now }) {
        try {
          return await records.updateWebCoreOperation({
            operationId: operation.record.operationId,
            expectedRevision: operation.record.revision,
            now,
            ...(answer.ok
              ? { status: 'completed', outcome: answer.result }
              : {
                  status: 'failed',
                  error: OperationFailureSchema.parse(answer.error),
                }),
          });
        } catch (error) {
          if (
            error instanceof records.WebCoreRunRecordError &&
            error.code === 'conflict'
          ) {
            const finished = await records.getWebCoreOperation(
              operation.record.operationId,
            );
            if (finished !== null) return finished;
          }
          throw error;
        }
      },
    },
    replay: {
      authorize: (session, request) =>
        service.webCoreCloudRunService.authorizeReplay(session, request),
      rerun: (session, request) =>
        service.webCoreCloudRunService.rerun(session, request),
    },
    now: () => new Date(),
    runnerTimeoutMs: 10_000,
    resumeReplayed: async (run, requestId, caller) => {
      const { cloudRunResumeReplayed } =
        await import('@/lib/web-core/cloud-run-supervision-store');
      return cloudRunResumeReplayed(run.record.operationId, requestId, caller);
    },
    deferResume: async (run, params, caller) => {
      const { requestCloudRunResume } =
        await import('@/lib/web-core/cloud-run-supervision-store');
      return requestCloudRunResume(run.record.operationId, {
        requestId: params.requestId,
        callerId: caller,
        ...(params.pauseResponses === undefined
          ? {}
          : { pauseResponses: params.pauseResponses }),
        ...(params.statusReasonIds === undefined
          ? {}
          : { statusReasonIds: params.statusReasonIds }),
        initiationSource: params.initiationSource,
        ...(params.persistInitiationSource === undefined
          ? {}
          : { persistInitiationSource: params.persistInitiationSource }),
      });
    },
  });
}

let production: Promise<CloudRunControls> | null = null;
export function webCoreCloudRunControls(): Promise<CloudRunControls> {
  production ??= productionControls();
  return production;
}

function withoutMeta<Params extends { readonly _meta: unknown }>(
  params: Params,
): Omit<Params, '_meta'> {
  const { _meta: _key, ...args } = params;
  return args;
}

const RESUME = DEFINITIONS['worker.pipeline.execution.resume'];
const RETRY = DEFINITIONS['worker.pipeline.execution.retry'];
const MATRIX_RETRY = DEFINITIONS['worker.pipeline.matrixJob.retry'];
const VARIANT_CANCEL = DEFINITIONS['worker.pipeline.matrixVariant.cancel'];

export function cloudRunControlOperations(
  controls: () => Promise<CloudRunControls>,
): {
  readonly 'worker.pipeline.execution.resume': WebCoreDomainOperation;
  readonly 'worker.pipeline.execution.retry': WebCoreDomainOperation;
  readonly 'worker.pipeline.matrixJob.retry': WebCoreDomainOperation;
  readonly 'worker.pipeline.matrixVariant.cancel': WebCoreDomainOperation;
} {
  return {
    'worker.pipeline.execution.resume': defineWebCoreOperation(
      'worker.pipeline.execution.resume',
      { ...RESUME, params: RESUME.params.extend(WEB_CORE_KEYED_META) },
      async ({ session, params }) =>
        (await controls()).control(session, {
          operation: 'worker.pipeline.execution.resume',
          params: withoutMeta(params),
        }),
    ),
    'worker.pipeline.execution.retry': defineWebCoreOperation(
      'worker.pipeline.execution.retry',
      { ...RETRY, params: RETRY.params.extend(WEB_CORE_KEYED_META) },
      async ({ session, params }) =>
        (await controls()).control(session, {
          operation: 'worker.pipeline.execution.retry',
          params: withoutMeta(params),
        }),
    ),
    'worker.pipeline.matrixJob.retry': defineWebCoreOperation(
      'worker.pipeline.matrixJob.retry',
      {
        ...MATRIX_RETRY,
        params: MATRIX_RETRY.params.extend(WEB_CORE_KEYED_META),
      },
      async ({ session, params }) =>
        (await controls()).control(session, {
          operation: 'worker.pipeline.matrixJob.retry',
          params: withoutMeta(params),
        }),
    ),
    'worker.pipeline.matrixVariant.cancel': defineWebCoreOperation(
      'worker.pipeline.matrixVariant.cancel',
      {
        ...VARIANT_CANCEL,
        params: VARIANT_CANCEL.params.extend(WEB_CORE_KEYED_META),
      },
      async ({ session, params }) =>
        (await controls()).control(session, {
          operation: 'worker.pipeline.matrixVariant.cancel',
          params: withoutMeta(params),
        }),
    ),
  };
}
