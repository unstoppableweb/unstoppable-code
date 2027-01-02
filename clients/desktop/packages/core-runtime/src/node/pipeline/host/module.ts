import { createHash } from 'node:crypto';
import {
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_LIST_LIMIT_MAX,
  WORKER_PIPELINE_QUERY_DEFINITIONS,
  WORKER_PIPELINE_RUNNER_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_STREAM_DEFINITIONS,
  type WorkerPipelineCapabilitiesImportParams,
  type WorkerPipelineCapabilitiesImportResult,
  type WorkerPipelineDataExportParams,
  type WorkerPipelineDataExportResult,
  type WorkerPipelineDataImportParams,
  type WorkerPipelineDataImportResult,
  type WorkerPipelineExecutionHandoffExportParams,
  type WorkerPipelineExecutionHandoffExportResult,
  type WorkerPipelineExecutionHandoffImportParams,
  type WorkerPipelineExecutionHandoffImportResult,
  type WorkerPipelineExecutionResumeParams,
  type WorkerPipelineExecutionRetryParams,
  type WorkerPipelineExecutionTranscriptExportParams,
  type WorkerPipelineExecutionTranscriptExportResult,
  type WorkerPipelineControlResult,
  type WorkerPipelineRecoveryCheckpointResult,
  type WorkerPipelineRecoverySweepParams,
  type WorkerPipelineRecoverySweepResult,
  type WorkerPipelineMatrixJobRetryParams,
  type WorkerPipelineMatrixVariantCancelParams,
  type CanopyHostExecution,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import type { RuntimeHealthCheck } from '../../../kernel/service-container';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../../runtime/errors';
import type {
  CanopyHandlerContext,
  CanopyRuntimeHandlerMaps,
} from '../../../runtime/types';
import type { ExecutionSecretSource } from '../../execution-secrets';
import {
  createPipelineOwnerChannel,
  type PipelineOwnerChannel,
} from '../execution/owner-channel';
import {
  withPipelineEventJournal,
  type PipelineEventJournal,
} from '../execution/event-journal';
import {
  createWorkerPipelineHandlers,
  pipelineCapabilitiesRefusedError,
  pipelineControlRequestReusedError,
  pipelineDataBusyError,
  pipelineExecutionNotFoundError,
  pipelineHandoffBusyError,
  pipelineHandoffRefusedError,
} from '../execution/worker-pipelines';
import {
  PipelineHostSupervisor,
  type ControlSecretEnv,
  type PipelineHostSupervisorOptions,
  type PipelineRelaunch,
} from './supervisor';

export const PIPELINE_HOST_DEFINITIONS = {
  queries: {
    'worker.pipeline.execution.get':
      WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.get'],
    'worker.pipeline.execution.list':
      WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.list'],
  },
  instructions: {
    'worker.pipeline.execution.start':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.start'
      ],
    'worker.pipeline.execution.cancel':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.cancel'
      ],
    'worker.pipeline.hostRequest.respond':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.hostRequest.respond'
      ],
  },
  streams: {
    'worker.pipeline.execution.events':
      WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.execution.events'],
    'worker.pipeline.hostRequests':
      WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.hostRequests'],
  },
};

export const PIPELINE_HOST_CONTROL_DEFINITIONS = {
  'worker.pipeline.execution.resume':
    WORKER_PIPELINE_INSTRUCTION_DEFINITIONS['worker.pipeline.execution.resume'],
  'worker.pipeline.execution.retry':
    WORKER_PIPELINE_INSTRUCTION_DEFINITIONS['worker.pipeline.execution.retry'],
  'worker.pipeline.matrixJob.retry':
    WORKER_PIPELINE_INSTRUCTION_DEFINITIONS['worker.pipeline.matrixJob.retry'],
  'worker.pipeline.matrixVariant.cancel':
    WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
      'worker.pipeline.matrixVariant.cancel'
    ],
  'worker.pipeline.recovery.checkpoint':
    WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
      'worker.pipeline.recovery.checkpoint'
    ],
  'worker.pipeline.recovery.sweep':
    WORKER_PIPELINE_INSTRUCTION_DEFINITIONS['worker.pipeline.recovery.sweep'],
};

