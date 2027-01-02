import {
  NO_EXECUTION_SECRETS,
  redeemExecutionSecrets,
  type ExecutionSecretSource,
  type RedeemedExecutionSecrets,
} from '../../execution-secrets';
import {
  PIPELINE_SANDBOX_WORKER_ERROR_CODES,
  type PipelineSandboxErrorCode,
  WORKER_PIPELINE_NOTIFICATION_BODY_MAX_LENGTH,
  WORKER_PIPELINE_NOTIFICATION_TITLE_MAX_LENGTH,
  WORKER_PIPELINE_OUTPUT_ITEM_MAX_LENGTH,
  WORKER_PIPELINE_TERMINAL_STATUSES,
  type CanopyInstructionHandler,
  type CanopyQueryHandler,
  type CanopyStreamHandlerMap,
  type WorkerPipelineCancelMode,
  type WorkerPipelineControlResult,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionEventsItem,
  type WorkerPipelineExecutionListParams,
  type WorkerPipelineExecutionListResult,
  type WorkerPipelineExecutionResult,
  type WorkerPipelineExecutionResumeParams,
  type WorkerPipelineExecutionView,
  type WorkerPipelineExecutionRetryParams,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineMatrixJobRetryParams,
  type WorkerPipelineRecoveryCheckpointResult,
  type WorkerPipelineRecoverySweepParams,
  type WorkerPipelineRecoverySweepResult,
  type WorkerPipelineMatrixVariantCancelParams,
  type WorkerPipelineWithoutAppRefusalDetails,
  WorkerPipelineWithoutAppRefusalDetailsSchema,
  type CanopyErrorPayload,
  type CanopyHostExecution,
  type CanopyStreamCursor,
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  WORKER_PIPELINE_LIST_LIMIT_DEFAULT,
} from '@canopy/protocol/canopy-core';

import type { PipelineHostErrorFacts } from '../host/protocol';
import {
  CanopyOperationError,
  canopyInternalError,
  canopyInvalidArgumentError,
  type SpawnFailureDetails,
} from '../../../runtime/errors';
import type {
  CanopyHandlerContext,
  CanopyStreamSink,
} from '../../../runtime/types';
import { isRecord } from '../../type-guards';
import type {
  PipelineEventJournal,
  PipelineEventJournalEntry,
} from './event-journal';

export interface PipelineExecutionNotification {
  readonly stepId: string;
  readonly title: string;
  readonly body: string;
}

export interface PipelineExecutionObserver {
  onExecution(event: string, execution: WorkerPipelineExecution): void;
  onOutput(output: {
    jobId: string;
    stepId: string;
    attempt?: number;
    iteration?: number;
    stream: 'stdout' | 'stderr';
    text: string;
  }): void;
  onNotification?(notification: PipelineExecutionNotification): boolean;
  onChild?(event: string, execution: WorkerPipelineExecution): void;
  onEnd?(error: CanopyErrorPayload): void;
}

export type PipelineControlRequest =
  | {
      operation: 'worker.pipeline.execution.resume';
      params: WorkerPipelineExecutionResumeParams;
    }
  | {
      operation: 'worker.pipeline.execution.retry';
      params: WorkerPipelineExecutionRetryParams;
    }
  | {
      operation: 'worker.pipeline.matrixJob.retry';
      params: WorkerPipelineMatrixJobRetryParams;
    }
  | {
      operation: 'worker.pipeline.matrixVariant.cancel';
      params: WorkerPipelineMatrixVariantCancelParams;
    };

export type PipelineControlOperation = PipelineControlRequest['operation'];

export interface PipelineExecutionListPosition {
  readonly startedAt: string;
  readonly executionId: string;
}

export interface PipelineExecutionListQuery {
  readonly workspaceId?: string;
  readonly worktreeId?: string;
  readonly owner?: string;
  readonly pipelineId?: string;
  readonly runScopes?: readonly WorkerPipelineExecution['runScope'][];
  readonly statuses?: readonly WorkerPipelineExecution['status'][];
  readonly detail: boolean;
  readonly after: PipelineExecutionListPosition | null;
  readonly limit: number;
}

export interface PipelineExecutionListPage {
  readonly executions: readonly WorkerPipelineExecutionView[];
  readonly more: boolean;
}

