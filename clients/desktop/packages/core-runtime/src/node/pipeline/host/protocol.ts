import {
  PIPELINE_SANDBOX_WORKER_ERROR_CODES,
  type WORKER_PIPELINE_MATRIX_RETRY_MODES,
  WorkerPipelineExecutionSchema,
  type PipelineSandboxErrorCode,
  type WorkerAgentTurnCredentialRoute,
  type WorkerPipelineCancelMode,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionResumeParams,
  type WorkerPipelineExecutionRetryParams,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineHostLaunch,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
  type WorkerPipelineHostStepValues,
  type WorkerPipelineSurvivalAssessment,
} from '@canopy/protocol/canopy-core';
import { isAllowlistedErrno } from '../../../runtime/errors';
import {
  StorageWriteRefusedError,
  type StorageWriteDecision,
  type StorageWriteRefusalReason,
} from '../../../storage';
import type { PipelineOwnerSettlement } from '../execution/host-requests';
import type { PipelineExecutionListQuery } from '../execution/worker-pipelines';

export interface PipelineAgentPayer {
  readonly route: WorkerAgentTurnCredentialRoute;
  readonly identityDigest: string;
  readonly accountType?: 'subscription';
}

export interface PipelineHostLaunch {
  readonly params: Omit<WorkerPipelineExecutionStartParams, 'secrets'>;
  readonly launch: WorkerPipelineHostLaunch;
  readonly processEnvironment: Readonly<Record<string, string>>;
  readonly packagePath?: string;
  readonly planRoot?: string;
  readonly projectFolder?: string;
  readonly survivalAssessment?: WorkerPipelineSurvivalAssessment;
  readonly restored?: true;
  readonly claimRevision?: string;
  readonly savedRoots?: readonly string[];
  readonly withoutApp?: true;
  readonly agentSteps?: 'daemon';
  readonly agentPayer?: PipelineAgentPayer;
  readonly reviewAccount?: string;
}

export type PipelineHostControl =
  | {
      readonly operation: 'worker.pipeline.execution.resume';
      readonly params: Omit<WorkerPipelineExecutionResumeParams, 'secrets'>;
      readonly remoteCommand?: true;
      readonly cwd?: string;
      readonly repoPath?: string;
      readonly inputs?: Readonly<Record<string, string>>;
      readonly inputAnswers?: Readonly<
        Record<string, string | number | boolean>
      >;
      readonly keepsStarter?: true;
    }
  | {
      readonly operation: 'worker.pipeline.execution.retry';
      readonly params: Omit<WorkerPipelineExecutionRetryParams, 'secrets'>;
      readonly remoteCommand?: true;
      readonly keepsStarter?: true;
    };

export interface PipelineHostControlReceipt {
  readonly replayed: true;
  readonly result: unknown;
}

export function isPipelineHostControlReceipt(
  value: unknown,
): value is PipelineHostControlReceipt {
  return isRecord(value) && value.replayed === true && 'result' in value;
}

export type PipelineHostStepSettlement =
  | {
      readonly kind: 'settled';
      readonly result: Exclude<WorkerPipelineHostResult, { status: 'owner' }>;
      readonly values: WorkerPipelineHostStepValues | null;
    }
  | { readonly kind: 'unavailable' };

export type PipelineHostSettlement =
  | PipelineHostStepSettlement
  | { readonly kind: 'owner'; readonly settlement: PipelineOwnerSettlement };

export interface PipelineHostLauncherCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface PipelineOwnerLease {
  readonly leaseEpoch: number;
  readonly expiresAt: number;
}

export type PipelineOwnerLeaseEnd = 'lapsed' | 'superseded';

export interface PipelineOwnerLeaseAnswer {
  readonly state: 'held' | PipelineOwnerLeaseEnd;
}

export type PipelineOwnerLeaseObservation =
  | { readonly kind: 'renewed'; readonly lease: PipelineOwnerLease }
  | { readonly kind: 'superseded'; readonly leaseEpoch?: number };

export interface PipelineHostMemoryBudget {
  readonly budgetBytes: number;
  readonly chatReserveBytes?: number;
}