const PIPELINE_RECOVERY_DEFINITIONS = {
  'worker.pipeline.execution.resume':
    WORKER_PIPELINE_INSTRUCTION_DEFINITIONS['worker.pipeline.execution.resume'],
  'worker.pipeline.execution.retry':
    WORKER_PIPELINE_INSTRUCTION_DEFINITIONS['worker.pipeline.execution.retry'],
};

const PIPELINE_RUNNER_ONLY_DEFINITIONS = {
  ...WORKER_PIPELINE_RUNNER_INSTRUCTION_DEFINITIONS,
  ...PIPELINE_RECOVERY_DEFINITIONS,
};

export const PIPELINE_RUNNER_DEFINITIONS = {
  queries: PIPELINE_HOST_DEFINITIONS.queries,
  instructions: {
    ...PIPELINE_HOST_DEFINITIONS.instructions,
    ...PIPELINE_RUNNER_ONLY_DEFINITIONS,
  },
  streams: PIPELINE_HOST_DEFINITIONS.streams,
};

export interface PipelineHostModuleOptions {
  readonly supervisor: Omit<PipelineHostSupervisorOptions, 'owner'>;
  readonly owner?: PipelineOwnerChannel;
  readonly secrets: ExecutionSecretSource;
  readonly targetId?: string;
  readonly journal?: PipelineEventJournal;
  readonly stopHosts?: () => Promise<void>;
  readonly health?: () => RuntimeHealthCheck;
  readonly serveControls?: boolean;
  readonly runnerOperations?: {
    readonly pipelineData: PipelineRunnerDataPort;
    readonly handoffs: PipelineRunnerHandoffPort;
    readonly transcripts: PipelineRunnerTranscriptPort;
    readonly capabilities: PipelineRunnerCapabilityPort;
  };
}

export interface PipelineRunnerDataPort {
  importData(
    params: WorkerPipelineDataImportParams,
  ): Promise<WorkerPipelineDataImportResult>;
  exportData(
    params: WorkerPipelineDataExportParams,
  ): Promise<WorkerPipelineDataExportResult>;
}

export interface PipelineRunnerHandoffPort {
  exportHandoff(
    params: WorkerPipelineExecutionHandoffExportParams,
  ): Promise<WorkerPipelineExecutionHandoffExportResult>;
  importHandoff(
    params: WorkerPipelineExecutionHandoffImportParams,
    context: { readonly leaseHeld: () => boolean },
  ): Promise<WorkerPipelineExecutionHandoffImportResult>;
}

export interface PipelineRunnerTranscriptPort {
  exportTranscript(
    params: WorkerPipelineExecutionTranscriptExportParams,
  ): Promise<WorkerPipelineExecutionTranscriptExportResult>;
}

export interface PipelineRunnerCapabilityPort {
  importCapabilities(
    params: WorkerPipelineCapabilitiesImportParams,
    context: { readonly leaseHeld: () => boolean },
  ): Promise<WorkerPipelineCapabilitiesImportResult>;
}

export type PipelineHostHandlers = CanopyRuntimeHandlerMaps<
  (typeof PIPELINE_HOST_DEFINITIONS)['queries'],
  (typeof PIPELINE_HOST_DEFINITIONS)['instructions'],
  (typeof PIPELINE_HOST_DEFINITIONS)['streams']
>;

export type PipelineRunnerOnlyHandlers = CanopyRuntimeHandlerMaps<
  Record<never, never>,
  typeof PIPELINE_RUNNER_ONLY_DEFINITIONS,
  Record<never, never>
>['instructions'];

export interface PipelineHostModule {
  readonly module: RuntimeModule;
  readonly handlers: PipelineHostHandlers;
  readonly runnerHandlers: PipelineRunnerOnlyHandlers | null;
  readonly supervisor: PipelineHostSupervisor;
  readonly owner: PipelineOwnerChannel;
}

type WithReceipt<Result> = (
  operation: string,
  params: { readonly requestId: string },
  run: () => Promise<Result>,
) => Promise<Result>;