export interface PipelineExecutionWorker {
  readonly portableLaunches?: boolean;
  admitStart?(
    params: WorkerPipelineExecutionStartParams,
    execution?: CanopyHostExecution,
  ): Promise<WorkerPipelineExecution | null>;
  adoptStart?(
    params: WorkerPipelineExecutionStartParams,
    stored: WorkerPipelineExecution,
  ): Promise<WorkerPipelineExecution>;
  start(
    params: WorkerPipelineExecutionStartParams,
    signal: AbortSignal,
    secrets: RedeemedExecutionSecrets,
    execution?: CanopyHostExecution,
  ): Promise<WorkerPipelineExecution>;
  control(
    request: PipelineControlRequest,
    signal: AbortSignal,
    secrets: RedeemedExecutionSecrets,
  ): Promise<WorkerPipelineControlResult>;
  sweep(
    params: WorkerPipelineRecoverySweepParams,
  ): Promise<WorkerPipelineRecoverySweepResult>;
  checkpoint(params: {
    requestId: string;
  }): Promise<WorkerPipelineRecoveryCheckpointResult>;
  get(executionId: string): Promise<WorkerPipelineExecution | null>;
  inspect(executionId: string): Promise<WorkerPipelineExecutionView | null>;
  list(query: PipelineExecutionListQuery): Promise<PipelineExecutionListPage>;
  cancel(
    executionId: string,
    mode: WorkerPipelineCancelMode,
  ): Promise<WorkerPipelineExecution>;
  observe(
    executionId: string,
    observer: PipelineExecutionObserver,
  ): (() => void) | null;
  takeNotifications?(
    executionId: string,
  ): readonly PipelineExecutionNotification[];
}

export function pipelineExecutionNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'worker.pipeline.executionNotFound',
    message: 'This workflow run does not exist.',
    retry: { kind: 'never' },
  });
}

export function pipelineLaunchUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.pipeline.launchUnavailable',
    message: 'Core has not prepared this workflow run.',
    retry: { kind: 'never' },
  });
}

export function pipelineLaunchRefusedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'worker.pipeline.launchRefused',
    message: 'This workflow run cannot run in the background service.',
    retry: { kind: 'never' },
  });
}

const PACKAGE_REFUSALS = {
  unapproved:
    "Couldn't run this workflow because its package isn't installed on this computer. Reinstall the workflow, then run it again.",
  changed:
    "Couldn't run this workflow because its package is missing files or has changed. Reinstall the workflow, then run it again.",
} as const;

export function pipelinePackageRefusedError(
  reason: keyof typeof PACKAGE_REFUSALS,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.pipeline.packageRefused',
    message: PACKAGE_REFUSALS[reason],
    retry: { kind: 'never' },
  });
}

export function pipelinePackageUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'worker.pipeline.packageUnavailable',
    message:
      "Couldn't check this workflow's package. Check your connection, then run it again.",
    retry: { kind: 'never' },
  });
}

export const PIPELINE_REMOTE_OWNER_RETRY_DELAY_MS = 1_000;

export function pipelineOwnerUnavailableError(
  { retryable }: { readonly retryable: boolean } = { retryable: false },
  details?: WorkerPipelineWithoutAppRefusalDetails,
): CanopyOperationError {
  const reason = details?.reason;
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'worker.pipeline.ownerUnavailable',
    message:
      reason === 'tracked_plan'
        ? 'Tracked plans need the desktop app. Open the app and try again.'
        : reason === 'membership_pending'
          ? "Couldn't check organization membership. Try again."
          : 'The app is not connected to the background workflow service.',
    ...(details && {
      details: {
        reason: details.reason,
        ...(details.detail !== undefined && { detail: details.detail }),
      },
    }),
    retry: retryable
      ? {
          kind: 'same_idempotency_key',
          delayMs: PIPELINE_REMOTE_OWNER_RETRY_DELAY_MS,
        }
      : { kind: 'never' },
  });
}

export function pipelineWithoutAppRefusal(
  error: unknown,
): WorkerPipelineWithoutAppRefusalDetails | undefined {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.code !== 'worker.pipeline.ownerUnavailable'
  )
    return undefined;
  const details = WorkerPipelineWithoutAppRefusalDetailsSchema.safeParse(
    error.payload.details,
  );
  return details.success ? details.data : undefined;
}

export function pipelinePortableLaunchRefusedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'worker.pipeline.launchRefused',
    message: 'This worker does not run portable workflow starts.',
    retry: { kind: 'never' },
  });
}

export function pipelineModelStepsUnsupportedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'worker.pipeline.modelStepsUnsupported',
    message:
      'This workflow has steps that call a model, so it runs in the app.',
    retry: { kind: 'never' },
  });
}

export function pipelineServiceLoginRefusedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'worker.pipeline.modelStepsUnsupported',
    message:
      "Couldn't start this workflow because steps that use a model can't run on the background service's own login yet. Remove those steps to run it.",
    retry: { kind: 'never' },
  });
}

export function pipelineAgentStepsRefusedError(
  { code, reason }: { readonly code: string; readonly reason: string },
  phase: 'start' | 'retained',
): CanopyOperationError {
  const starts = phase === 'start';
  return new CanopyOperationError({
    kind: starts ? 'capability_unavailable' : 'failed_precondition',
    code: starts
      ? 'worker.pipeline.modelStepsUnsupported'
      : 'worker.pipeline.controlFailed',
    message: reason,
    details: { reason: code },
    retry: { kind: 'never' },
  });
}