export type PipelineHostRequest =
  | {
      op: 'configure';
      dataRoot: string;
      secureDataRoot?: string;
      codexMcpLauncher?: PipelineHostLauncherCommand;
      remoteOwner?: boolean;
      ownerLease?: PipelineOwnerLease;
      memory?: PipelineHostMemoryBudget;
      ownerRequestDeadlineMs?: number;
      ledgerOwnerAvailable?: boolean;
      localSandboxWrites?: StorageWriteDecision;
    }
  | { op: 'start'; start: PipelineHostLaunch }
  | { op: 'get'; executionId: string; detail?: true }
  | { op: 'list'; query: PipelineExecutionListQuery }
  | { op: 'cancel'; executionId: string; mode: WorkerPipelineCancelMode }
  | { op: 'sweep'; executionIds: string[] }
  | { op: 'checkpoint' }
  | { op: 'control'; control: PipelineHostControl; start: PipelineHostLaunch }
  | {
      op: 'hostSettled';
      requestId: string;
      settlement: PipelineHostSettlement;
    }
  | { op: 'pause'; executionIds: string[]; reason?: 'owner_lost' }
  | {
      op: 'invalidateSurvival';
      executionId: string;
      blocker: WorkerPipelineSurvivalAssessment['blockers'][number];
    }
  | { op: 'checkpointRun'; executionId: string; drainMs: number }
  | { op: 'lease'; observation: PipelineOwnerLeaseObservation }
  | { op: 'ownerDeadline'; ownerRequestDeadlineMs: number }
  | { op: 'ledgerOwnerAvailability'; available: boolean }
  | {
      op: 'cancelVariant';
      executionId: string;
      jobId: string;
      variantJobId: string;
      start?: PipelineHostLaunch;
      holdPaused?: true;
    }
  | {
      op: 'retryJob';
      start: PipelineHostLaunch;
      requestId: string;
      executionId: string;
      jobId: string;
      mode: (typeof WORKER_PIPELINE_MATRIX_RETRY_MODES)[number];
      variantJobIds?: readonly string[];
      secretEnv: Readonly<Record<string, string>>;
      keepsStarter?: true;
    }
  | { op: 'exit' };

export interface PipelineHostRequestMessage {
  readonly id: number;
  readonly request: PipelineHostRequest;
}

export type PipelineHostErrorCode =
  | 'not_found'
  | 'model_steps'
  | 'start_failed'
  | PipelineSandboxErrorCode
  | 'drain_timed_out'
  | 'cancel_failed'
  | 'checkpoint_failed'
  | 'host_steps'
  | 'package'
  | 'workflow'
  | 'paired_device'
  | 'control_failed'
  | 'run_changed'
  | 'closed';

const PIPELINE_HOST_ERROR_NAMES: ReadonlySet<string> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'AbortError',
  'MatrixExecutorInactiveError',
  'ChildPipelineRunningError',
]);

export interface PipelineHostErrorFacts {
  errorName?: string;
  errno?: string;
}

export function pipelineHostErrorFacts(
  error: Readonly<Record<string, unknown>>,
): PipelineHostErrorFacts | undefined {
  const { errorName, errno } = error;
  const facts: PipelineHostErrorFacts = {
    ...(typeof errorName === 'string' &&
      PIPELINE_HOST_ERROR_NAMES.has(errorName) && { errorName }),
    ...(isAllowlistedErrno(errno) && { errno }),
  };
  return facts.errorName === undefined && facts.errno === undefined
    ? undefined
    : facts;
}

export type PipelineHostMessage =
  | { kind: 'response'; id: number; ok: true; value: unknown }
  | {
      kind: 'response';
      id: number;
      ok: false;
      error: {
        code: PipelineHostErrorCode;
        message: string;
        errorName?: unknown;
        errno?: unknown;
      };
    }
  | {
      kind: 'execution';
      executionId: string;
      event: string;
      execution: WorkerPipelineExecution;
    }
  | {
      kind: 'output';
      executionId: string;
      jobId: string;
      stepId: string;
      attempt?: number;
      iteration?: number;
      stream: 'stdout' | 'stderr';
      text: string;
    }
  | {
      kind: 'child';
      executionId: string;
      event: string;
      execution: WorkerPipelineExecution;
    }
  | {
      kind: 'notification';
      executionId: string;
      stepId: string;
      title: string;
      body: string;
    }
  | { kind: 'process'; state: 'started'; id: string; processGroupId: number }
  | { kind: 'process'; state: 'exited'; id: string }
  | { kind: 'hostRequest'; request: WorkerPipelineHostRequest }
  | { kind: 'hostRequestWithdrawn'; executionId: string; requestId: string }
  | { kind: 'fenced'; state: PipelineOwnerLeaseEnd };