function callEndSignal(context: CanopyHandlerContext): AbortSignal {
  const { deadlineAt } = context.metadata;
  const deadline = deadlineAt === undefined ? NaN : Date.parse(deadlineAt);
  if (Number.isNaN(deadline)) return context.signal;
  return AbortSignal.any([
    context.signal,
    AbortSignal.timeout(Math.max(0, deadline - Date.now())),
  ]);
}

function createReceipts<Result>(conflict: () => Error): WithReceipt<Result> {
  interface ReceiptEntry {
    fingerprint: string;
    result: Result;
  }
  interface InFlightEntry {
    fingerprint: string;
    promise: Promise<Result>;
  }
  const RECEIPTS_MAX = 256;
  const receipts = new Map<string, ReceiptEntry>();
  const inFlight = new Map<string, InFlightEntry>();
  return (
    operation: string,
    params: { readonly requestId: string },
    run: () => Promise<Result>,
  ): Promise<Result> => {
    const { requestId } = params;
    const fingerprint = createHash('sha256')
      .update(
        stableStringify({
          operation,
          params: Object.fromEntries(
            Object.entries(params).filter(([name]) => name !== '_meta'),
          ),
        }),
      )
      .digest('hex');
    const known = receipts.get(requestId) ?? inFlight.get(requestId);
    if (known && known.fingerprint !== fingerprint)
      return Promise.reject(conflict());
    const cached = receipts.get(requestId);
    if (cached) return Promise.resolve(cached.result);
    const existing = inFlight.get(requestId);
    if (existing) return existing.promise;
    const p = run().then(
      (result) => {
        inFlight.delete(requestId);
        receipts.set(requestId, { fingerprint, result });
        if (receipts.size > RECEIPTS_MAX) {
          const oldest = receipts.keys().next();
          if (!oldest.done) receipts.delete(oldest.value);
        }
        return result;
      },
      (err: unknown) => {
        inFlight.delete(requestId);
        throw err;
      },
    );
    inFlight.set(requestId, { fingerprint, promise: p });
    return p;
  };
}

function recoveryRequestConflict(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message: 'This request ID was already used for a different request.',
    retry: { kind: 'never' },
  });
}