const REVIEW_ACCOUNT_REFUSALS = {
  missing: 'review_account_missing',
  unusable: 'review_account_unusable',
} as const;
export type PipelineReviewAccountRefusal = keyof typeof REVIEW_ACCOUNT_REFUSALS;

export function pipelineReviewAccountRefusedError(
  refusal: PipelineReviewAccountRefusal,
  message: string,
  phase: 'start' | 'retained',
): CanopyOperationError {
  const reason = REVIEW_ACCOUNT_REFUSALS[refusal];
  if (refusal === 'unusable' && phase === 'start')
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'worker.pipeline.startFailed',
      message,
      details: { reason },
      retry: { kind: 'never' },
    });
  return pipelineAgentStepsRefusedError(
    { code: reason, reason: message },
    phase,
  );
}

export function pipelineReviewAccountRefusal({
  code,
  details,
}: Pick<CanopyErrorPayload, 'code' | 'details'>):
  | PipelineReviewAccountRefusal
  | undefined {
  if (!isRecord(details)) return undefined;
  if (
    code === 'worker.pipeline.modelStepsUnsupported' &&
    details.reason === REVIEW_ACCOUNT_REFUSALS.missing
  )
    return 'missing';
  return code === 'worker.pipeline.startFailed' &&
    details.reason === REVIEW_ACCOUNT_REFUSALS.unusable
    ? 'unusable'
    : undefined;
}

export function isPipelineReviewAccountUnusable(
  error: unknown,
): error is CanopyOperationError {
  return (
    error instanceof CanopyOperationError &&
    isRecord(error.payload.details) &&
    error.payload.details.reason === REVIEW_ACCOUNT_REFUSALS.unusable
  );
}

export function pipelineAgentStepsRefusal(error: unknown): string | undefined {
  if (!(error instanceof CanopyOperationError)) return undefined;
  const { code, message, details } = error.payload;
  if (pipelineReviewAccountRefusal(error.payload)) return message;
  return code === 'worker.pipeline.modelStepsUnsupported' &&
    isRecord(details) &&
    typeof details.reason === 'string'
    ? message
    : undefined;
}

export function pipelineHostUnavailableError(
  details?: SpawnFailureDetails,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'worker.pipeline.hostUnavailable',
    message: 'The background workflow service could not start.',
    ...(details && { details: { ...details } }),
    retry: { kind: 'never' },
  });
}

export function pipelineHostLostError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'worker.pipeline.hostLost',
    message:
      'The background workflow service stopped while this run was in progress.',
    retry: { kind: 'never' },
  });
}

export function pipelineInvalidCursorError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'worker.pipeline.invalidCursor',
    message: 'This page of workflow runs is no longer available.',
    retry: { kind: 'never' },
  });
}

export function pipelineSnapshotRequiredError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.pipeline.snapshotRequired',
    message:
      "This workflow run's earlier events are no longer available. Read the run again.",
    retry: { kind: 'after_refresh', resource: 'worker.pipeline.execution' },
  });
}

export function pipelineTargetUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'worker.pipeline.targetUnavailable',
    message: 'The selected workflow worker is unavailable.',
    retry: { kind: 'never' },
  });
}

export function encodePipelineListCursor(
  position: PipelineExecutionListPosition,
): string {
  return Buffer.from(
    JSON.stringify([position.startedAt, position.executionId]),
  ).toString('base64url');
}

export function decodePipelineListCursor(
  cursor: string,
): PipelineExecutionListPosition {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw pipelineInvalidCursorError();
  }
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== 'string' ||
    Number.isNaN(Date.parse(value[0])) ||
    typeof value[1] !== 'string' ||
    value[1].length === 0 ||
    value[1].length > 512
  )
    throw pipelineInvalidCursorError();
  return { startedAt: value[0], executionId: value[1] };
}

export function pipelineListQueryOf(
  params: WorkerPipelineExecutionListParams,
  targetId: string,
): PipelineExecutionListQuery {
  const { scope } = params;
  if (scope?.targetId !== undefined && scope.targetId !== targetId)
    throw pipelineTargetUnavailableError();
  return {
    ...(scope?.workspaceId !== undefined && {
      workspaceId: scope.workspaceId,
    }),
    ...(scope?.worktreeId !== undefined && { worktreeId: scope.worktreeId }),
    ...(params.owner !== undefined && { owner: params.owner }),
    ...(params.pipelineId !== undefined && { pipelineId: params.pipelineId }),
    ...(params.runScopes !== undefined && { runScopes: params.runScopes }),
    ...(params.statuses !== undefined && { statuses: params.statuses }),
    detail: params.detail === true,
    after:
      params.cursor === undefined
        ? null
        : decodePipelineListCursor(params.cursor),
    limit: params.limit ?? WORKER_PIPELINE_LIST_LIMIT_DEFAULT,
  };
}