function isOptionalCount(value: unknown, minimum: number): boolean {
  return (
    value === undefined || (Number.isInteger(value) && Number(value) >= minimum)
  );
}

const HOST_ERROR_CODES: ReadonlySet<string> = new Set([
  'not_found',
  'model_steps',
  'start_failed',
  ...Object.keys(PIPELINE_SANDBOX_WORKER_ERROR_CODES),
  'drain_timed_out',
  'cancel_failed',
  'checkpoint_failed',
  'host_steps',
  'package',
  'workflow',
  'paired_device',
  'control_failed',
  'run_changed',
  'closed',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isResponse(value: Record<string, unknown>): boolean {
  if (typeof value.id !== 'number') return false;
  if (value.ok === true) return 'value' in value;
  return (
    value.ok === false &&
    isRecord(value.error) &&
    typeof value.error.code === 'string' &&
    HOST_ERROR_CODES.has(value.error.code) &&
    typeof value.error.message === 'string'
  );
}

function isProcess(value: Record<string, unknown>): boolean {
  if (typeof value.id !== 'string') return false;
  if (value.state === 'exited') return true;
  return (
    value.state === 'started' &&
    typeof value.processGroupId === 'number' &&
    Number.isInteger(value.processGroupId)
  );
}

export function isPipelineHostMessage(
  value: unknown,
): value is PipelineHostMessage {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case 'response':
      return isResponse(value);
    case 'execution':
      return (
        typeof value.executionId === 'string' &&
        typeof value.event === 'string' &&
        WorkerPipelineExecutionSchema.safeParse(value.execution).success
      );
    case 'child':
      return (
        typeof value.executionId === 'string' &&
        typeof value.event === 'string' &&
        WorkerPipelineExecutionSchema.safeParse(value.execution).success &&
        isRecord(value.execution) &&
        typeof value.execution.parentExecutionId === 'string' &&
        value.execution.executionId !== value.executionId
      );
    case 'output':
      return (
        typeof value.executionId === 'string' &&
        typeof value.jobId === 'string' &&
        typeof value.stepId === 'string' &&
        isOptionalCount(value.attempt, 0) &&
        isOptionalCount(value.iteration, 1) &&
        (value.stream === 'stdout' || value.stream === 'stderr') &&
        typeof value.text === 'string'
      );
    case 'notification':
      return (
        typeof value.executionId === 'string' &&
        typeof value.stepId === 'string' &&
        typeof value.title === 'string' &&
        typeof value.body === 'string'
      );
    case 'process':
      return isProcess(value);
    case 'hostRequest':
      return (
        isRecord(value.request) &&
        typeof value.request.requestId === 'string' &&
        value.request.requestId.length > 0 &&
        typeof value.request.executionId === 'string' &&
        value.request.executionId.length > 0
      );
    case 'hostRequestWithdrawn':
      return (
        typeof value.executionId === 'string' &&
        value.executionId.length > 0 &&
        typeof value.requestId === 'string' &&
        value.requestId.length > 0
      );
    case 'fenced':
      return value.state === 'lapsed' || value.state === 'superseded';
    default:
      return false;
  }
}

const STORAGE_WRITE_REFUSAL_REASONS: Readonly<
  Record<StorageWriteRefusalReason, true>
> = {
  invalid_writer: true,
  unknown_namespace: true,
  ambiguous_namespace: true,
  daemon_owned: true,
  offline: true,
  unlisted_writer: true,
  unadmitted_writer: true,
  platform_required: true,
  invalid_row: true,
};

function isStorageWriteRefusalReason(
  value: unknown,
): value is StorageWriteRefusalReason {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(STORAGE_WRITE_REFUSAL_REASONS, value)
  );
}

export function pipelineHostLocalSandboxWriteCheck(
  decision: unknown,
): { readonly check?: () => void } | null {
  if (decision === undefined) return {};
  if (!isRecord(decision)) return null;
  if (decision.allowed === true) return { check: () => undefined };
  const { reason } = decision;
  if (decision.allowed !== false || !isStorageWriteRefusalReason(reason))
    return null;
  return {
    check: () => {
      throw new StorageWriteRefusedError(
        'local_sandbox_state',
        'daemon',
        reason,
      );
    },
  };
}