export function createPipelineHostModule(
  options: PipelineHostModuleOptions,
): PipelineHostModule {
  const owner = options.owner ?? createPipelineOwnerChannel();
  const supervisor = new PipelineHostSupervisor({
    ...options.supervisor,
    owner,
  });
  const { journal } = options;
  const all = createWorkerPipelineHandlers(
    journal ? withPipelineEventJournal(supervisor, journal) : supervisor,
    {
      secrets: options.secrets,
      ...(options.targetId !== undefined && { targetId: options.targetId }),
      ...(journal && { journal }),
    },
  );
  const handlers = {
    queries: {
      'worker.pipeline.execution.get':
        all.queries['worker.pipeline.execution.get'],
      'worker.pipeline.execution.list':
        all.queries['worker.pipeline.execution.list'],
    },
    instructions: {
      'worker.pipeline.execution.start':
        all.instructions['worker.pipeline.execution.start'],
      'worker.pipeline.execution.cancel':
        all.instructions['worker.pipeline.execution.cancel'],
      'worker.pipeline.hostRequest.respond':
        owner.handlers.instructions['worker.pipeline.hostRequest.respond'],
    },
    streams: {
      'worker.pipeline.execution.events':
        all.streams['worker.pipeline.execution.events'],
      'worker.pipeline.hostRequests':
        owner.handlers.streams['worker.pipeline.hostRequests'],
    },
  };
  const refuseWhileRunning = async (data: {
    readonly owner: string;
    readonly pipelineId: string;
  }): Promise<void> => {
    const page = await supervisor.list({
      owner: data.owner,
      pipelineId: data.pipelineId,
      statuses: ['pending', 'running'],
      detail: false,
      after: null,
      limit: WORKER_PIPELINE_LIST_LIMIT_MAX,
    });
    for (const { execution } of page.executions) {
      const current = await supervisor.get(execution.executionId);
      if (current?.status === 'pending' || current?.status === 'running')
        throw pipelineDataBusyError();
    }
  };
  const refuseWhileLive = async (executionId: string): Promise<boolean> => {
    const current = await supervisor.get(executionId);
    if (current?.status === 'pending' || current?.status === 'running')
      throw pipelineHandoffBusyError();
    return current !== null;
  };
  const withReceipt = createReceipts<WorkerPipelineControlResult>(
    pipelineControlRequestReusedError,
  );
  const withCheckpoint = createReceipts<WorkerPipelineRecoveryCheckpointResult>(
    recoveryRequestConflict,
  );
  const withSweep = createReceipts<WorkerPipelineRecoverySweepResult>(
    recoveryRequestConflict,
  );
  interface SweepCalls {
    readonly request: string;
    live: number;
    readonly detach: (() => void)[];
  }
  const sweepCalls = new Map<string, SweepCalls>();
  const sweepRequestOf = (params: WorkerPipelineRecoverySweepParams): string =>
    stableStringify(
      Object.fromEntries(
        Object.entries(params).filter(([name]) => name !== '_meta'),
      ),
    );
  const joinSweep = (calls: SweepCalls, signal: AbortSignal): void => {
    calls.live += 1;
    const ended = (): void => {
      calls.live -= 1;
    };
    signal.addEventListener('abort', ended, { once: true });
    calls.detach.push(() => signal.removeEventListener('abort', ended));
  };
  type ControlContext = {
    readonly signal: AbortSignal;
    readonly execution?: CanopyHostExecution;
  };
  const secretsOf = ({ execution }: ControlContext): ControlSecretEnv =>
    execution?.pipelineControl && {
      ...execution.pipelineControl,
      processEnvironment: execution.childEnvironment,
    };
  const relaunchOf = ({
    execution,
  }: ControlContext): PipelineRelaunch | undefined =>
    execution?.pipelineLaunch && {
      ...execution,
      pipelineLaunch: execution.pipelineLaunch,
    };
  const controlHandlers = options.serveControls
    ? {
        'worker.pipeline.execution.resume': (
          params: WorkerPipelineExecutionResumeParams,
          context: ControlContext,
        ): Promise<WorkerPipelineControlResult> =>
          withReceipt('worker.pipeline.execution.resume', params, () =>
            supervisor.controlLocalRun(
              { operation: 'worker.pipeline.execution.resume', params },
              context.signal,
              secretsOf(context),
              relaunchOf(context),
            ),
          ),
        'worker.pipeline.execution.retry': (
          params: WorkerPipelineExecutionRetryParams,
          context: ControlContext,
        ): Promise<WorkerPipelineControlResult> =>
          withReceipt('worker.pipeline.execution.retry', params, () =>
            supervisor.controlLocalRun(
              { operation: 'worker.pipeline.execution.retry', params },
              context.signal,
              secretsOf(context),
              relaunchOf(context),
            ),
          ),
        'worker.pipeline.matrixJob.retry': (
          params: WorkerPipelineMatrixJobRetryParams,
          context: ControlContext,
        ): Promise<WorkerPipelineControlResult> =>
          withReceipt('worker.pipeline.matrixJob.retry', params, () =>
            supervisor.retryJobLocal(
              params,
              context.signal,
              secretsOf(context),
              relaunchOf(context),
            ),
          ),
        'worker.pipeline.matrixVariant.cancel': (
          params: WorkerPipelineMatrixVariantCancelParams,
          context: ControlContext,
        ): Promise<WorkerPipelineControlResult> =>
          withReceipt('worker.pipeline.matrixVariant.cancel', params, () =>
            supervisor.cancelVariantLocal(
              params,
              context.signal,
              secretsOf(context),
              relaunchOf(context),
            ),
          ),
        'worker.pipeline.recovery.checkpoint': (
          params: { requestId: string },
          context: CanopyHandlerContext,
        ): Promise<WorkerPipelineRecoveryCheckpointResult> =>
          withCheckpoint('worker.pipeline.recovery.checkpoint', params, () =>
            supervisor.checkpointOwner(callEndSignal(context)),
          ),
        'worker.pipeline.recovery.sweep': (
          params: WorkerPipelineRecoverySweepParams,
          context: CanopyHandlerContext,
        ): Promise<WorkerPipelineRecoverySweepResult> => {
          if (context.signal.aborted)
            return Promise.reject(canopyCancelledError());
          const send = (): Promise<WorkerPipelineRecoverySweepResult> => {
            const shared = sweepCalls.get(params.requestId);
            if (shared?.request === sweepRequestOf(params))
              joinSweep(shared, context.signal);
            return withSweep('worker.pipeline.recovery.sweep', params, () => {
              const calls: SweepCalls = {
                request: sweepRequestOf(params),
                live: 0,
                detach: [],
              };
              sweepCalls.set(params.requestId, calls);
              joinSweep(calls, context.signal);
              return supervisor
                .sweep(params, () => calls.live === 0)
                .finally(() => {
                  sweepCalls.delete(params.requestId);
                  for (const detach of calls.detach) detach();
                });
            });
          };
          return send().catch((error: unknown) => {
            if (
              context.signal.aborted ||
              !(error instanceof CanopyOperationError) ||
              error.payload.kind !== 'cancelled'
            )
              throw error;
            return send();
          });
        },
      }
    : null;
  const runnerOperations = options.runnerOperations;
  const runnerHandlers: PipelineRunnerOnlyHandlers | null = runnerOperations
    ? {
        'worker.pipeline.execution.checkpoint': async (
          { executionId, drainMs },
          context,
        ) => {
          if (context.signal.aborted) throw canopyCancelledError();
          return {
            execution: await supervisor.checkpointExecution({
              executionId,
              drainMs,
            }),
          };
        },
        'worker.pipeline.execution.resume':
          all.instructions['worker.pipeline.execution.resume'],
        'worker.pipeline.execution.retry':
          all.instructions['worker.pipeline.execution.retry'],
        'worker.pipeline.data.import': async (params) => {
          await refuseWhileRunning(params);
          return runnerOperations.pipelineData.importData(params);
        },
        'worker.pipeline.data.export': async (params) => {
          await refuseWhileRunning(params);
          return runnerOperations.pipelineData.exportData(params);
        },
        'worker.pipeline.execution.handoff.export': async (params) => {
          if (!(await refuseWhileLive(params.executionId)))
            throw pipelineExecutionNotFoundError();
          return runnerOperations.handoffs.exportHandoff(params);
        },
        'worker.pipeline.execution.handoff.import': async (params) => {
          if (!supervisor.leaseHeld())
            throw pipelineHandoffRefusedError("This runner's lease has ended.");
          await refuseWhileLive(params.executionId);
          return runnerOperations.handoffs.importHandoff(params, {
            leaseHeld: () => supervisor.leaseHeld(),
          });
        },
        'worker.pipeline.execution.transcript.export': async (params) => {
          if ((await supervisor.get(params.executionId)) === null)
            throw pipelineExecutionNotFoundError();
          return runnerOperations.transcripts.exportTranscript(params);
        },
        'worker.pipeline.capabilities.import': (params) => {
          if (!supervisor.leaseHeld())
            throw pipelineCapabilitiesRefusedError(
              "This runner's lease has ended.",
            );
          return runnerOperations.capabilities.importCapabilities(params, {
            leaseHeld: () => supervisor.leaseHeld(),
          });
        },
      }
    : null;
  const module = defineRuntimeModule({
    name: 'worker.pipeline',
    plane: 'worker',
    services: [
      {
        name: 'worker.pipeline.host',
        plane: 'worker',
        ...(options.health && { health: options.health }),
        stop: {
          5: async (): Promise<void> => {
            await supervisor.stop();
            await options.stopHosts?.();
          },
        },
      },
    ],
    ...(runnerHandlers
      ? {
          definitions: PIPELINE_RUNNER_DEFINITIONS,
          handlers: {
            ...handlers,
            instructions: { ...handlers.instructions, ...runnerHandlers },
          },
        }
      : controlHandlers
        ? {
            definitions: {
              ...PIPELINE_HOST_DEFINITIONS,
              instructions: {
                ...PIPELINE_HOST_DEFINITIONS.instructions,
                ...PIPELINE_HOST_CONTROL_DEFINITIONS,
              },
            },
            handlers: {
              ...handlers,
              instructions: { ...handlers.instructions, ...controlHandlers },
            },
          }
        : { definitions: PIPELINE_HOST_DEFINITIONS, handlers }),
  });
  return { module, handlers, runnerHandlers, supervisor, owner };
}