export function pipelineListResultOf(
  page: PipelineExecutionListPage,
): WorkerPipelineExecutionListResult {
  const last = page.executions[page.executions.length - 1];
  return {
    executions: [...page.executions],
    nextCursor:
      page.more && last
        ? encodePipelineListCursor({
            startedAt: last.execution.startedAt,
            executionId: last.execution.executionId,
          })
        : null,
  };
}

export class PipelineDrainTimeoutError extends Error {
  constructor() {
    super('The workflow run is still stopping.');
    this.name = 'PipelineDrainTimeoutError';
  }
}

export function pipelineDrainTimedOutError(
  cause: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'deadline_exceeded',
      code: 'worker.pipeline.drainTimedOut',
      message: 'The workflow run is still stopping.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

const PIPELINE_SANDBOX_GUIDANCE: Record<PipelineSandboxErrorCode, string> = {
  invalid_sandbox_state:
    'Local sandbox settings are invalid. Review them in the desktop app before trying again.',
  sandbox_state_unavailable:
    'Local sandbox settings are unavailable. Check that the desktop app data is accessible before trying again.',
  unsafe_sandbox_path:
    'Local sandbox storage or a requested path is unsafe. Review local sandbox settings before trying again.',
  sandbox_worktree_required:
    'Choose a worktree to run this workflow with Local sandbox.',
};

export function pipelineSandboxAdmissionError(
  code: PipelineSandboxErrorCode,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: PIPELINE_SANDBOX_WORKER_ERROR_CODES[code],
    message: PIPELINE_SANDBOX_GUIDANCE[code],
    retry: { kind: 'never' },
  });
}

export function pipelineStartFailedError(
  cause: unknown,
  details?: PipelineHostErrorFacts,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'worker.pipeline.startFailed',
      message: 'The workflow run could not start.',
      ...(details && { details: { ...details } }),
      retry: { kind: 'never' },
    },
    cause,
  );
}

const WORKFLOW_REFUSED = 'workflow';

export function pipelineWorkflowRefusedError(
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.pipeline.startFailed',
    message,
    details: { refused: WORKFLOW_REFUSED },
    retry: { kind: 'never' },
  });
}

export function isPipelineWorkflowRefusal({
  code,
  details,
}: CanopyErrorPayload): boolean {
  return (
    code === 'worker.pipeline.startFailed' &&
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'refused') === WORKFLOW_REFUSED
  );
}

const PAIRED_DEVICE_REFUSED = 'paired_device';

export function pipelinePairedDeviceRefusedError(
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.pipeline.controlFailed',
    message,
    details: { refused: PAIRED_DEVICE_REFUSED },
    retry: { kind: 'never' },
  });
}

export function isPipelinePairedDeviceRefusal({
  code,
  details,
}: CanopyErrorPayload): boolean {
  return (
    code === 'worker.pipeline.controlFailed' &&
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'refused') === PAIRED_DEVICE_REFUSED
  );
}

export function pipelineControlRequestReusedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'worker.pipeline.controlFailed',
    message: 'This request ID was already used for a different request.',
    details: { receipt: 'key-reused' },
    retry: { kind: 'never' },
  });
}

export function pipelineRunChangedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'worker.pipeline.controlFailed',
    message:
      'This workflow run changed, so nothing was started. Check the run, then try again.',
    details: { claim: 'run-changed' },
    retry: { kind: 'after_refresh', resource: 'worker.pipeline.execution.get' },
  });
}

export function pipelineControlFailedError(
  cause: unknown,
  details?: PipelineHostErrorFacts,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'worker.pipeline.controlFailed',
      message: 'The workflow run could not be changed.',
      ...(details && { details: { ...details } }),
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function pipelineCancelFailedError(
  cause: unknown,
  details?: PipelineHostErrorFacts,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'internal',
      message: 'The operation failed.',
      ...(details && { details: { ...details } }),
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function pipelineCheckpointFailedError(
  cause: unknown,
  details?: PipelineHostErrorFacts,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'worker.pipeline.checkpointFailed',
      message: 'Some workflow runs could not be paused.',
      ...(details && { details: { ...details } }),
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function pipelineDataBusyError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.pipeline.dataBusy',
    message: "This workflow's data is in use by a run or a restore.",
    retry: { kind: 'never' },
  });
}

export function pipelineDataRefusedError(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      code: 'worker.pipeline.dataRefused',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function pipelineDataSnapshotGoneError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.pipeline.dataSnapshotGone',
    message: "This workflow's data snapshot is gone. Export it again.",
    retry: { kind: 'never' },
  });
}

export function pipelineHandoffBusyError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.pipeline.handoffBusy',
    message: 'This workflow run is running or being restored.',
    retry: { kind: 'never' },
  });
}

export function pipelineHandoffRefusedError(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      code: 'worker.pipeline.handoffRefused',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function pipelineHandoffSnapshotGoneError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.pipeline.handoffSnapshotGone',
    message: "This workflow run's handoff snapshot is gone. Export it again.",
    retry: { kind: 'never' },
  });
}

export function pipelineTranscriptNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'worker.pipeline.transcriptNotFound',
    message: 'This step has no transcript.',
    retry: { kind: 'never' },
  });
}

export function pipelineTranscriptRefusedError(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      code: 'worker.pipeline.transcriptRefused',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function pipelineCapabilitiesRefusedError(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      code: 'worker.pipeline.capabilitiesRefused',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function pipelineTranscriptSnapshotGoneError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.pipeline.transcriptSnapshotGone',
    message: "This step's transcript changed. Export it again.",
    retry: { kind: 'never' },
  });
}

const TERMINAL: ReadonlySet<string> = new Set(
  WORKER_PIPELINE_TERMINAL_STATUSES,
);

export function isTerminalPipelineExecution(
  execution: WorkerPipelineExecution,
): boolean {
  return TERMINAL.has(execution.status);
}

export interface PipelineOutputBudget {
  readonly items: number;
  readonly windowMs: number;
  readonly backlog: number;
}

const PORTABLE_START_RECEIPTS_MAX = 1_024;

const HELD_UPDATE_RETRY_MS = 50;

export const DEFAULT_PIPELINE_OUTPUT_BUDGET: PipelineOutputBudget = {
  items: 200,
  windowMs: 1_000,
  backlog: 256,
};

export interface WorkerPipelineHandlers {
  queries: {
    'worker.pipeline.execution.get': CanopyQueryHandler<
      'worker.pipeline.execution.get',
      CanopyHandlerContext
    >;
    'worker.pipeline.execution.list': CanopyQueryHandler<
      'worker.pipeline.execution.list',
      CanopyHandlerContext
    >;
  };
  instructions: {
    'worker.pipeline.execution.start': CanopyInstructionHandler<
      'worker.pipeline.execution.start',
      CanopyHandlerContext
    >;
    'worker.pipeline.execution.cancel': CanopyInstructionHandler<
      'worker.pipeline.execution.cancel',
      CanopyHandlerContext
    >;
    'worker.pipeline.recovery.sweep': CanopyInstructionHandler<
      'worker.pipeline.recovery.sweep',
      CanopyHandlerContext
    >;
    'worker.pipeline.recovery.checkpoint': CanopyInstructionHandler<
      'worker.pipeline.recovery.checkpoint',
      CanopyHandlerContext
    >;
  } & {
    [N in PipelineControlOperation]: CanopyInstructionHandler<
      N,
      CanopyHandlerContext
    >;
  };
  streams: Pick<
    CanopyStreamHandlerMap<CanopyHandlerContext>,
    'worker.pipeline.execution.events'
  >;
}

export function createWorkerPipelineHandlers(
  worker: PipelineExecutionWorker,
  options: {
    secrets: ExecutionSecretSource;
    budget?: PipelineOutputBudget;
    now?: () => number;
    targetId?: string;
    journal?: PipelineEventJournal;
  },
): WorkerPipelineHandlers {
  const budget = options.budget ?? DEFAULT_PIPELINE_OUTPUT_BUDGET;
  const now = options.now ?? Date.now;
  const portableStarts = new Map<string, Promise<WorkerPipelineExecution>>();
  const targetId = options.targetId ?? CANOPY_IN_PROCESS_WORKER_TARGET_ID;
  const controls = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly result: Promise<WorkerPipelineControlResult>;
    }
  >();
  const redeemedControl = async (
    request: Extract<
      PipelineControlRequest,
      {
        operation:
          | 'worker.pipeline.execution.resume'
          | 'worker.pipeline.execution.retry';
      }
    >,
    signal: AbortSignal,
  ): Promise<WorkerPipelineControlResult> =>
    worker.control(
      request,
      signal,
      await redeemExecutionSecrets(
        options.secrets,
        { operation: request.operation, key: request.params.requestId },
        request.params.secrets,
        signal,
      ),
    );
  const controlOnce = async (
    request: Parameters<typeof redeemedControl>[0],
    signal: AbortSignal,
  ): Promise<WorkerPipelineControlResult> => {
    if (worker.portableLaunches !== true)
      return redeemedControl(request, signal);
    const { requestId } = request.params;
    const fingerprint = JSON.stringify(request);
    const receipt = controls.get(requestId);
    if (receipt) {
      if (receipt.fingerprint !== fingerprint)
        throw canopyInvalidArgumentError(
          'This workflow control was already requested with other details.',
        );
      return receipt.result;
    }
    const result = redeemedControl(request, signal);
    controls.set(requestId, { fingerprint, result });
    const oldest = controls.keys().next();
    if (controls.size > PORTABLE_START_RECEIPTS_MAX && !oldest.done)
      controls.delete(oldest.value);
    try {
      return await result;
    } catch (error) {
      if (controls.get(requestId)?.result === result)
        controls.delete(requestId);
      throw error;
    }
  };
  return {
    queries: {
      'worker.pipeline.execution.get': async ({
        executionId,
        detail,
      }): Promise<WorkerPipelineExecutionView> => {
        if (detail) {
          const view = await worker.inspect(executionId);
          if (!view) throw pipelineExecutionNotFoundError();
          return view;
        }
        const execution = await worker.get(executionId);
        if (!execution) throw pipelineExecutionNotFoundError();
        return { execution };
      },
      'worker.pipeline.execution.list': async (
        params,
      ): Promise<WorkerPipelineExecutionListResult> =>
        pipelineListResultOf(
          await worker.list(pipelineListQueryOf(params, targetId)),
        ),
    },
    instructions: {
      'worker.pipeline.execution.start': async (
        params,
        { signal, execution },
      ): Promise<WorkerPipelineExecutionResult> => {
        if (
          params.portableLaunch !== undefined &&
          (worker.portableLaunches !== true ||
            execution?.pipelineLaunch !== undefined)
        )
          throw pipelinePortableLaunchRefusedError();
        const startOnce = async (): Promise<WorkerPipelineExecution> => {
          const joined = await worker.admitStart?.(params, execution);
          if (joined) return joined;
          return worker.start(
            params,
            signal,
            await redeemExecutionSecrets(
              options.secrets,
              {
                operation: 'worker.pipeline.execution.start',
                key: params.executionId,
              },
              params.secrets,
              signal,
            ),
            execution,
          );
        };
        if (params.portableLaunch === undefined)
          return { execution: await startOnce() };
        const { executionId } = params;
        const receipt = portableStarts.get(executionId);
        if (receipt) {
          const first = await receipt;
          return { execution: (await worker.get(executionId)) ?? first };
        }
        const run = (async (): Promise<WorkerPipelineExecution> => {
          const held = await worker.get(executionId);
          if (!held) return startOnce();
          return worker.adoptStart ? worker.adoptStart(params, held) : held;
        })();
        portableStarts.set(executionId, run);
        const oldest = portableStarts.keys().next();
        if (portableStarts.size > PORTABLE_START_RECEIPTS_MAX && !oldest.done)
          portableStarts.delete(oldest.value);
        try {
          return { execution: await run };
        } catch (error) {
          if (portableStarts.get(executionId) === run)
            portableStarts.delete(executionId);
          throw error;
        }
      },
      'worker.pipeline.execution.resume': (params, { signal }) =>
        controlOnce(
          { operation: 'worker.pipeline.execution.resume', params },
          signal,
        ),
      'worker.pipeline.execution.retry': (params, { signal }) =>
        controlOnce(
          { operation: 'worker.pipeline.execution.retry', params },
          signal,
        ),
      'worker.pipeline.matrixJob.retry': async (params, { signal }) =>
        worker.control(
          { operation: 'worker.pipeline.matrixJob.retry', params },
          signal,
          await redeemExecutionSecrets(
            options.secrets,
            {
              operation: 'worker.pipeline.matrixJob.retry',
              key: params.requestId,
            },
            params.secrets,
            signal,
          ),
        ),
      'worker.pipeline.matrixVariant.cancel': (params, { signal }) =>
        worker.control(
          { operation: 'worker.pipeline.matrixVariant.cancel', params },
          signal,
          NO_EXECUTION_SECRETS,
        ),
      'worker.pipeline.recovery.sweep': (params) => worker.sweep(params),
      'worker.pipeline.recovery.checkpoint': (params) =>
        worker.checkpoint(params),
      'worker.pipeline.execution.cancel': async ({
        executionId,
        mode = 'finalize',
      }): Promise<WorkerPipelineExecutionResult> => {
        try {
          return { execution: await worker.cancel(executionId, mode) };
        } catch (error) {
          if (error instanceof PipelineDrainTimeoutError)
            throw pipelineDrainTimedOutError(error);
          throw error;
        }
      },
    },
    streams: {
      'worker.pipeline.execution.events': async (
        { executionId, cursor },
        context,
        sink,
      ): Promise<(() => void) | void> => {
        if (options.journal) {
          if (!isCursorSink(sink)) throw canopyInternalError();
          const served = await serveJournaledEvents({
            worker,
            journal: options.journal,
            executionId,
            cursor: cursor ?? null,
            context,
            sink,
            budget,
            now,
          });
          if (served !== 'untracked') return served;
        } else if (cursor) {
          sink.end('error', pipelineSnapshotRequiredError().payload);
          return;
        }
        let ended = false;
        let stop: (() => void) | null = null;
        let retry: ReturnType<typeof setTimeout> | null = null;
        const cancelRetry = (): void => {
          if (retry !== null) clearTimeout(retry);
          retry = null;
        };
        const finish = (): void => {
          if (ended) return;
          ended = true;
          cancelRetry();
          stop?.();
          sink.end('completed');
        };
        const emit = (item: WorkerPipelineExecutionEventsItem): boolean => {
          if (ended) return false;
          if (sink.emit(item) !== null) return true;
          ended = true;
          stop?.();
          return false;
        };
        let windowStart = now();
        let windowItems = 0;
        let dropped = 0;
        const flushGap = (): void => {
          if (dropped === 0) return;
          emit({ kind: 'gap', droppedOutputItems: dropped });
          dropped = 0;
        };
        let lastStatus: WorkerPipelineExecution['status'] | null = null;
        let heldUpdate: {
          event: string;
          execution: WorkerPipelineExecution;
        } | null = null;
        const backlogged = (): boolean =>
          (sink.buffered?.() ?? 0) >= budget.backlog;
        const deliver = (
          event: string,
          execution: WorkerPipelineExecution,
        ): void => {
          flushGap();
          lastStatus = execution.status;
          emit({ kind: 'execution', event, execution });
          if (isTerminalPipelineExecution(execution)) finish();
        };
        const flushHeld = (): void => {
          if (ended || heldUpdate === null) return;
          if (backlogged()) {
            retry ??= setTimeout(() => {
              retry = null;
              flushHeld();
            }, HELD_UPDATE_RETRY_MS);
            return;
          }
          cancelRetry();
          const { event, execution } = heldUpdate;
          heldUpdate = null;
          deliver(event, execution);
        };
        const onExecution = (
          event: string,
          execution: WorkerPipelineExecution,
        ): void => {
          if (ended) return;
          if (event === 'execution.updated' && backlogged()) {
            heldUpdate = { event, execution };
            flushHeld();
            return;
          }
          heldUpdate = null;
          cancelRetry();
          deliver(event, execution);
        };
        const emitNotification = ({
          stepId,
          title,
          body,
        }: PipelineExecutionNotification): boolean => {
          if (ended || context.signal.aborted) return false;
          flushGap();
          return emit({
            kind: 'notification',
            stepId,
            title: title.slice(
              0,
              WORKER_PIPELINE_NOTIFICATION_TITLE_MAX_LENGTH,
            ),
            body: body.slice(0, WORKER_PIPELINE_NOTIFICATION_BODY_MAX_LENGTH),
          });
        };
        let observed = false;
        let caughtUp = false;
        const current = await worker.get(executionId);
        if (!current) {
          sink.end('error', pipelineExecutionNotFoundError().payload);
          return;
        }
        if (context.signal.aborted) return;
        for (const notification of worker.takeNotifications?.(executionId) ??
          [])
          emitNotification(notification);
        onExecution('snapshot', current);
        if (ended) return;
        stop = worker.observe(executionId, {
          onExecution: (event, execution) => {
            const missed =
              !observed &&
              !caughtUp &&
              event === 'execution.updated' &&
              execution.status !== lastStatus;
            observed = true;
            onExecution(missed ? 'snapshot' : event, execution);
          },
          onOutput: ({ jobId, stepId, attempt, iteration, stream, text }) => {
            if (ended) return;
            flushHeld();
            const at = now();
            if (at - windowStart >= budget.windowMs) {
              windowStart = at;
              windowItems = 0;
            }
            if (
              windowItems >= budget.items ||
              (sink.buffered?.() ?? 0) >= budget.backlog
            ) {
              dropped += 1;
              return;
            }
            windowItems += 1;
            flushGap();
            const truncated =
              text.length > WORKER_PIPELINE_OUTPUT_ITEM_MAX_LENGTH;
            emit({
              kind: 'output',
              jobId,
              stepId,
              ...(attempt !== undefined && { attempt }),
              ...(iteration !== undefined && { iteration }),
              stream,
              text: truncated
                ? text.slice(0, WORKER_PIPELINE_OUTPUT_ITEM_MAX_LENGTH)
                : text,
              truncated,
            });
          },
          onNotification: (notification) => {
            if (ended) return false;
            flushHeld();
            return emitNotification(notification);
          },
          onChild: (event, execution) => {
            if (ended) return;
            flushHeld();
            flushGap();
            emit({ kind: 'child', event, execution });
          },
          onEnd: (error) => {
            if (ended) return;
            ended = true;
            cancelRetry();
            stop?.();
            sink.end('error', error);
          },
        });
        if (stop === null) {
          const settled = await worker.get(executionId);
          if (settled) onExecution('snapshot', settled);
          finish();
          return;
        }
        const latest = await worker.get(executionId);
        caughtUp = true;
        if (latest && !observed && latest.status !== lastStatus)
          onExecution('snapshot', latest);
        if (context.signal.aborted) stop();
        return () => {
          ended = true;
          cancelRetry();
          stop?.();
        };
      },
    },
  };
}

type EventsSink = Pick<
  CanopyStreamSink<WorkerPipelineExecutionEventsItem>,
  'buffered' | 'emit' | 'end'
>;

function isCursorSink(
  sink: EventsSink,
): sink is EventsSink &
  Pick<CanopyStreamSink<WorkerPipelineExecutionEventsItem>, 'emitAt'> {
  return 'emitAt' in sink && typeof sink.emitAt === 'function';
}

type JournaledDelivery =
  | { readonly entry: PipelineEventJournalEntry; readonly live: boolean }
  | { dropped: number; at: CanopyStreamCursor }
  | { readonly end: CanopyErrorPayload | null };

const JOURNALED_QUEUE_JOURNALS = 2;

async function serveJournaledEvents({
  worker,
  journal,
  executionId,
  cursor,
  context,
  sink,
  budget,
  now,
}: {
  worker: PipelineExecutionWorker;
  journal: PipelineEventJournal;
  executionId: string;
  cursor: CanopyStreamCursor | null;
  context: CanopyHandlerContext;
  sink: Pick<
    CanopyStreamSink<WorkerPipelineExecutionEventsItem>,
    'buffered' | 'emitAt' | 'end'
  >;
  budget: PipelineOutputBudget;
  now: () => number;
}): Promise<'untracked' | (() => void) | void> {
  if (!(await worker.get(executionId))) {
    sink.end('error', pipelineExecutionNotFoundError().payload);
    return;
  }
  if (context.signal.aborted) return;
  const queue: JournaledDelivery[] = [];
  let ended = false;
  let opening = true;
  let unsubscribe: (() => void) | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let windowStart = now();
  let windowItems = 0;
  let dropped = 0;
  let droppedAt: CanopyStreamCursor | null = null;
  const close = (): void => {
    ended = true;
    if (retry !== null) clearTimeout(retry);
    retry = null;
    unsubscribe?.();
  };
  const emit = (
    at: CanopyStreamCursor,
    item: WorkerPipelineExecutionEventsItem,
  ): boolean => {
    if (ended) return false;
    if (sink.emitAt(at, item) !== null) return true;
    close();
    return false;
  };
  const flushGap = (): boolean => {
    if (dropped === 0 || droppedAt === null) return true;
    const ok = emit(droppedAt, { kind: 'gap', droppedOutputItems: dropped });
    dropped = 0;
    droppedAt = null;
    return ok;
  };
  const backlogged = (): boolean => (sink.buffered?.() ?? 0) >= budget.backlog;
  const pump = (): void => {
    while (!ended && !opening && queue.length > 0) {
      const next = queue[0];
      if ('end' in next) {
        if (!flushGap()) return;
        close();
        if (next.end) sink.end('error', next.end);
        else sink.end('completed');
        return;
      }
      if ('dropped' in next) {
        queue.shift();
        dropped += next.dropped;
        droppedAt = next.at;
        continue;
      }
      const { entry, live } = next;
      const item = entry.event;
      if (item.kind === 'output' && live) {
        const at = now();
        if (at - windowStart >= budget.windowMs) {
          windowStart = at;
          windowItems = 0;
        }
        if (windowItems >= budget.items || backlogged()) {
          queue.shift();
          dropped += 1;
          droppedAt = entry.cursor;
          continue;
        }
        windowItems += 1;
      } else if (backlogged()) {
        retry ??= setTimeout(() => {
          retry = null;
          pump();
        }, HELD_UPDATE_RETRY_MS);
        return;
      }
      queue.shift();
      if (!flushGap() || !emit(entry.cursor, item)) return;
      if (item.kind === 'notification')
        journal.delivered(executionId, entry.cursor);
      if (
        item.kind === 'execution' &&
        isTerminalPipelineExecution(item.execution)
      ) {
        close();
        sink.end('completed');
        return;
      }
    }
  };
  const enqueueLive = (entry: PipelineEventJournalEntry): void => {
    if (entry.event.kind === 'output' && queue.length >= budget.backlog) {
      const last = queue[queue.length - 1];
      if ('dropped' in last) {
        last.dropped += 1;
        last.at = entry.cursor;
      } else queue.push({ dropped: 1, at: entry.cursor });
      return;
    }
    if (queue.length >= JOURNALED_QUEUE_JOURNALS * journal.maxEntries) {
      queue.length = 0;
      queue.push({ end: pipelineSnapshotRequiredError().payload });
    } else queue.push({ entry, live: true });
  };
  const opened = journal.open(executionId, cursor, {
    entry: (entry) => {
      if (opening) queue.push({ entry, live: false });
      else enqueueLive(entry);
      pump();
    },
    end: (error) => {
      queue.push({ end: error });
      pump();
    },
  });
  if (opened.kind === 'untracked') return 'untracked';
  if (opened.kind === 'snapshot_required') {
    sink.end('error', pipelineSnapshotRequiredError().payload);
    return;
  }
  unsubscribe = opened.unsubscribe;
  if (opened.ended) queue.push({ end: opened.ended.error });
  opening = false;
  pump();
  if (context.signal.aborted) close();
  return close;
}
