import { isDeepStrictEqual } from 'node:util';
import {
  CANOPY_PIPELINE_CONTROL_MEMBER_OPERATIONS,
  isWorkerPipelineLocalOwnerAction,
  isPipelineSandboxErrorCode,
  isWorkerPipelineOwnerAction,
  pipelineModelCatalogIdentity,
  WORKER_PIPELINE_LIST_LIMIT_MAX,
  WORKER_PIPELINE_OWNER_AGENT_ACTION_NOT_SENT_TEXT,
  WorkerPipelineControlResultSchema,
  WorkerPipelineExecutionSchema,
  WorkerPipelineExecutionViewSchema,
  WorkerPipelineRecoveryCheckpointResultSchema,
  WorkerPipelineRecoverySweepResultSchema,
  WorkerPipelineSurvivalAssessmentSchema,
  type CanopyHostExecution,
  type WorkerPipelineCancelMode,
  type WorkerPipelineChildWorkflowPlace,
  type WorkerPipelineControlExecution,
  type WorkerPipelineControlResult,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineExecutionView,
  type WorkerPipelineHostLaunch,
  type WorkerPipelineHostRequest,
  type WorkerPipelineMatrixJobRetryParams,
  type WorkerPipelineMatrixVariantCancelParams,
  type WorkerPipelineOwnerResult,
  type WorkerPipelineOwnerValues,
  type WorkerPipelinePortableLaunch,
  type WorkerPipelineRecoveryCheckpointResult,
  type WorkerPipelineRecoverySweepParams,
  type WorkerPipelineRecoverySweepResult,
  type WorkerPipelineSurvivalAssessment,
  type WorkerPipelineWithoutAppRefusalDetails,
} from '@canopy/protocol/canopy-core';

import {
  CanopyOperationError,
  canopyCancelledError,
  canopyInvalidArgumentError,
  canopyUnavailableError,
  type SpawnFailureDetails,
} from '../../../runtime/errors';
import {
  evaluateDaemonStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
} from '../../../storage';
import {
  NO_EXECUTION_SECRETS,
  type RedeemedExecutionSecrets,
} from '../../execution-secrets';
import {
  PipelineHostUnavailableError,
  ownerSettlement,
  type PipelineOwnerSettlement,
} from '../execution/host-requests';
import type { PipelineOwnerChannel } from '../execution/owner-channel';
import type { PipelineRunHostSteps } from './host-step-survival';
import {
  PipelineDrainTimeoutError,
  isPipelineReviewAccountUnusable,
  isTerminalPipelineExecution,
  pipelineCancelFailedError,
  pipelineCheckpointFailedError,
  pipelineControlFailedError,
  pipelineExecutionNotFoundError,
  pipelineHostLostError,
  pipelineHostUnavailableError,
  pipelineLaunchRefusedError,
  pipelineLaunchUnavailableError,
  pipelinePackageRefusedError,
  pipelineRunChangedError,
  pipelineModelStepsUnsupportedError,
  pipelineOwnerUnavailableError,
  pipelinePortableLaunchRefusedError,
  pipelineSandboxAdmissionError,
  pipelineStartFailedError,
  pipelinePairedDeviceRefusedError,
  pipelineWorkflowRefusedError,
  type PipelineControlRequest,
  type PipelineExecutionListPage,
  type PipelineExecutionListQuery,
  type PipelineExecutionNotification,
  type PipelineExecutionObserver,
  type PipelineExecutionWorker,
} from '../execution/worker-pipelines';
import {
  readPipelineAccess,
  type PipelineNoAppOwner,
  type PipelineNoAppRun,
  type PipelineNoAppRunRecords,
} from './no-app-owner';
import {
  isPipelineHostControlReceipt,
  isPipelineHostMessage,
  pipelineHostErrorFacts,
  type PipelineHostControl,
  type PipelineHostErrorCode,
  type PipelineHostLaunch,
  type PipelineHostMessage,
  type PipelineHostRequest,
  type PipelineHostLauncherCommand,
  type PipelineHostMemoryBudget,
  type PipelineHostRequestMessage,
  type PipelineOwnerLease,
  type PipelineOwnerLeaseAnswer,
  type PipelineOwnerLeaseObservation,
  type PipelineHostErrorFacts,
  type PipelineHostSettlement,
} from './protocol';

export interface PipelineHostProcess {
  readonly startFailure?: SpawnFailureDetails | undefined;
  postMessage(message: PipelineHostRequestMessage): void;
  kill(): boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
}

export type PipelineAgentSettingsRequest = Extract<
  WorkerPipelineHostRequest['request'],
  { action: `owner.agentSettings.${string}` }
>;
export type PipelineAgentSettingsAnswer = (
  request: PipelineAgentSettingsRequest,
) => Promise<
  Extract<WorkerPipelineOwnerResult, { kind: `agentSettings.${string}` }>
>;

const isAgentSettingsRequest = (
  request: WorkerPipelineHostRequest['request'],
): request is PipelineAgentSettingsRequest =>
  request.action.startsWith('owner.agentSettings.');

const keepsNoAgentSettings: PipelineAgentSettingsAnswer = ({ action }) =>
  Promise.resolve(
    action === 'owner.agentSettings.note'
      ? { kind: 'agentSettings.note', noteId: null }
      : action === 'owner.agentSettings.end'
        ? { kind: 'agentSettings.end' }
        : { kind: 'agentSettings.check', withheld: null },
  );

export interface PipelineRemoteOwner {
  readonly leaseTtlMs?: number;
  readonly lease?: PipelineOwnerLease;
  readonly resolveOwnerValues?: (
    request: WorkerPipelineHostRequest,
    answer: WorkerPipelineOwnerResult,
  ) => Promise<Omit<WorkerPipelineOwnerValues, 'requestId'> | undefined>;
  readonly answerLocally?: (
    request: WorkerPipelineHostRequest,
  ) => Promise<WorkerPipelineOwnerResult>;
}

const MOD_ADMISSION_OFF: WorkerPipelineOwnerResult = {
  kind: 'claude.modAdmission',
  context: null,
};

function localRefusal(
  request: WorkerPipelineHostRequest,
): WorkerPipelineOwnerResult {
  switch (request.request.action) {
    case 'owner.mcp.bind':
      return { kind: 'mcp.bind', routeRef: null };
    case 'owner.mcp.authorize':
      return { kind: 'mcp.authorize', grantId: null };
    case 'owner.mcp.rejected':
      return { kind: 'mcp.rejected' };
    case 'owner.codex.pluginRefs':
      return { kind: 'codex.pluginRefs', selections: null, warnings: [] };
    case 'owner.codex.plugins':
      return { kind: 'codex.plugins', resolved: null };
    case 'owner.agentActions.open':
      return { kind: 'agentActions.open', tools: null };
    case 'owner.agentActions.call':
      return {
        kind: 'agentActions.call',
        text: WORKER_PIPELINE_OWNER_AGENT_ACTION_NOT_SENT_TEXT,
        isError: true,
      };
    case 'owner.claude.displacedLaunch.admit':
      return {
        kind: 'claude.displacedLaunch.admit',
        outcome: { kind: 'refused', reason: 'host_gate_unavailable' },
      };
    case 'owner.claude.displacedLaunch.secrets':
      return { kind: 'claude.displacedLaunch.secrets' };
    case 'owner.claude.displacedLaunch.openTools':
      return { kind: 'claude.displacedLaunch.openTools', toolsKey: 'none' };
    case 'owner.claude.displacedLaunch.closeTools':
      return { kind: 'claude.displacedLaunch.closeTools' };
    default:
      return MOD_ADMISSION_OFF;
  }
}

function remoteOwnerRequestOf(
  request: WorkerPipelineHostRequest,
): WorkerPipelineHostRequest {
  const action = request.request;
  if (action.action === 'owner.ledger.operation') {
    const { cwd: _cwd, ...operation } = action;
    void _cwd;
    return { ...request, request: operation };
  }
  return request;
}

export type PipelineOwnerRunIdentity = Readonly<
  Pick<
    WorkerPipelineExecutionStartParams,
    'executionId' | 'owner' | 'runScope' | 'workspaceId' | 'worktreeId'
  >
>;

export interface PipelineOwnerRunAuthority {
  readonly ledger?: Pick<PipelineOwnerRunAuthority, 'answer' | 'dispose'> & {
    readonly retireStep: (request: WorkerPipelineHostRequest) => void;
  };
  readonly survivalAssessment?: WorkerPipelineSurvivalAssessment;
  readonly answer: (
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ) => Promise<PipelineOwnerSettlement | undefined>;
  readonly answersFirst?: (request: WorkerPipelineHostRequest) => boolean;
  readonly hostSteps?: PipelineRunHostSteps;
  readonly retire?: () => void;
  readonly discardAnswer?: (request: WorkerPipelineHostRequest) => void;
  readonly bindCheckpoint?: (
    checkpoint: (blocker: SurvivalBlocker) => Promise<void>,
  ) => void;
  dispose(): void;
}

export interface PipelineControlPaths {
  readonly cwd?: string;
  readonly repoPath?: string;
}

export interface PipelineChildWorktree {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

export interface PipelineHostSupervisorOptions {
  readonly launch: () => PipelineHostProcess;
  readonly configure: {
    readonly dataRoot: string;
    readonly secureDataRoot?: string;
    readonly codexMcpLauncher?: PipelineHostLauncherCommand;
    readonly memory?: PipelineHostMemoryBudget;
    readonly platform?: StorageHostPlatform;
  };
  readonly resolveLaunch: (
    params: WorkerPipelineExecutionStartParams,
    execution: CanopyHostExecution & {
      pipelineLaunch: WorkerPipelineHostLaunch;
    },
  ) => Promise<PipelineHostLaunch>;
  readonly resolvePortableLaunch?: (
    params: WorkerPipelineExecutionStartParams & {
      portableLaunch: WorkerPipelinePortableLaunch;
    },
    secrets: RedeemedExecutionSecrets,
  ) => Promise<PipelineHostLaunch>;
  readonly holdExecution?: (executionId: string) => () => void;
  readonly resolveControlPaths?: (
    stored: PipelineHostLaunch,
    paths: PipelineControlPaths,
  ) => Promise<PipelineControlPaths>;
  readonly admitChildPlace?: (
    run: PipelineHostLaunch,
    parent: PipelineChildWorktree | null,
    place: WorkerPipelineChildWorkflowPlace,
  ) => Promise<PipelineChildWorktree | null>;
  readonly admitChildDefinition?: (
    run: PipelineHostLaunch,
    file: string,
  ) => Promise<void>;
  readonly killProcessGroup?: (processGroupId: number) => void;
  readonly requestTimeoutMs?: number;
  readonly checkpointTimeoutMs?: number;
  readonly idleStopMs?: number;
  readonly onHostLost?: (report: {
    readonly code: number;
    readonly lost: number;
  }) => void;
  readonly owner?: Pick<
    PipelineOwnerChannel,
    'broker' | 'ownerSubscribed' | 'onOwnerChange'
  > &
    Partial<Pick<PipelineOwnerChannel, 'onOwnerEpochEnd'>>;
  readonly noAppOwner?: PipelineNoAppOwner;
  readonly noAppRunRecords?: PipelineNoAppRunRecords;
  readonly hasStoredExecution?: (executionId: string) => Promise<boolean>;
  readonly listStoredExecutions?: (
    query: PipelineExecutionListQuery,
  ) => Promise<PipelineExecutionListPage | null>;
  readonly ownerWaitMs?: number;
  readonly ownerAbsentPauseMs?: number;
  readonly prepareOwnerRun?: (
    identity: PipelineOwnerRunIdentity,
    start: PipelineHostLaunch,
    signal: AbortSignal,
  ) => Promise<PipelineOwnerRunAuthority | undefined>;
  readonly remoteOwner?: PipelineRemoteOwner;
  readonly agentSettings?: PipelineAgentSettingsAnswer;
}

const REQUEST_TIMEOUT_MS = 30_000;
const CHECKPOINT_TIMEOUT_MS = 60_000;
const IDLE_STOP_MS = 5_000;
const EXIT_GRACE_MS = 5_000;
const CANCEL_EXTRA_MS = 10_000;
const OWNER_WAIT_MS = 10_000;
const RECOVERABLE_RUNS_MAX = 1_024;
const UNDELIVERED_NOTIFICATIONS_MAX = 32;
const UNDELIVERED_NOTIFICATIONS_TTL_MS = 60_000;
const OWNER_ABSENT_PAUSE_MS = 10_000;

function settledUnlessAborted(
  pending: Promise<unknown>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal) return pending.then(() => undefined);
  return new Promise((resolve, reject) => {
    const aborted = (): void => {
      reject(new Error('The owner checkpoint call ended.'));
    };
    if (signal.aborted) {
      aborted();
      return;
    }
    signal.addEventListener('abort', aborted, { once: true });
    pending.then(
      () => {
        signal.removeEventListener('abort', aborted);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener('abort', aborted);
        reject(
          error instanceof Error ? error : new Error('An admission failed.'),
        );
      },
    );
  });
}

const HUNG_OWNER_PAUSE_LEAD_MS = 5_000;
const TIMER_MAX_MS = 2_147_483_647;
const CHILD_PLACE_REFUSED =
  "The background service couldn't confirm the project and folder this child workflow runs in.";
const CHILD_SOURCE_REFUSED =
  "The background service couldn't confirm the worktree this child workflow's file comes from.";

function refusalDetailsOf(
  refusal: Awaited<ReturnType<PipelineNoAppOwner['refusal']>>,
): WorkerPipelineWithoutAppRefusalDetails | undefined {
  return typeof refusal === 'string' ? { reason: refusal } : refusal;
}

function childRefused(message: string): PipelineHostSettlement {
  return {
    kind: 'owner',
    settlement: {
      result: { status: 'failure', failureReason: null, message, outputs: {} },
    },
  };
}

type SurvivalBlocker = WorkerPipelineSurvivalAssessment['blockers'][number];
const DEPENDENCY_UNVERIFIED: SurvivalBlocker = {
  code: 'setup-lease',
  explanation:
    'A workflow dependency changed or could not be verified while the app was closed.',
};
const BACKGROUND_ROUTE_DECLINED: SurvivalBlocker = {
  code: 'ai-credits',
  explanation:
    'The background service could not route this model step, so the app routed it.',
};
const AI_CREDITS_UNCONSENTED: SurvivalBlocker = {
  code: 'ai-credits',
  explanation:
    'AI Credits are off, or could not be confirmed, for this workflow.',
};
const GATEWAY_ROUTE_REFUSED: SurvivalBlocker = {
  code: 'gateway',
  explanation:
    'The AI gateway, its key or its policy could not be confirmed for this workflow.',
};

function declinedBlocker(
  checkpoint: PipelineOwnerSettlement['checkpoint'],
  fallback: SurvivalBlocker,
): SurvivalBlocker {
  if (checkpoint === 'ai-credits') return AI_CREDITS_UNCONSENTED;
  if (checkpoint === 'gateway') return GATEWAY_ROUTE_REFUSED;
  return fallback;
}
const APP_CLOSED_UNCONFIRMED: SurvivalBlocker = {
  code: 'unknown',
  explanation:
    'The app closed before a workflow request was confirmed. Reopen it to continue safely.',
};
const RUN_HOST_STEP_UNCONFIRMED: ReadonlyMap<string, SurvivalBlocker> = new Map(
  [
    [
      'github-publish-review',
      {
        code: 'host-step',
        explanation:
          'This workflow’s review could not be published while the app was closed. Open the app to continue.',
      },
    ],
    [
      'move-to-group',
      {
        code: 'host-step',
        explanation:
          'This workflow could not move a task to its sidebar group while the app was closed. Open the app to continue.',
      },
    ],
  ],
);
const CATALOG_CHANGED: SurvivalBlocker = {
  code: 'configuration-unverified',
  explanation: 'Model settings changed after this workflow started.',
};

function appHostedRouteBlocker(
  settlement: PipelineOwnerSettlement,
): SurvivalBlocker | undefined {
  if (settlement.result.status !== 'owner') return undefined;
  const value = settlement.result.value;
  let route:
    | {
        readonly aiCreditsRouted: boolean;
        readonly modelGatewayRouted: boolean;
        readonly accountProxyRouted: boolean;
      }
    | undefined;
  if (value.kind === 'model.invocation') route = value;
  else if (value.kind === 'model.routing' && value.override !== null)
    route = { ...value.override, aiCreditsRouted: true };
  if (
    !route ||
    !(
      route.aiCreditsRouted ||
      route.modelGatewayRouted ||
      route.accountProxyRouted
    )
  )
    return undefined;
  return {
    code: route.accountProxyRouted
      ? 'account-proxy'
      : route.modelGatewayRouted
        ? 'gateway'
        : 'ai-credits',
    explanation:
      'The app routed a model step through a route that ends when it closes.',
  };
}

function appliedCatalogOf(
  launch: WorkerPipelineHostLaunch,
): string | undefined {
  return launch.ownerBound === true && launch.modelCatalog
    ? pipelineModelCatalogIdentity(launch.modelCatalog)
    : undefined;
}

function leaseTtlInRange(ttl: number): boolean {
  return Number.isSafeInteger(ttl) && ttl > 0 && ttl <= TIMER_MAX_MS;
}

const LEASE_RECONFIGURE_ATTEMPTS = 2;

class HostRequestFailure extends Error {
  public constructor(
    public readonly reason: 'refused' | 'timeout' | 'exited' | 'unavailable',
    public readonly code?: PipelineHostErrorCode,
    public readonly facts?: PipelineHostErrorFacts,
    public readonly answer?: string,
  ) {
    super('The pipeline host request failed.');
    this.name = 'HostRequestFailure';
  }
}

function factsOf(error: unknown): PipelineHostErrorFacts | undefined {
  return error instanceof HostRequestFailure ? error.facts : undefined;
}

const LEDGER_EPOCH_ACTIONS: ReadonlySet<string> = new Set([
  'owner.ledger.open',
  'owner.ledger.operation',
  'owner.agentActions.call',
]);

function isOptionalToolOwnerAction(action: string): boolean {
  return (
    action.startsWith('owner.ledger.') ||
    action.startsWith('owner.agentActions.')
  );
}

interface AppOwnerCall {
  readonly runId: string;
  readonly ledgerEpoch: boolean;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface LiveHost {
  readonly process: PipelineHostProcess;
  ownerRequestDeadlineMs: number | undefined;
  readonly pending: Map<number, Pending>;
  readonly executions: Set<string>;
  readonly children: Map<string, string>;
  readonly processGroups: Map<string, number>;
  readonly observers: Map<string, Set<PipelineExecutionObserver>>;
  readonly pendingStarts: Set<string>;
  preparing: number;
  readonly uncertainStarts: Set<string>;
  readonly provisional: Map<string, PipelineNoAppRun>;
  readonly settledEarly: Set<string>;
  readonly lifetime: AbortController;
  readonly exitWaiters: Array<() => void>;
  readonly hostCalls: Map<
    string,
    { readonly executionId: string; readonly abort: AbortController }
  >;
  expectedExit: boolean;
  exited: boolean;
  draining?: Promise<void>;
  drainFailure?: CanopyOperationError;
  fenced?: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

type RecoverableStart = Omit<WorkerPipelineExecutionStartParams, 'secrets'> & {
  readonly portableLaunch: WorkerPipelinePortableLaunch;
};

function noAppRunOf(
  { params, launch }: PipelineHostLaunch,
  executionId: string,
  startedWithoutApp: boolean,
  outsideApp = false,
): PipelineNoAppRun {
  const { owner, runScope, workspaceId, worktreeId } = params;
  return {
    identity: { executionId, owner, runScope, workspaceId, worktreeId },
    launch: {
      ...(launch.event && { event: launch.event }),
      cwd: launch.cwd,
      ...(launch.repoPath !== undefined && { repoPath: launch.repoPath }),
      bundledActionsDir: launch.bundledActionsDir,
    },
    startedWithoutApp,
    outsideApp,
  };
}

interface PreparedStart {
  readonly outsideApp: boolean;
  readonly ownerBound: boolean;
  readonly localLaunch?: WorkerPipelineHostLaunch;
  readonly recoverable?: RecoverableStart;
  readonly resolve: (
    secrets: RedeemedExecutionSecrets,
  ) => Promise<PipelineHostLaunch>;
}

function matchesLaunch(
  stored: WorkerPipelineExecution,
  params: WorkerPipelineExecutionStartParams,
): boolean {
  return (
    stored.executionId === params.executionId &&
    stored.pipelineId === params.pipelineId &&
    stored.owner === params.owner &&
    stored.runScope === params.runScope &&
    stored.workspaceId === params.workspaceId &&
    stored.worktreeId === params.worktreeId
  );
}

function isSettled(execution: WorkerPipelineExecution): boolean {
  return (
    execution.status === 'paused' || isTerminalPipelineExecution(execution)
  );
}

function settledOrAborted(
  promise: Promise<unknown>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    promise.then(done, done);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

function hostControlOf(
  request: PipelineControlRequest,
): PipelineHostControl | null {
  if (request.operation === 'worker.pipeline.execution.resume') {
    const { secrets: _bindings, ...params } = request.params;
    void _bindings;
    return { operation: request.operation, params };
  }
  if (request.operation === 'worker.pipeline.execution.retry') {
    const { secrets: _bindings, ...params } = request.params;
    void _bindings;
    return {
      operation: request.operation,
      params:
        params.mode === 'from_start' && params.newExecutionId === undefined
          ? { ...params, newExecutionId: crypto.randomUUID() }
          : params,
    };
  }
  return null;
}

function hasSecretBindings(request: PipelineControlRequest): boolean {
  return (
    request.operation !== 'worker.pipeline.matrixVariant.cancel' &&
    request.params.secrets !== undefined
  );
}

export type PipelineRelaunch = CanopyHostExecution & {
  readonly pipelineLaunch: WorkerPipelineHostLaunch;
};

export type ControlSecretEnv =
  | (Readonly<WorkerPipelineControlExecution> & {
      readonly processEnvironment?: Readonly<Record<string, string>>;
    })
  | undefined;

function assertControlMembers(
  request: PipelineControlRequest,
  control: ControlSecretEnv,
): void {
  if (!control) return;
  const refused = Object.entries(
    CANOPY_PIPELINE_CONTROL_MEMBER_OPERATIONS,
  ).some(
    ([member, operations]) =>
      Reflect.get(control, member) !== undefined &&
      !operations.some((operation) => operation === request.operation),
  );
  if (
    refused ||
    (control.remoteCommand !== undefined &&
      request.operation === 'worker.pipeline.execution.retry' &&
      request.params.mode === 'from_start')
  )
    throw canopyInvalidArgumentError(
      'This workflow control does not accept that member.',
    );
}

function withoutAgentSupply<Launch extends Partial<WorkerPipelineHostLaunch>>(
  launch: Launch,
): Omit<Launch, 'modelCatalog' | 'providerBinaries'> {
  const {
    modelCatalog: _catalog,
    providerBinaries: _binaries,
    ...kept
  } = launch;
  void [_catalog, _binaries];
  return kept;
}

export function retainedLaunchOf(
  launch: PipelineHostLaunch,
): PipelineHostLaunch {
  const { codexEnvironment, eventFiles: _files, ...rest } = launch.launch;
  const {
    claimRevision: _claim,
    savedRoots: _roots,
    agentSteps,
    ...kept
  } = launch;
  void [_claim, _roots, _files];
  return {
    ...kept,
    launch: {
      ...(agentSteps ? withoutAgentSupply(rest) : rest),
      secretEnv: {},
      ...(codexEnvironment && {
        codexEnvironment: {
          environment: {},
          logicalWorkspaceEnvironmentId:
            codexEnvironment.logicalWorkspaceEnvironmentId,
        },
      }),
    },
  };
}

function controlledRun(
  launch: PipelineHostLaunch['launch'],
  control: ControlSecretEnv,
): PipelineHostLaunch['launch'] {
  return {
    ...launch,
    ...(control?.repoPath !== undefined && { repoPath: control.repoPath }),
    ...(control?.inputs && { inputs: { ...launch.inputs, ...control.inputs } }),
  };
}

export function controlledLaunch(
  stored: PipelineHostLaunch,
  control: ControlSecretEnv,
): PipelineHostLaunch['launch'] {
  const { codexEnvironment: retained, ...rest } = controlledRun(
    stored.launch,
    control,
  );
  const codexEnvironment = retained && control?.codexEnvironment;
  return {
    ...rest,
    ...(control?.env && { env: { ...control.env } }),
    secretEnv: { ...control?.secretEnv },
    ...(codexEnvironment && {
      codexEnvironment: {
        environment: { ...codexEnvironment.environment },
        logicalWorkspaceEnvironmentId:
          codexEnvironment.logicalWorkspaceEnvironmentId,
      },
    }),
  };
}

function mayHaveStarted(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'worker.pipeline.hostLost'
  );
}

function broughtControl(
  control: PipelineHostControl,
  brought: ControlSecretEnv,
): PipelineHostControl {
  const command = {
    ...(brought?.remoteCommand && { remoteCommand: true as const }),
    ...(brought?.keepsStarter && { keepsStarter: true as const }),
  };
  if (control.operation === 'worker.pipeline.execution.retry')
    return { ...control, ...command };
  return {
    ...control,
    ...command,
    ...(brought?.cwd !== undefined && { cwd: brought.cwd }),
    ...(brought?.repoPath !== undefined && { repoPath: brought.repoPath }),
    ...(brought?.inputs && { inputs: brought.inputs }),
    ...(brought?.inputAnswers && { inputAnswers: brought.inputAnswers }),
  };
}

function ownerBoundOf(
  held: PipelineHostLaunch | undefined,
  relaunch: PipelineRelaunch | undefined,
): boolean {
  return (relaunch?.pipelineLaunch ?? held?.launch)?.ownerBound === true;
}

function refusesRestoredLaunch(
  start: PipelineHostLaunch,
  { code }: HostRequestFailure,
): boolean {
  return (
    start.restored === true && (code === 'model_steps' || code === 'host_steps')
  );
}

interface ControlAnswer {
  readonly result: WorkerPipelineControlResult;
  readonly replayed: boolean;
}

function controlTargetOf(control: PipelineHostControl): string {
  return control.operation === 'worker.pipeline.execution.retry' &&
    control.params.mode === 'from_start' &&
    control.params.newExecutionId !== undefined
    ? control.params.newExecutionId
    : control.params.executionId;
}

function parseHostListPage(value: unknown): PipelineExecutionListPage | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('executions' in value) ||
    !('more' in value) ||
    !Array.isArray(value.executions) ||
    value.executions.length > WORKER_PIPELINE_LIST_LIMIT_MAX ||
    typeof value.more !== 'boolean'
  )
    return null;
  const executions: WorkerPipelineExecutionView[] = [];
  for (const item of value.executions) {
    const parsed = WorkerPipelineExecutionViewSchema.safeParse(item);
    if (!parsed.success) return null;
    executions.push(parsed.data);
  }
  return { executions, more: value.more };
}

export class PipelineHostSupervisor implements PipelineExecutionWorker {
  private host: LiveHost | null = null;

  private starting: Promise<LiveHost> | null = null;

  private stopped = false;

  private nextId = 1;

  private readonly releases = new Map<string, () => void>();

  private readonly undelivered = new Map<
    string,
    {
      readonly items: PipelineExecutionNotification[];
      expiry?: ReturnType<typeof setTimeout>;
    }
  >();

  private readonly starts = new Map<string, Promise<WorkerPipelineExecution>>();
  private readonly ownerRuns = new Map<string, PipelineOwnerRunAuthority>();
  private readonly retiredOwnerRuns = new Map<
    string,
    PipelineOwnerRunAuthority
  >();

  private readonly recoverable = new Map<string, RecoverableStart>();

  private readonly localLaunches = new Map<string, PipelineHostLaunch>();
  private readonly sentLaunches = new Map<string, PipelineHostLaunch>();
  private readonly childWorktrees = new Map<
    string,
    Map<string, PipelineChildWorktree | null>
  >();

  private readonly controlling = new Set<string>();

  private ownerQuitting = false;
  private readonly ownerAdmissions = new Set<Promise<void>>();
  private ownerGeneration = 0;
  private readonly ownerBoundGeneration = new Map<string, number>();

  private readonly noAppRuns = new Map<string, PipelineNoAppRun>();
  private readonly ownerBound = new Set<string>();
  private readonly survivesOwnerLoss = new Set<string>();
  private readonly survivalCandidates = new Set<string>();
  private readonly survivalCatalogs = new Map<string, string | undefined>();
  private readonly revokedCandidates = new Map<string, SurvivalBlocker>();
  private readonly detachedOwnerRuns = new Set<string>();
  private readonly revokingRuns = new Map<string, Promise<boolean>>();
  private ownerLosses = 0;
  private readonly appOwnerCalls = new Map<AbortController, AppOwnerCall>();

  private ownerAbsentTimer: ReturnType<typeof setTimeout> | undefined;

  private ownerGone = false;

  private readonly offOwnerChange: (() => void) | undefined;
  private readonly offOwnerEpochEnd: (() => void) | undefined;

  private ownerLease: PipelineOwnerLease | undefined;

  private leaseTtlMs: number | undefined;

  private renewedLeaseExpiresAt: number | undefined;

  private readonly ownerWaits = new Set<() => void>();

  private leaseClosed = false;

  private leaseEnded(): boolean {
    return (
      this.leaseClosed ||
      (this.ownerLease !== undefined && Date.now() >= this.ownerLease.expiresAt)
    );
  }

  public constructor(private readonly options: PipelineHostSupervisorOptions) {
    this.ownerLease = options.remoteOwner?.lease;
    const ttl = options.remoteOwner?.leaseTtlMs;
    if (ttl !== undefined && !leaseTtlInRange(ttl))
      throw new RangeError('The owner lease TTL is out of range.');
    this.leaseTtlMs = ttl;
    this.offOwnerChange = options.owner?.onOwnerChange((subscribed) =>
      this.ownerChanged(subscribed),
    );
    this.offOwnerEpochEnd = options.owner?.onOwnerEpochEnd?.((replaced) =>
      this.ownerEpochEnded(replaced),
    );
  }

  public get portableLaunches(): boolean {
    return this.options.resolvePortableLaunch !== undefined;
  }

  public runningExecutionIds(): readonly string[] {
    const host = this.host;
    return host && !host.exited
      ? [...new Set([...host.executions, ...host.pendingStarts])]
      : [];
  }

  private noteRenewal(expiresAt: number): void {
    if (
      this.renewedLeaseExpiresAt !== undefined &&
      expiresAt <= this.renewedLeaseExpiresAt
    )
      return;
    this.renewedLeaseExpiresAt = expiresAt;
    for (const rearm of this.ownerWaits) rearm();
    if (this.ownerAbsentTimer !== undefined) {
      clearTimeout(this.ownerAbsentTimer);
      this.ownerAbsentTimer = undefined;
      this.armOwnerAbsence();
    }
  }

  public observeOwnerLease(observation: PipelineOwnerLeaseObservation): void {
    const lease = this.ownerLease;
    if (!lease || this.leaseEnded()) return;
    if (observation.kind === 'superseded') {
      if (
        observation.leaseEpoch === undefined ||
        observation.leaseEpoch > lease.leaseEpoch
      )
        this.closeLease();
      return;
    }
    if (observation.lease.leaseEpoch > lease.leaseEpoch)
      return this.closeLease();
    if (observation.lease.leaseEpoch !== lease.leaseEpoch) return;
    this.noteRenewal(observation.lease.expiresAt);
    if (observation.lease.expiresAt <= lease.expiresAt) return;
    this.ownerLease = observation.lease;
    const host = this.host;
    if (host && !host.exited) void this.forwardLease(host, observation);
  }

  private closeLease(): void {
    this.leaseClosed = true;
    const host = this.host;
    if (host && !host.exited) this.terminateFenced(host);
  }

  private async forwardLease(
    host: LiveHost,
    observation: PipelineOwnerLeaseObservation,
  ): Promise<PipelineOwnerLeaseAnswer['state'] | null> {
    let answer: unknown;
    try {
      answer = await this.send(
        host,
        { op: 'lease', observation },
        this.requestTimeoutMs,
      );
    } catch {
      return null;
    }
    const reported =
      typeof answer === 'object' && answer !== null && 'state' in answer
        ? answer.state
        : null;
    const state =
      reported === 'held' || reported === 'lapsed' || reported === 'superseded'
        ? reported
        : null;
    if (state !== null && state !== 'held' && this.host === host)
      this.closeLease();
    return state;
  }

  public async ready(): Promise<void> {
    await this.liveHost();
  }

  private beginOwnerAdmission(ownerBound: boolean): (() => void) | undefined {
    if (!ownerBound) return;
    if (this.ownerQuitting) throw pipelineOwnerUnavailableError();
    let finish: () => void;
    const admission = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.ownerAdmissions.add(admission);
    return (): void => {
      this.ownerAdmissions.delete(admission);
      finish();
    };
  }

  public async start(
    params: WorkerPipelineExecutionStartParams,
    signal: AbortSignal,
    secrets: RedeemedExecutionSecrets,
    execution?: CanopyHostExecution,
  ): Promise<WorkerPipelineExecution> {
    return this.withNewStart('start', params, execution, async (prepared) => {
      const { executionId } = params;
      const run = this.runStart(params, signal, prepared, secrets);
      this.starts.set(executionId, run);
      try {
        return await run;
      } finally {
        if (this.starts.get(executionId) === run)
          this.starts.delete(executionId);
      }
    });
  }

  private async withNewStart<T extends WorkerPipelineExecution | null>(
    phase: 'admit' | 'start',
    params: WorkerPipelineExecutionStartParams,
    execution: CanopyHostExecution | undefined,
    begin: (prepared: PreparedStart) => Promise<T>,
  ): Promise<WorkerPipelineExecution | T> {
    const { executionId } = params;
    const joined = this.existingStart(params, execution);
    if (joined) return joined;
    const generation = this.ownerGeneration;
    let release: (() => void) | undefined;
    let prepared: PreparedStart | undefined;
    try {
      if (this.options.hasStoredExecution && !params.portableLaunch) {
        if (
          phase === 'start' &&
          execution?.pipelineLaunch?.ownerBound &&
          !this.ownerQuitting
        ) {
          prepared = this.prepareStart(params, execution);
          release = this.beginOwnerAdmission(this.appTakes(prepared));
        }
        const stored = await this.options
          .hasStoredExecution(executionId)
          .catch((error: unknown) => {
            throw pipelineStartFailedError(error);
          });
        const current = this.existingStart(params, execution);
        if (release && (current || generation !== this.ownerGeneration)) {
          release();
          release = undefined;
        }
        if (current) return await current;
        if (stored)
          throw pipelineStartFailedError(
            new Error('The workflow run ID is already in use.'),
          );
      }
      if (this.host?.draining)
        throw this.host.drainFailure ?? pipelineHostUnavailableError();
      prepared ??= this.prepareStart(params, execution);
      if (phase === 'start')
        release ??= this.beginOwnerAdmission(
          prepared.ownerBound && !this.mayStartWithoutApp(prepared),
        );
      return await begin(prepared);
    } finally {
      release?.();
    }
  }

  private prepareStart(
    params: WorkerPipelineExecutionStartParams,
    execution: CanopyHostExecution | undefined,
  ): PreparedStart {
    const { portableLaunch } = params;
    const pipelineLaunch = execution?.pipelineLaunch;
    if (portableLaunch !== undefined) {
      const resolve = this.options.resolvePortableLaunch;
      if (!resolve || pipelineLaunch !== undefined)
        throw pipelinePortableLaunchRefusedError();
      this.admitLeaseTtl(portableLaunch.delegationLease.leaseTtlMs);
      const { secrets: _bindings, ...recoverable } = params;
      void _bindings;
      return {
        outsideApp: false,
        ownerBound: portableLaunch.ownerBound === true,
        recoverable: { ...recoverable, portableLaunch },
        resolve: (secrets) => resolve({ ...params, portableLaunch }, secrets),
      };
    }
    if (!execution || !pipelineLaunch) throw pipelineLaunchUnavailableError();
    return {
      outsideApp: execution.pipelineOrigin?.desktopPeer === false,
      ownerBound: pipelineLaunch.ownerBound === true,
      localLaunch: pipelineLaunch,
      resolve: () =>
        this.options.resolveLaunch(params, { ...execution, pipelineLaunch }),
    };
  }

  private admitLeaseTtl(ttl: number): void {
    if (!this.options.remoteOwner) return;
    if (this.leaseTtlMs === undefined) {
      if (!leaseTtlInRange(ttl)) throw pipelineLaunchRefusedError();
      this.leaseTtlMs = ttl;
      return;
    }
    if (ttl !== this.leaseTtlMs) throw pipelineLaunchRefusedError();
  }

  public async admitStart(
    params: WorkerPipelineExecutionStartParams,
    execution?: CanopyHostExecution,
  ): Promise<WorkerPipelineExecution | null> {
    return this.withNewStart('admit', params, execution, async (prepared) => {
      if (
        prepared.ownerBound &&
        (this.ownerQuitting || !this.appTakes(prepared))
      ) {
        const refusal = await this.refusalWithoutApp(params, prepared);
        const current = this.existingStart(params, execution);
        if (current) return current;
        if (refusal !== undefined)
          throw pipelineOwnerUnavailableError(
            {
              retryable:
                this.options.remoteOwner !== undefined ||
                refusal.reason === 'membership_pending',
            },
            prepared.outsideApp ||
              refusal.reason === 'tracked_plan' ||
              refusal.reason === 'membership_pending'
              ? refusal
              : undefined,
          );
      }
      return null;
    });
  }

  public async checkAgentSteps(
    params: WorkerPipelineExecutionStartParams,
    execution: CanopyHostExecution,
    signal: AbortSignal,
  ): Promise<void> {
    await this.withNewStart('admit', params, execution, async (prepared) => {
      const start = await prepared.resolve(NO_EXECUTION_SECRETS);
      try {
        await this.admitWithoutApp(start, 'start', signal);
      } finally {
        this.endUnstartedRun(params.executionId);
      }
      return null;
    });
  }

  private existingStart(
    params: WorkerPipelineExecutionStartParams,
    execution: CanopyHostExecution | undefined,
  ): Promise<WorkerPipelineExecution> | undefined {
    const { executionId } = params;
    const joined = this.starts.get(executionId);
    const host = this.host;
    if (joined || host?.executions.has(executionId)) {
      try {
        this.prepareStart(params, execution);
      } catch (error) {
        throw pipelineStartFailedError(error);
      }
    }
    const matching = (
      current: WorkerPipelineExecution | null,
    ): WorkerPipelineExecution => {
      const identity =
        params.runScope === 'global' && !params.portableLaunch
          ? { ...params, workspaceId: null, worktreeId: null }
          : params;
      if (!current || !matchesLaunch(current, identity))
        throw pipelineStartFailedError(
          new Error('The stored workflow run does not match this start.'),
        );
      return current;
    };
    if (joined) return joined.then(matching);
    if (host?.uncertainStarts.has(executionId)) throw this.lostAfterPost(host);
    if (this.controlling.has(executionId) || host?.provisional.has(executionId))
      throw pipelineStartFailedError(
        new Error('A control of this workflow run is under way.'),
      );
    if (host?.executions.has(executionId)) {
      if (host.draining) throw this.lostAfterPost(host);
      return this.get(executionId).then(matching, () => {
        throw this.lostAfterPost(host);
      });
    }
    if (
      this.localLaunches.has(executionId) ||
      host?.pendingStarts.has(executionId)
    )
      throw pipelineStartFailedError(
        new Error('The workflow run ID is already in use.'),
      );
    return undefined;
  }

  private appTakes(prepared: PreparedStart): boolean {
    return (
      this.options.owner?.ownerSubscribed() === true && !prepared.outsideApp
    );
  }

  private mayStartWithoutApp(prepared: PreparedStart): boolean {
    return (
      this.options.noAppOwner !== undefined &&
      !this.options.remoteOwner &&
      prepared.ownerBound &&
      prepared.localLaunch !== undefined &&
      this.options.owner?.ownerSubscribed() !== true
    );
  }

  private async refusalWithoutApp(
    params: WorkerPipelineExecutionStartParams,
    prepared: PreparedStart,
  ): Promise<WorkerPipelineWithoutAppRefusalDetails | undefined> {
    const { noAppOwner } = this.options;
    const { localLaunch } = prepared;
    if (!noAppOwner || !localLaunch || this.options.remoteOwner)
      return { reason: 'custody' };
    if (!this.mayStartWithoutApp(prepared)) return { reason: 'app_connected' };
    try {
      return refusalDetailsOf(
        await noAppOwner.refusal(params, localLaunch, prepared.outsideApp),
      );
    } catch (error) {
      if (isPipelineReviewAccountUnusable(error)) throw error;
      return { reason: 'owner' };
    }
  }

  private needsApp(
    executionId: string,
    held: PipelineHostLaunch | undefined,
    relaunch?: PipelineRelaunch,
  ): boolean {
    return ownerBoundOf(held, relaunch) && !this.noAppRuns.has(executionId);
  }

  public adoptStart(
    params: WorkerPipelineExecutionStartParams,
    stored: WorkerPipelineExecution,
  ): Promise<WorkerPipelineExecution> {
    if (!matchesLaunch(stored, params))
      throw pipelineStartFailedError(
        new Error('The stored workflow run does not match this start.'),
      );
    if (this.controlling.has(params.executionId))
      throw pipelineStartFailedError(
        new Error('A control of this workflow run is under way.'),
      );
    if (this.host?.drainFailure) throw this.lostAfterPost(this.host);
    const { recoverable } = this.prepareStart(params, undefined);
    if (!recoverable) return Promise.resolve(stored);
    if (!this.recoverable.has(params.executionId))
      this.keepRecoverable(recoverable);
    return Promise.resolve(stored);
  }

  public leaseHeld(): boolean {
    return !this.leaseEnded();
  }

  private guardLaunch(
    host: LiveHost,
    signal: AbortSignal | undefined,
    check: () => Promise<void>,
    bindingsSpent: boolean,
    retry: boolean,
    operation: 'start' | 'control',
  ): Promise<() => boolean> {
    return readPipelineAccess(
      this.options.noAppOwner?.guardAccess,
      signal
        ? AbortSignal.any([signal, host.lifetime.signal])
        : host.lifetime.signal,
      check,
      () => {
        if (signal?.aborted)
          return operation === 'start'
            ? pipelineStartFailedError(
                new Error('The workflow start was cancelled.'),
              )
            : pipelineControlFailedError(
                new Error('The workflow control was cancelled.'),
              );
        if (host.exited || host.draining)
          return operation === 'start'
            ? (host.drainFailure ?? pipelineHostUnavailableError())
            : this.lostAfterPost(host);
        return pipelineOwnerUnavailableError(
          { retryable: !bindingsSpent },
          { reason: 'membership_pending' },
        );
      },
      retry,
    );
  }

  private async requireNoAppStart(
    params: WorkerPipelineExecutionStartParams,
    prepared: PreparedStart,
  ): Promise<void> {
    const refusal =
      (await this.refusalWithoutApp(params, prepared)) ??
      (this.mayStartWithoutApp(prepared)
        ? undefined
        : { reason: 'app_connected' as const });
    if (refusal !== undefined)
      throw pipelineOwnerUnavailableError(
        {
          retryable:
            (this.options.remoteOwner !== undefined ||
              refusal.reason === 'membership_pending') &&
            params.secrets === undefined,
        },
        prepared.outsideApp ||
          refusal.reason === 'tracked_plan' ||
          refusal.reason === 'membership_pending'
          ? refusal
          : undefined,
      );
  }

  private async runStart(
    params: WorkerPipelineExecutionStartParams,
    signal: AbortSignal,
    prepared: PreparedStart,
    secrets: RedeemedExecutionSecrets,
  ): Promise<WorkerPipelineExecution> {
    const ownerLossesAtStart = this.ownerLosses;
    const withoutApp = prepared.ownerBound && !this.appTakes(prepared);
    if (withoutApp) await this.requireNoAppStart(params, prepared);
    const resolved = await prepared.resolve(secrets);
    const resolvedStart = withoutApp
      ? await this.admitWithoutApp(resolved, 'start', signal)
      : resolved;
    try {
      const host = await this.acquireLaunchHost();
      try {
        return await this.startOnHost(
          host,
          params,
          signal,
          prepared,
          resolvedStart,
          withoutApp,
          ownerLossesAtStart,
        );
      } finally {
        this.releaseLaunchHost(host);
      }
    } finally {
      if (withoutApp) this.endUnstartedRun(params.executionId);
    }
  }

  private async admitWithoutApp(
    start: PipelineHostLaunch,
    phase: 'start' | 'retained',
    signal: AbortSignal,
  ): Promise<PipelineHostLaunch> {
    const admitted = await this.options.noAppOwner?.admitAgentSteps?.(
      start,
      phase,
      signal,
    );
    return { ...(admitted ?? start), withoutApp: true };
  }

  private endUnstartedRun(executionId: string): void {
    if (!this.host?.executions.has(executionId))
      this.options.noAppOwner?.endRun?.(executionId);
  }

  private async startOnHost(
    host: LiveHost,
    params: WorkerPipelineExecutionStartParams,
    signal: AbortSignal,
    prepared: PreparedStart,
    resolvedStart: PipelineHostLaunch,
    withoutApp: boolean,
    ownerLossesAtStart: number,
  ): Promise<WorkerPipelineExecution> {
    await this.sendOwnerRequestFloor(host);
    const authority =
      !this.options.remoteOwner && prepared.ownerBound && !withoutApp
        ? await this.options.prepareOwnerRun?.(
            Object.freeze({
              executionId: params.executionId,
              owner: params.owner,
              runScope: params.runScope,
              workspaceId: params.workspaceId,
              worktreeId: params.worktreeId,
            }),
            resolvedStart,
            signal,
          )
        : undefined;
    const survival = WorkerPipelineSurvivalAssessmentSchema.safeParse(
      authority?.survivalAssessment,
    );
    const assessment =
      survival.success &&
      isDeepStrictEqual(survival.data.identity, {
        executionId: params.executionId,
        owner: params.owner,
        runScope: params.runScope,
        workspaceId: params.workspaceId,
        worktreeId: params.worktreeId,
      })
        ? survival.data
        : undefined;
    const start: PipelineHostLaunch = {
      ...resolvedStart,
      survivalAssessment: assessment,
    };
    if (withoutApp)
      await this.saveNoAppRun(
        start,
        prepared.outsideApp,
        pipelineStartFailedError,
      );
    let posted = false;
    try {
      return await this.postStart(host, params, signal, prepared, start, {
        withoutApp,
        ownerLossesAtStart,
        authority,
        assessment,
        onPosted: () => {
          posted = true;
        },
      });
    } catch (error) {
      if (withoutApp && !(posted && mayHaveStarted(error)))
        await this.forgetNoAppRun(params.executionId);
      throw error;
    }
  }

  private async postStart(
    host: LiveHost,
    params: WorkerPipelineExecutionStartParams,
    signal: AbortSignal,
    prepared: PreparedStart,
    start: PipelineHostLaunch,
    {
      withoutApp,
      ownerLossesAtStart,
      authority,
      assessment,
      onPosted,
    }: {
      readonly withoutApp: boolean;
      readonly ownerLossesAtStart: number;
      readonly authority: PipelineOwnerRunAuthority | undefined;
      readonly assessment: WorkerPipelineSurvivalAssessment | undefined;
      readonly onPosted: () => void;
    },
  ): Promise<WorkerPipelineExecution> {
    if (withoutApp) {
      for (let retry = false; ; retry = true) {
        const confirm = await this.guardLaunch(
          host,
          signal,
          () => this.requireNoAppStart(params, prepared),
          params.secrets !== undefined,
          retry,
          'start',
        );
        if (confirm()) break;
      }
      if (!this.mayStartWithoutApp(prepared))
        throw pipelineOwnerUnavailableError(
          { retryable: false },
          { reason: 'app_connected' },
        );
    }
    if (signal.aborted) {
      this.disposeOwnerAuthority(authority);
      throw pipelineStartFailedError(
        new Error('The workflow start was cancelled.'),
      );
    }
    if (host.exited || host.draining) {
      this.disposeOwnerAuthority(authority);
      throw host.drainFailure ?? pipelineHostUnavailableError();
    }
    const { executionId } = params;
    this.revokeSurvivalAcrossCatalog(start.launch, executionId);
    host.pendingStarts.add(executionId);
    const route = withoutApp
      ? noAppRunOf(start, executionId, true, prepared.outsideApp)
      : undefined;
    if (route) host.provisional.set(executionId, route);
    if (authority !== undefined) this.ownerRuns.set(executionId, authority);
    if (
      authority !== undefined &&
      !this.options.remoteOwner &&
      assessment?.disposition === 'continues'
    ) {
      this.survivalCandidates.add(executionId);
      this.survivalCatalogs.set(executionId, appliedCatalogOf(start.launch));
    }
    authority?.bindCheckpoint?.(async (blocker): Promise<void> => {
      if (
        this.ownerRuns.get(executionId) !== authority &&
        this.retiredOwnerRuns.get(executionId) !== authority
      )
        return;
      if (!this.revokingRuns.has(executionId))
        void this.revokeAndPause(executionId, blocker);
      await this.answerPaused(executionId, new AbortController().signal);
    });
    let projection: WorkerPipelineExecution;
    let settledEarly: boolean;
    let revoked: SurvivalBlocker | undefined;
    onPosted();
    try {
      projection = await this.sendStart(host, start);
    } catch (error) {
      this.endObservers(host, executionId);
      this.releaseOwnerAuthority(executionId);
      throw error;
    } finally {
      if (route && host.provisional.get(executionId) === route)
        host.provisional.delete(executionId);
      host.pendingStarts.delete(executionId);
      this.survivalCandidates.delete(executionId);
      revoked = this.revokedCandidates.get(executionId);
      this.revokedCandidates.delete(executionId);
      settledEarly = host.settledEarly.delete(executionId);
    }
    if (host.fenced) {
      this.releaseOwnerAuthority(executionId);
      throw pipelineHostLostError();
    }
    if (prepared.recoverable) this.keepRecoverable(prepared.recoverable);
    else this.keepLocalLaunch(executionId, start, route);
    if (
      !this.options.remoteOwner &&
      assessment?.disposition === 'continues' &&
      isDeepStrictEqual(projection.survival, assessment) &&
      authority !== undefined &&
      this.ownerRuns.get(executionId) === authority
    )
      this.survivesOwnerLoss.add(executionId);
    else {
      this.detachedOwnerRuns.delete(executionId);
      this.survivalCatalogs.delete(executionId);
    }
    if (
      revoked !== undefined &&
      projection.survival?.disposition === 'continues' &&
      !host.exited &&
      !settledEarly &&
      !isSettled(projection)
    ) {
      void this.send(
        host,
        { op: 'invalidateSurvival', executionId, blocker: revoked },
        this.requestTimeoutMs,
      ).catch(() => undefined);
      projection = {
        ...projection,
        survival: {
          ...projection.survival,
          disposition: 'pauses',
          blockers: [revoked],
        },
      };
    }
    if (
      this.survivesOwnerLoss.has(executionId) &&
      (this.options.owner?.ownerSubscribed() !== true ||
        this.ownerLosses !== ownerLossesAtStart)
    ) {
      this.detachedOwnerRuns.add(executionId);
      this.withdrawAppOwnerCalls(({ runId }) => runId === executionId);
    }
    if (!host.exited && !settledEarly && !isSettled(projection)) {
      this.admitRunning(host, executionId, prepared.ownerBound && !withoutApp);
      this.pauseAdmittedRevoked(executionId);
    } else this.releaseOwnerAuthority(executionId);
    return projection;
  }

  private admitRunning(
    host: LiveHost,
    executionId: string,
    ownerBound: boolean,
  ): void {
    if (host.executions.has(executionId)) return;
    host.executions.add(executionId);
    if (ownerBound) {
      this.ownerBound.add(executionId);
      this.ownerBoundGeneration.set(executionId, this.ownerGeneration);
      if (this.ownerGone) void this.pauseOwnerBound();
    }
    const release = this.options.holdExecution?.(executionId);
    if (release) this.releases.set(executionId, release);
  }

  private keepRecoverable(start: RecoverableStart): void {
    this.recoverable.delete(start.executionId);
    this.recoverable.set(start.executionId, start);
    const oldest = this.recoverable.keys().next();
    if (this.recoverable.size > RECOVERABLE_RUNS_MAX && !oldest.done)
      this.recoverable.delete(oldest.value);
  }

  private keepLocalLaunch(
    executionId: string,
    launch: PipelineHostLaunch,
    route?: PipelineNoAppRun,
  ): void {
    if (route) this.noAppRuns.set(executionId, route);
    this.localLaunches.delete(executionId);
    this.localLaunches.set(executionId, retainedLaunchOf(launch));
    if (this.localLaunches.size > RECOVERABLE_RUNS_MAX) {
      const host = this.host;
      const running =
        host && !host.exited
          ? new Set([...host.executions, ...host.pendingStarts])
          : new Set<string>();
      for (const id of this.localLaunches.keys()) {
        if (
          !this.controlling.has(id) &&
          !this.starts.has(id) &&
          !running.has(id)
        ) {
          this.localLaunches.delete(id);
          this.noAppRuns.delete(id);
          break;
        }
      }
    }
  }

  private async saveNoAppRun(
    {
      params,
      launch,
      projectFolder,
      agentPayer,
      reviewAccount,
    }: PipelineHostLaunch,
    outsideApp: boolean,
    failed: (cause: unknown) => CanopyOperationError,
  ): Promise<void> {
    await this.options.noAppRunRecords
      ?.save({
        params,
        launch,
        outsideApp,
        projectFolder,
        agentPayer,
        reviewAccount,
      })
      .catch((error: unknown) => {
        throw failed(error);
      });
  }

  private async isStored(target: string): Promise<boolean> {
    try {
      return (await this.options.hasStoredExecution?.(target)) ?? false;
    } catch (error) {
      throw pipelineControlFailedError(error);
    }
  }

  private async forgetNoAppRun(executionId: string): Promise<void> {
    await this.options.noAppRunRecords
      ?.forget(executionId)
      .catch(() => undefined);
  }

  private async recordedRun(
    executionId: string,
    control: ControlSecretEnv,
  ): Promise<PipelineHostLaunch | undefined> {
    const { noAppOwner, noAppRunRecords, remoteOwner } = this.options;
    const record =
      noAppOwner && !remoteOwner
        ? await noAppRunRecords?.load(executionId)
        : undefined;
    if (!record) return undefined;
    const sent = control?.processEnvironment;
    const { agentPayer, reviewAccount } = record;
    const restored: PipelineHostLaunch = {
      ...(await this.options.resolveLaunch(record.params, {
        childEnvironment: {
          ...(sent && Object.keys(sent).length > 0
            ? sent
            : record.processEnvironment),
        },
        pipelineLaunch: record.launch,
      })),
      ...(agentPayer && { agentPayer }),
      ...(reviewAccount !== undefined && { reviewAccount }),
      withoutApp: true,
    };
    if (restored.projectFolder !== record.projectFolder)
      throw pipelineLaunchRefusedError();
    const current = this.localLaunches.get(executionId);
    if (current) return current;
    this.keepLocalLaunch(
      executionId,
      restored,
      noAppRunOf(restored, executionId, true, record.outsideApp),
    );
    return this.localLaunches.get(executionId) ?? restored;
  }

  private async sendStart(
    host: LiveHost,
    start: PipelineHostLaunch,
  ): Promise<WorkerPipelineExecution> {
    let value: unknown;
    try {
      value = await this.send(
        host,
        { op: 'start', start },
        this.requestTimeoutMs,
      );
    } catch (error) {
      if (error instanceof HostRequestFailure) {
        if (error.code === 'model_steps')
          throw pipelineModelStepsUnsupportedError();
        if (isPipelineSandboxErrorCode(error.code))
          throw pipelineSandboxAdmissionError(error.code);
        if (error.code === 'host_steps') throw pipelineLaunchRefusedError();
        if (error.code === 'package')
          throw pipelinePackageRefusedError('changed');
        if (error.code === 'workflow' && error.answer)
          throw pipelineWorkflowRefusedError(error.answer);
        if (error.reason === 'exited') throw pipelineHostLostError();
        if (error.reason === 'timeout')
          return this.drainAfterPost(host, start.params.executionId);
      }
      throw pipelineStartFailedError(
        new Error('The pipeline host refused the start.'),
        factsOf(error),
      );
    }
    const parsed = WorkerPipelineExecutionSchema.safeParse(value);
    if (parsed.success && matchesLaunch(parsed.data, start.params))
      return parsed.data;
    const stored = await this.reconcileLaunch(host, start);
    if (stored) return stored;
    throw pipelineStartFailedError(
      new Error('The pipeline host refused the start.'),
    );
  }

  private async reconcileLaunch(
    host: LiveHost,
    start: PipelineHostLaunch,
    operation: 'start' | 'retry' = 'start',
  ): Promise<WorkerPipelineExecution | null> {
    const value = await this.send(
      host,
      { op: 'get', executionId: start.params.executionId },
      this.requestTimeoutMs,
    ).catch(() => undefined);
    if (host.exited && operation === 'start') throw pipelineHostLostError();
    if (host.exited || value === null) return null;
    const parsed = WorkerPipelineExecutionSchema.safeParse(value);
    if (parsed.success && matchesLaunch(parsed.data, start.params))
      return parsed.data;
    if (operation === 'start')
      return this.drainAfterPost(host, start.params.executionId);
    await this.drainFaultedHost(host);
    return null;
  }

  private lostAfterPost(host: LiveHost): CanopyOperationError {
    if (!host.drainFailure) return pipelineHostLostError();
    return new CanopyOperationError({
      ...host.drainFailure.payload,
      code: 'worker.pipeline.hostLost',
    });
  }

  private async drainAfterPost(
    host: LiveHost,
    startId?: string,
  ): Promise<never> {
    if (startId !== undefined) host.uncertainStarts.add(startId);
    try {
      await this.drainFaultedHost(host);
    } catch (error) {
      if (error !== host.drainFailure) throw error;
    }
    throw this.lostAfterPost(host);
  }

  private async drainFaultedHost(host: LiveHost): Promise<void> {
    if (host.exited) return;
    if (!host.draining) {
      host.draining = Promise.race([
        this.waitForExit(host),
        delay(EXIT_GRACE_MS),
      ]);
      this.clearIdle(host);
      this.abortHostCalls(host);
      host.process.kill();
    }
    await host.draining;
    if (host.exited) return;
    if (!host.drainFailure) {
      host.drainFailure = new CanopyOperationError({
        kind: 'unavailable',
        code: 'worker.pipeline.hostUnavailable',
        message:
          "Couldn't confirm that the workflow service stopped. Wait for it to exit before starting or resuming runs.",
        retry: { kind: 'never' },
      });
      for (const observers of host.observers.values())
        for (const observer of [...observers])
          observer.onEnd?.(host.drainFailure.payload);
      host.observers.clear();
    }
    throw host.drainFailure;
  }

  private endObservers(host: LiveHost, executionId: string): void {
    const observers = host.observers.get(executionId);
    if (!observers) return;
    host.observers.delete(executionId);
    const notFound = pipelineExecutionNotFoundError().payload;
    for (const observer of [...observers]) observer.onEnd?.(notFound);
    this.scheduleIdleStop(host);
  }

  public async control(
    request: PipelineControlRequest,
    signal: AbortSignal,
    secrets: RedeemedExecutionSecrets,
  ): Promise<WorkerPipelineControlResult> {
    const resolve = this.options.resolvePortableLaunch;
    const kept = this.recoverable.get(request.params.executionId);
    const control = hostControlOf(request);
    if (!resolve || !kept || !control) throw pipelineLaunchUnavailableError();
    const target = controlTargetOf(control);
    const claimed = [kept.executionId, target];
    if (
      claimed.some(
        (executionId) =>
          this.controlling.has(executionId) || this.starts.has(executionId),
      )
    )
      throw pipelineControlFailedError(
        new Error('Another control or start of this run is under way.'),
      );
    const release = this.beginOwnerAdmission(
      kept.portableLaunch.ownerBound === true,
    );
    for (const executionId of claimed) this.controlling.add(executionId);
    try {
      return await this.runControl(request, control, kept, target, signal, {
        resolve,
        secrets,
      });
    } finally {
      for (const executionId of claimed) this.controlling.delete(executionId);
      release?.();
    }
  }

  private async runControl(
    request: PipelineControlRequest,
    control: PipelineHostControl,
    kept: RecoverableStart,
    target: string,
    signal: AbortSignal,
    {
      resolve,
      secrets,
    }: {
      readonly resolve: NonNullable<
        PipelineHostSupervisorOptions['resolvePortableLaunch']
      >;
      readonly secrets: RedeemedExecutionSecrets;
    },
  ): Promise<WorkerPipelineControlResult> {
    const ownerBound = kept.portableLaunch.ownerBound === true;
    if (ownerBound && this.options.owner?.ownerSubscribed() !== true)
      throw pipelineOwnerUnavailableError({
        retryable:
          this.options.remoteOwner !== undefined && !hasSecretBindings(request),
      });
    const start = await resolve({ ...kept, executionId: target }, secrets);
    const host = await this.liveHost();
    await this.sendOwnerRequestFloor(host);
    if (signal.aborted)
      throw pipelineControlFailedError(
        new Error('The workflow control was cancelled.'),
      );
    this.revokeSurvivalAcrossCatalog(start.launch, target);
    host.pendingStarts.add(target);
    let result: WorkerPipelineControlResult;
    try {
      ({ result } = await this.sendControl(host, control, start));
    } finally {
      host.pendingStarts.delete(target);
      host.settledEarly.delete(target);
    }
    if (host.fenced) throw pipelineHostLostError();
    if (target !== kept.executionId)
      this.keepRecoverable({ ...kept, executionId: target });
    if (
      result.outcome === 'started' &&
      !host.exited &&
      !isSettled(result.execution)
    ) {
      this.admitRunning(host, target, ownerBound);
      await this.releaseIfSettled(host, target);
    }
    return result;
  }

  private async releaseIfSettled(
    host: LiveHost,
    executionId: string,
  ): Promise<void> {
    let current: WorkerPipelineExecution | null;
    try {
      current = await this.get(executionId);
    } catch {
      return;
    }
    if (
      current &&
      isSettled(current) &&
      this.host === host &&
      host.executions.delete(executionId)
    ) {
      this.releaseExecution(executionId);
      this.scheduleIdleStop(host);
    }
  }

  private async restoreLaunch(
    executionId: string,
    relaunch: PipelineRelaunch,
  ): Promise<PipelineHostLaunch> {
    if (
      this.noAppRuns.has(executionId) ||
      (await this.options.noAppRunRecords?.load(executionId))
    )
      throw pipelineLaunchRefusedError();
    const saved = await this.get(executionId);
    if (!saved) throw pipelineExecutionNotFoundError();
    if (saved.owner === null) throw pipelineLaunchRefusedError();
    try {
      return {
        ...(await this.options.resolveLaunch(
          {
            executionId,
            pipelineId: saved.pipelineId,
            definitionSource: saved.definitionSource,
            runScope: saved.runScope,
            workspaceId: saved.workspaceId,
            worktreeId: saved.worktreeId,
            owner: saved.owner,
            initiationSource: 'unknown',
          },
          {
            ...relaunch,
            pipelineLaunch: {
              ...relaunch.pipelineLaunch,
              pipeline: {},
              pipelinePackage: undefined,
              parent: undefined,
              inputs: undefined,
              initiator: undefined,
              agentOrigin: undefined,
              botModeOrigins: undefined,
              pipelinePreferenceLocator: undefined,
              sharedPipelineSource: undefined,
              curatedPipelineSource: undefined,
            },
          },
        )),
        restored: true,
      };
    } catch (error) {
      const code =
        error instanceof CanopyOperationError ? error.payload.code : undefined;
      throw code === 'worker.pipeline.launchRefused' ||
        code === 'worker.pipeline.modelStepsUnsupported'
        ? pipelineLaunchRefusedError()
        : pipelineControlFailedError(error);
    }
  }

  private launchToControl(
    executionId: string,
    held: PipelineHostLaunch | undefined,
    relaunch: PipelineRelaunch | undefined,
  ): Promise<PipelineHostLaunch> {
    if (relaunch) return this.restoreLaunch(executionId, relaunch);
    if (!held) throw pipelineExecutionNotFoundError();
    return Promise.resolve(held);
  }

  private refusedLaunch(
    executionId: string,
    relaunch: PipelineRelaunch | undefined,
  ): CanopyOperationError {
    if (relaunch) return pipelineLaunchRefusedError();
    this.localLaunches.delete(executionId);
    return pipelineExecutionNotFoundError();
  }

  private async sendControl(
    host: LiveHost,
    control: PipelineHostControl,
    start: PipelineHostLaunch,
    {
      rejected,
      invalid,
      relaunch,
    }: {
      readonly rejected?: () => void;
      readonly invalid?: () => Promise<void>;
      readonly relaunch?: PipelineRelaunch;
    } = {},
  ): Promise<ControlAnswer> {
    let value: unknown;
    try {
      value = await this.send(
        host,
        { op: 'control', control, start },
        this.requestTimeoutMs,
      );
    } catch (error) {
      if (error instanceof HostRequestFailure) {
        if (error.reason === 'refused' || error.reason === 'unavailable')
          rejected?.();
        if (error.code === 'not_found') throw pipelineExecutionNotFoundError();
        if (refusesRestoredLaunch(start, error))
          throw this.refusedLaunch(control.params.executionId, relaunch);
        if (error.code === 'package')
          throw pipelinePackageRefusedError('changed');
        if (isPipelineSandboxErrorCode(error.code))
          throw pipelineSandboxAdmissionError(error.code);
        if (error.code === 'paired_device' && error.answer)
          throw pipelinePairedDeviceRefusedError(error.answer);
        if (error.code === 'run_changed') throw pipelineRunChangedError();
        if (error.reason === 'exited') throw pipelineHostLostError();
        if (error.reason === 'timeout') {
          await this.drainFaultedHost(host);
          throw pipelineControlFailedError(
            new Error('The pipeline host did not answer.'),
          );
        }
      }
      throw pipelineControlFailedError(
        new Error('The pipeline host refused the control.'),
        factsOf(error),
      );
    }
    const replayed = isPipelineHostControlReceipt(value);
    const parsed = WorkerPipelineControlResultSchema.safeParse(
      isPipelineHostControlReceipt(value) ? value.result : value,
    );
    if (
      !parsed.success ||
      (invalid && !matchesLaunch(parsed.data.execution, start.params))
    ) {
      await invalid?.();
      throw pipelineControlFailedError(
        new Error('The pipeline host refused the control.'),
      );
    }
    return { result: parsed.data, replayed };
  }

  private async admitControlPaths(
    stored: PipelineHostLaunch,
    control: ControlSecretEnv,
  ): Promise<ControlSecretEnv> {
    const { cwd, repoPath } = control ?? {};
    const named = cwd !== undefined || repoPath !== undefined;
    const admit = this.options.resolveControlPaths;
    if (!admit) {
      if (named) throw pipelineLaunchRefusedError();
      return control;
    }
    const admitted = await admit(stored, {
      ...(cwd !== undefined && { cwd }),
      ...(repoPath !== undefined && { repoPath }),
    });
    if (!control || !named) return control;
    return {
      ...control,
      ...(cwd !== undefined && { cwd: admitted.cwd }),
      ...(repoPath !== undefined && { repoPath: admitted.repoPath }),
    };
  }

  private async reconcileRetry(
    host: LiveHost,
    start: PipelineHostLaunch,
    route?: PipelineNoAppRun,
  ): Promise<void> {
    const { executionId } = start.params;
    const stored = await this.reconcileLaunch(host, start, 'retry');
    if (host.exited || host.provisional.get(executionId) !== route) return;
    if (!stored) {
      host.provisional.delete(executionId);
      return;
    }
    this.keepLocalLaunch(executionId, start, route);
    host.provisional.delete(executionId);
    if (!isSettled(stored) && !host.settledEarly.has(executionId))
      this.admitRunning(host, executionId, this.needsApp(executionId, start));
  }

  private async recheckNoAppLaunch(
    source: PipelineNoAppRun,
    stored: PipelineHostLaunch,
    bindingsSpent = false,
    target = stored.params.executionId,
  ): Promise<void> {
    const owner = this.options.noAppOwner;
    if (!owner) throw pipelineOwnerUnavailableError();
    const refusal = refusalDetailsOf(
      await owner
        .refusal(
          { ...stored.params, executionId: target },
          stored.launch,
          source.outsideApp === true,
          'retained',
        )
        .catch((error: unknown) => {
          if (isPipelineReviewAccountUnusable(error)) throw error;
          return 'owner' as const;
        }),
    );
    if (refusal !== undefined)
      throw pipelineOwnerUnavailableError(
        {
          retryable: refusal.reason === 'membership_pending' && !bindingsSpent,
        },
        refusal,
      );
    if (this.noAppRuns.get(stored.params.executionId) !== source)
      throw pipelineOwnerUnavailableError();
  }

  public async controlLocalRun(
    request: Extract<
      PipelineControlRequest,
      {
        operation:
          | 'worker.pipeline.execution.resume'
          | 'worker.pipeline.execution.retry';
      }
    >,
    signal: AbortSignal,
    secretEnv?: ControlSecretEnv,
    relaunch?: PipelineRelaunch,
  ): Promise<WorkerPipelineControlResult> {
    const { executionId } = request.params;
    assertControlMembers(request, secretEnv);
    const held = relaunch
      ? undefined
      : (this.localLaunches.get(executionId) ??
        (await this.recordedRun(executionId, secretEnv)));
    if (!held && !relaunch) throw pipelineExecutionNotFoundError();
    if (this.host?.drainFailure) throw this.host.drainFailure;
    const control = hostControlOf(request);
    if (!control)
      throw pipelineControlFailedError(new Error('Not a host control.'));
    const target = controlTargetOf(control);
    const claimed = [executionId, target];
    if (claimed.some((id) => this.controlling.has(id) || this.starts.has(id)))
      throw pipelineControlFailedError(
        new Error('Another control or start of this run is under way.'),
      );
    let acquired: LiveHost | undefined;
    let unusedRecord = false;
    const release = this.beginOwnerAdmission(
      this.needsApp(executionId, held, relaunch),
    );
    for (const id of claimed) this.controlling.add(id);
    try {
      const made = target !== executionId && (await this.isStored(target));
      if (
        target !== executionId &&
        !made &&
        (this.host?.executions.has(target) ||
          this.host?.pendingStarts.has(target) ||
          this.host?.provisional.has(target) ||
          this.localLaunches.has(target) ||
          this.recoverable.has(target) ||
          this.noAppRuns.has(target))
      )
        throw pipelineControlFailedError(
          new Error('The retry target is already in use.'),
        );
      const stored = await this.launchToControl(executionId, held, relaunch);
      const source = this.noAppRuns.get(executionId);
      if (source)
        await this.recheckNoAppLaunch(
          source,
          stored,
          hasSecretBindings(request),
        );
      const brought = await this.admitControlPaths(stored, secretEnv);
      const controlled: PipelineHostLaunch = {
        ...stored,
        params: { ...stored.params, executionId: target },
        launch: controlledLaunch(stored, brought),
      };
      const start = source
        ? await this.admitWithoutApp(controlled, 'retained', signal)
        : controlled;
      const host = await this.acquireLaunchHost();
      acquired = host;
      const startsOver = target !== executionId && !made;
      if (source && startsOver) {
        unusedRecord = true;
        await this.saveNoAppRun(
          start,
          source.outsideApp === true,
          pipelineControlFailedError,
        );
      }
      if (source) {
        const spent = hasSecretBindings(request);
        for (let retry = false; ; retry = true) {
          const confirm = await this.guardLaunch(
            host,
            signal,
            () => this.recheckNoAppLaunch(source, stored, spent, target),
            spent,
            retry,
            'control',
          );
          if (confirm()) break;
        }
      }
      if (signal.aborted)
        throw pipelineControlFailedError(
          new Error('The workflow control was cancelled.'),
        );
      this.revokeSurvivalAcrossCatalog(start.launch, target);
      host.pendingStarts.add(target);
      const provisional =
        source && startsOver
          ? noAppRunOf(start, target, true, source.outsideApp)
          : undefined;
      if (provisional) host.provisional.set(target, provisional);
      const restore = (): void => {
        if (provisional && host.provisional.get(target) === provisional)
          host.provisional.delete(target);
      };
      let answer: ControlAnswer;
      const recorded = unusedRecord;
      unusedRecord = false;
      try {
        answer = await this.sendControl(
          host,
          broughtControl(control, brought),
          start,
          {
            rejected: (): void => {
              restore();
              unusedRecord = recorded;
            },
            ...(startsOver && {
              invalid: (): Promise<void> =>
                this.reconcileRetry(host, start, provisional),
            }),
            ...(relaunch && { relaunch }),
          },
        );
        if (answer.result.outcome !== 'started') {
          restore();
          unusedRecord = recorded;
        }
      } finally {
        host.pendingStarts.delete(target);
        host.settledEarly.delete(target);
      }
      if (host.fenced) throw pipelineHostLostError();
      const { result } = answer;
      if (answer.replayed) {
        restore();
        return result;
      }
      if (relaunch) this.keepLocalLaunch(executionId, stored);
      if (target !== executionId) {
        if (result.outcome === 'started') {
          this.keepLocalLaunch(target, start, provisional);
          restore();
        }
      } else if (
        result.outcome === 'started' &&
        (brought?.repoPath !== undefined || brought?.inputs)
      )
        this.keepLocalLaunch(executionId, {
          ...stored,
          launch: controlledRun(stored.launch, brought),
        });
      if (
        result.outcome === 'started' &&
        !host.exited &&
        !isSettled(result.execution)
      ) {
        this.admitRunning(host, target, this.needsApp(target, start));
        await this.releaseIfSettled(host, target);
      }
      return result;
    } finally {
      if (unusedRecord) await this.forgetNoAppRun(target);
      this.endUnstartedRun(target);
      for (const id of claimed) this.controlling.delete(id);
      if (acquired) this.releaseLaunchHost(acquired);
      release?.();
    }
  }

  public async cancelVariantLocal(
    params: WorkerPipelineMatrixVariantCancelParams,
    signal?: AbortSignal,
    secretEnv?: ControlSecretEnv,
    relaunch?: PipelineRelaunch,
  ): Promise<WorkerPipelineControlResult> {
    const { executionId, jobId, variantJobId } = params;
    assertControlMembers(
      { operation: 'worker.pipeline.matrixVariant.cancel', params },
      secretEnv,
    );
    const held = relaunch
      ? undefined
      : (this.localLaunches.get(executionId) ??
        (await this.recordedRun(executionId, secretEnv)));
    const startsNothing = !held && !relaunch && secretEnv?.holdPaused === true;
    if (!held && !relaunch && !startsNothing)
      throw pipelineExecutionNotFoundError();
    if (this.controlling.has(executionId) || this.starts.has(executionId))
      throw pipelineControlFailedError(
        new Error('Another control or start of this run is under way.'),
      );
    let acquired: LiveHost | undefined;
    const release = this.beginOwnerAdmission(
      this.needsApp(executionId, held, relaunch),
    );
    this.controlling.add(executionId);
    try {
      const source = this.noAppRuns.get(executionId);
      const stored = startsNothing
        ? undefined
        : await this.launchToControl(executionId, held, relaunch);
      let holdPaused =
        stored === undefined ||
        secretEnv?.holdPaused === true ||
        (await this.admitControlPaths(stored, secretEnv).then(
          () => false,
          () => true,
        ));
      const checkContinuation = async (): Promise<void> => {
        if (source && stored && !holdPaused) {
          try {
            await this.recheckNoAppLaunch(source, stored);
          } catch {
            holdPaused = true;
          }
        }
      };
      if (source) await checkContinuation();
      let admitted = stored;
      if (source && stored && !holdPaused) {
        try {
          admitted = await this.admitWithoutApp(
            stored,
            'retained',
            signal ?? new AbortController().signal,
          );
        } catch {
          holdPaused = true;
        }
      }
      if (signal?.aborted)
        throw pipelineControlFailedError(
          new Error('The workflow control was cancelled.'),
        );
      const host = await this.acquireLaunchHost();
      acquired = host;
      if (source && !holdPaused) {
        try {
          for (let retry = false; ; retry = true) {
            const confirm = await this.guardLaunch(
              host,
              signal,
              checkContinuation,
              false,
              retry,
              'control',
            );
            if (confirm()) break;
          }
        } catch {
          holdPaused = true;
        }
      }
      const continued = holdPaused ? stored : admitted;
      const start: PipelineHostLaunch | undefined = continued && {
        ...continued,
        launch: controlledLaunch(continued, holdPaused ? undefined : secretEnv),
      };
      if (signal?.aborted)
        throw pipelineControlFailedError(
          new Error('The workflow control was cancelled.'),
        );
      if (start && !host.executions.has(executionId))
        this.revokeSurvivalAcrossCatalog(start.launch, executionId);
      host.pendingStarts.add(executionId);
      let value: unknown;
      try {
        value = await this.send(
          host,
          {
            op: 'cancelVariant',
            executionId,
            jobId,
            variantJobId,
            ...(start && { start }),
            ...(holdPaused && { holdPaused: true }),
          },
          this.requestTimeoutMs,
        );
      } catch (error) {
        if (error instanceof HostRequestFailure) {
          if (error.code === 'not_found')
            throw pipelineExecutionNotFoundError();
          if (
            start?.claimRevision !== undefined &&
            refusesRestoredLaunch(start, error)
          )
            throw this.refusedLaunch(executionId, relaunch);
          if (error.code === 'paired_device' && error.answer)
            throw pipelinePairedDeviceRefusedError(error.answer);
          if (error.code === 'run_changed') throw pipelineRunChangedError();
          if (error.code === 'package')
            throw pipelinePackageRefusedError('changed');
          if (isPipelineSandboxErrorCode(error.code))
            throw pipelineSandboxAdmissionError(error.code);
          if (error.reason === 'exited') throw pipelineHostLostError();
          if (error.reason === 'timeout') await this.drainAfterPost(host);
        }
        throw pipelineControlFailedError(
          new Error('The pipeline host refused the control.'),
          factsOf(error),
        );
      } finally {
        host.pendingStarts.delete(executionId);
        host.settledEarly.delete(executionId);
      }
      if (host.fenced) throw pipelineHostLostError();
      const parsed = WorkerPipelineControlResultSchema.safeParse(value);
      if (!parsed.success)
        throw pipelineControlFailedError(
          new Error('The pipeline host refused the control.'),
        );
      const result = parsed.data;
      if (relaunch && stored && result.outcome === 'started')
        this.keepLocalLaunch(executionId, stored);
      if (
        result.outcome === 'started' &&
        !host.exited &&
        !isSettled(result.execution)
      ) {
        this.admitRunning(host, executionId, this.needsApp(executionId, start));
        await this.releaseIfSettled(host, executionId);
      }
      return result;
    } finally {
      this.endUnstartedRun(executionId);
      this.controlling.delete(executionId);
      if (acquired) this.releaseLaunchHost(acquired);
      release?.();
    }
  }

  public async retryJobLocal(
    params: WorkerPipelineMatrixJobRetryParams,
    signal: AbortSignal,
    secretEnv?: ControlSecretEnv,
    relaunch?: PipelineRelaunch,
  ): Promise<WorkerPipelineControlResult> {
    const { executionId } = params;
    assertControlMembers(
      { operation: 'worker.pipeline.matrixJob.retry', params },
      secretEnv,
    );
    const held = relaunch
      ? undefined
      : (this.localLaunches.get(executionId) ??
        (await this.recordedRun(executionId, secretEnv)));
    if (!held && !relaunch) throw pipelineExecutionNotFoundError();
    if (this.controlling.has(executionId) || this.starts.has(executionId))
      throw pipelineControlFailedError(
        new Error('Another control or start of this run is under way.'),
      );
    let acquired: LiveHost | undefined;
    const release = this.beginOwnerAdmission(
      this.needsApp(executionId, held, relaunch),
    );
    this.controlling.add(executionId);
    try {
      const stored = await this.launchToControl(executionId, held, relaunch);
      const matrixRun = this.noAppRuns.get(executionId);
      if (matrixRun)
        await this.recheckNoAppLaunch(
          matrixRun,
          stored,
          params.secrets !== undefined,
        );
      await this.admitControlPaths(stored, secretEnv);
      const controlled: PipelineHostLaunch = {
        ...stored,
        launch: controlledLaunch(stored, secretEnv),
      };
      const start = matrixRun
        ? await this.admitWithoutApp(controlled, 'retained', signal)
        : controlled;
      if (signal.aborted)
        throw pipelineControlFailedError(
          new Error('The workflow control was cancelled.'),
        );
      const host = await this.acquireLaunchHost();
      acquired = host;
      if (matrixRun) {
        const spent = params.secrets !== undefined;
        for (let retry = false; ; retry = true) {
          const confirm = await this.guardLaunch(
            host,
            signal,
            () => this.recheckNoAppLaunch(matrixRun, stored, spent),
            spent,
            retry,
            'control',
          );
          if (confirm()) break;
        }
      }
      if (signal.aborted)
        throw pipelineControlFailedError(
          new Error('The workflow control was cancelled.'),
        );
      this.revokeSurvivalAcrossCatalog(start.launch, executionId);
      host.pendingStarts.add(executionId);
      let value: unknown;
      try {
        value = await this.send(
          host,
          {
            op: 'retryJob',
            start,
            requestId: params.requestId,
            executionId: params.executionId,
            jobId: params.jobId,
            mode: params.mode,
            ...(params.variantJobIds && {
              variantJobIds: params.variantJobIds,
            }),
            secretEnv: start.launch.secretEnv,
            ...(secretEnv?.keepsStarter && { keepsStarter: true }),
          },
          this.requestTimeoutMs,
        );
      } catch (error) {
        if (error instanceof HostRequestFailure) {
          if (error.code === 'not_found')
            throw pipelineExecutionNotFoundError();
          if (refusesRestoredLaunch(start, error))
            throw this.refusedLaunch(executionId, relaunch);
          if (error.code === 'package')
            throw pipelinePackageRefusedError('changed');
          if (isPipelineSandboxErrorCode(error.code))
            throw pipelineSandboxAdmissionError(error.code);
          if (error.code === 'paired_device' && error.answer)
            throw pipelinePairedDeviceRefusedError(error.answer);
          if (error.code === 'run_changed') throw pipelineRunChangedError();
          if (error.reason === 'exited') throw pipelineHostLostError();
          if (error.reason === 'timeout') await this.drainAfterPost(host);
        }
        throw pipelineControlFailedError(
          new Error('The pipeline host refused the control.'),
          factsOf(error),
        );
      } finally {
        host.pendingStarts.delete(executionId);
        host.settledEarly.delete(executionId);
      }
      if (host.fenced) throw pipelineHostLostError();
      const replayed = isPipelineHostControlReceipt(value);
      const parsed = WorkerPipelineControlResultSchema.safeParse(
        isPipelineHostControlReceipt(value) ? value.result : value,
      );
      if (!parsed.success)
        throw pipelineControlFailedError(
          new Error('The pipeline host refused the control.'),
        );
      const result = parsed.data;
      if (replayed) return result;
      if (relaunch) this.keepLocalLaunch(executionId, stored);
      const target = result.execution.executionId;
      if (target !== executionId)
        this.keepLocalLaunch(target, {
          ...start,
          params: { ...start.params, executionId: target },
        });
      if (
        result.outcome === 'started' &&
        !host.exited &&
        !isSettled(result.execution)
      ) {
        this.admitRunning(host, target, this.needsApp(target, start));
        await this.releaseIfSettled(host, target);
      }
      return result;
    } finally {
      this.endUnstartedRun(executionId);
      this.controlling.delete(executionId);
      if (acquired) this.releaseLaunchHost(acquired);
      release?.();
    }
  }

  private async read(request: PipelineHostRequest): Promise<unknown> {
    const host = await this.liveHost();
    try {
      return await this.send(host, request, this.requestTimeoutMs);
    } catch (error) {
      if (error instanceof HostRequestFailure && error.reason === 'exited')
        throw pipelineHostLostError();
      throw pipelineHostUnavailableError();
    }
  }

  public async get(
    executionId: string,
  ): Promise<WorkerPipelineExecution | null> {
    const value = await this.read({ op: 'get', executionId });
    if (value === null) return null;
    const parsed = WorkerPipelineExecutionSchema.safeParse(value);
    if (!parsed.success) throw pipelineHostUnavailableError();
    return parsed.data;
  }

  public async inspect(
    executionId: string,
  ): Promise<WorkerPipelineExecutionView | null> {
    const value = await this.read({ op: 'get', executionId, detail: true });
    if (value === null) return null;
    const parsed = WorkerPipelineExecutionViewSchema.safeParse(value);
    if (!parsed.success || parsed.data.detail === undefined)
      throw pipelineHostUnavailableError();
    return parsed.data;
  }

  public async list(
    query: PipelineExecutionListQuery,
  ): Promise<PipelineExecutionListPage> {
    const stored = await this.listWithoutHost(query);
    const page = parseHostListPage(
      stored ?? (await this.read({ op: 'list', query })),
    );
    if (page === null) throw pipelineHostUnavailableError();
    return page;
  }

  private async listWithoutHost(
    query: PipelineExecutionListQuery,
  ): Promise<PipelineExecutionListPage | null> {
    const { listStoredExecutions } = this.options;
    if (
      !listStoredExecutions ||
      this.host !== null ||
      this.stopped ||
      this.leaseEnded()
    )
      return null;
    try {
      return await listStoredExecutions(query);
    } catch (error) {
      throw new CanopyOperationError(
        pipelineHostUnavailableError().payload,
        error,
      );
    }
  }

  public async cancel(
    executionId: string,
    mode: WorkerPipelineCancelMode,
  ): Promise<WorkerPipelineExecution> {
    this.ownerRuns.get(executionId)?.ledger?.dispose();
    const host = await this.liveHost();
    let value: unknown;
    try {
      value = await this.send(
        host,
        { op: 'cancel', executionId, mode },
        this.requestTimeoutMs + CANCEL_EXTRA_MS,
      );
    } catch (error) {
      if (error instanceof HostRequestFailure) {
        if (error.code === 'not_found') throw pipelineExecutionNotFoundError();
        if (error.code === 'drain_timed_out')
          throw new PipelineDrainTimeoutError();
        if (error.reason === 'exited') throw pipelineHostUnavailableError();
      }
      throw pipelineCancelFailedError(
        new Error('The workflow run could not be cancelled.'),
        factsOf(error),
      );
    }
    const parsed = WorkerPipelineExecutionSchema.safeParse(value);
    if (!parsed.success)
      throw pipelineCancelFailedError(
        new Error('The workflow run could not be cancelled.'),
      );
    return parsed.data;
  }

  public async sweep(
    params: WorkerPipelineRecoverySweepParams,
    abandoned?: () => boolean,
  ): Promise<WorkerPipelineRecoverySweepResult> {
    let host: LiveHost;
    try {
      host = await this.liveHost();
    } catch {
      throw canopyUnavailableError('Workflow recovery is unavailable.', {
        kind: 'same_idempotency_key',
      });
    }
    if (abandoned?.()) throw canopyCancelledError();
    try {
      const value = await this.send(
        host,
        { op: 'sweep', executionIds: [...params.executionIds] },
        this.requestTimeoutMs,
      );
      return WorkerPipelineRecoverySweepResultSchema.parse(value);
    } catch {
      throw canopyUnavailableError('Workflow recovery is unavailable.', {
        kind: 'same_idempotency_key',
      });
    }
  }

  public async checkpointOwner(
    signal?: AbortSignal,
  ): Promise<WorkerPipelineRecoveryCheckpointResult> {
    this.ownerQuitting = true;
    const generation = this.ownerGeneration;
    try {
      signal?.throwIfAborted();
      const running = new Set(
        [...this.ownerBound].filter(
          (id) =>
            !this.controlling.has(id) &&
            !this.starts.has(id) &&
            !this.survivesOwnerLoss.has(id),
        ),
      );
      const [active, admitted] = await Promise.allSettled([
        this.pauseDependentRuns([...running]),
        settledUnlessAborted(Promise.all(this.ownerAdmissions), signal).then(
          () => {
            signal?.throwIfAborted();
            return this.pauseDependentRuns(
              [...this.ownerBound].filter((id) => {
                const admittedUnder = this.ownerBoundGeneration.get(id);
                return (
                  !running.has(id) &&
                  admittedUnder !== undefined &&
                  admittedUnder <= generation
                );
              }),
            );
          },
        ),
      ]);
      if (active.status === 'rejected') throw active.reason;
      if (admitted.status === 'rejected') throw admitted.reason;
      return { checkpointedCount: active.value + admitted.value };
    } catch (error) {
      throw pipelineCheckpointFailedError(error, factsOf(error));
    }
  }

  public async checkpoint(_params?: {
    requestId: string;
  }): Promise<WorkerPipelineRecoveryCheckpointResult> {
    void _params;
    const host = this.host;
    if (!host || host.exited) return { checkpointedCount: 0 };
    let value: unknown;
    try {
      value = await this.send(
        host,
        { op: 'checkpoint' },
        this.options.checkpointTimeoutMs ?? CHECKPOINT_TIMEOUT_MS,
      );
    } catch (error) {
      throw pipelineCheckpointFailedError(
        new Error('The pipeline host could not checkpoint.'),
        factsOf(error),
      );
    }
    const parsed =
      WorkerPipelineRecoveryCheckpointResultSchema.safeParse(value);
    if (!parsed.success)
      throw pipelineCheckpointFailedError(
        new Error('The pipeline host could not checkpoint.'),
      );
    return parsed.data;
  }

  public async checkpointExecution(params: {
    readonly executionId: string;
    readonly drainMs: number;
  }): Promise<WorkerPipelineExecution> {
    const { executionId, drainMs } = params;
    const host = this.host;
    if (
      !host ||
      host.exited ||
      !(host.executions.has(executionId) || host.pendingStarts.has(executionId))
    ) {
      const stored = await this.get(executionId);
      if (!stored) throw pipelineExecutionNotFoundError();
      return stored;
    }
    let value: unknown;
    try {
      value = await this.send(
        host,
        { op: 'checkpointRun', executionId, drainMs },
        drainMs + (this.options.checkpointTimeoutMs ?? CHECKPOINT_TIMEOUT_MS),
      );
    } catch (error) {
      if (error instanceof HostRequestFailure) {
        if (error.code === 'not_found') throw pipelineExecutionNotFoundError();
        if (error.reason === 'exited') throw pipelineHostUnavailableError();
      }
      throw pipelineCheckpointFailedError(
        new Error('The pipeline host could not checkpoint the run.'),
        factsOf(error),
      );
    }
    const parsed = WorkerPipelineExecutionSchema.safeParse(value);
    if (!parsed.success)
      throw pipelineCheckpointFailedError(
        new Error('The pipeline host could not checkpoint the run.'),
      );
    return parsed.data;
  }

  public observe(
    executionId: string,
    observer: PipelineExecutionObserver,
  ): (() => void) | null {
    const host = this.host;
    if (
      !host ||
      host.exited ||
      host.fenced === true ||
      host.draining ||
      !(host.executions.has(executionId) || host.pendingStarts.has(executionId))
    )
      return null;
    let set = host.observers.get(executionId);
    if (!set) {
      set = new Set();
      host.observers.set(executionId, set);
    }
    set.add(observer);
    this.clearIdle(host);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const current = host.observers.get(executionId);
      current?.delete(observer);
      if (current?.size === 0) host.observers.delete(executionId);
      this.scheduleIdleStop(host);
    };
  }

  public async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.offOwnerChange?.();
    this.offOwnerEpochEnd?.();
    if (this.ownerAbsentTimer !== undefined)
      clearTimeout(this.ownerAbsentTimer);
    this.ownerAbsentTimer = undefined;
    const host = this.host;
    if (host) this.abortHostCalls(host);
    if (host && !host.exited) {
      this.clearIdle(host);
      try {
        await this.checkpoint();
      } catch {}
      host.expectedExit = true;
      this.send(host, { op: 'exit' }, this.requestTimeoutMs).catch(
        () => undefined,
      );
      await Promise.race([this.waitForExit(host), delay(EXIT_GRACE_MS)]);
      if (!host.exited) host.process.kill();
    }
    this.host = null;
    for (const executionId of new Set([
      ...this.ownerRuns.keys(),
      ...this.retiredOwnerRuns.keys(),
    ]))
      this.releaseOwnerAuthority(executionId);
    this.recoverable.clear();
    for (const release of this.releases.values()) release();
    this.releases.clear();
    for (const kept of this.undelivered.values())
      if (kept.expiry !== undefined) clearTimeout(kept.expiry);
    this.undelivered.clear();
  }

  private get requestTimeoutMs(): number {
    return this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  private get ownerWaitMs(): number {
    const untilExpiry = this.untilRenewedExpiry();
    if (untilExpiry !== null)
      return Math.min(
        TIMER_MAX_MS,
        untilExpiry +
          (this.options.checkpointTimeoutMs ?? CHECKPOINT_TIMEOUT_MS),
      );
    return this.leaseTtlMs ?? this.options.ownerWaitMs ?? OWNER_WAIT_MS;
  }

  private ownerRequestFloor(): number | undefined {
    return this.options.remoteOwner ? this.leaseTtlMs : undefined;
  }

  private async sendOwnerRequestFloor(host: LiveHost): Promise<void> {
    const floor = this.ownerRequestFloor();
    if (floor === undefined || host.ownerRequestDeadlineMs === floor) return;
    host.ownerRequestDeadlineMs = floor;
    await this.send(
      host,
      { op: 'ownerDeadline', ownerRequestDeadlineMs: floor },
      this.requestTimeoutMs,
    ).catch(() => undefined);
  }

  private untilRenewedExpiry(): number | null {
    if (this.renewedLeaseExpiresAt === undefined) return null;
    return Math.min(
      TIMER_MAX_MS,
      Math.max(0, this.renewedLeaseExpiresAt - Date.now()),
    );
  }

  private get ownerAbsentPauseMs(): number {
    return (
      this.untilRenewedExpiry() ??
      this.leaseTtlMs ??
      this.options.ownerAbsentPauseMs ??
      OWNER_ABSENT_PAUSE_MS
    );
  }

  private async acquireLaunchHost(): Promise<LiveHost> {
    const host = await this.liveHost();
    host.preparing++;
    this.clearIdle(host);
    return host;
  }

  private releaseLaunchHost(host: LiveHost): void {
    host.preparing--;
    this.scheduleIdleStop(host);
  }

  private liveHost(): Promise<LiveHost> {
    if (this.stopped) return Promise.reject(pipelineHostUnavailableError());
    if (this.host?.draining)
      return Promise.reject(
        this.host.drainFailure ?? pipelineHostUnavailableError(),
      );
    if (this.host && !this.host.exited) return Promise.resolve(this.host);
    if (this.leaseEnded())
      return Promise.reject(pipelineHostUnavailableError());
    this.starting ??= this.launchHost().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async launchHost(attempt = 0): Promise<LiveHost> {
    let process: PipelineHostProcess;
    try {
      process = this.options.launch();
    } catch {
      throw pipelineHostUnavailableError();
    }
    const host: LiveHost = {
      process,
      pending: new Map(),
      executions: new Set(),
      children: new Map(),
      processGroups: new Map(),
      ownerRequestDeadlineMs: undefined,
      observers: new Map(),
      pendingStarts: new Set(),
      preparing: 0,
      uncertainStarts: new Set(),
      provisional: new Map(),
      settledEarly: new Set(),
      lifetime: new AbortController(),
      exitWaiters: [],
      hostCalls: new Map(),
      expectedExit: false,
      exited: false,
    };
    process.on('message', (message) => this.receive(host, message));
    process.on('exit', (code) => this.ended(host, code));
    const configuredLease = this.ownerLease;
    let ledgerOwnerAvailable = this.options.owner?.ownerSubscribed() === true;
    host.ownerRequestDeadlineMs = this.ownerRequestFloor();
    try {
      await this.send(
        host,
        {
          op: 'configure',
          dataRoot: this.options.configure.dataRoot,
          ...(this.options.configure.secureDataRoot !== undefined && {
            secureDataRoot: this.options.configure.secureDataRoot,
          }),
          ...(this.options.remoteOwner
            ? { remoteOwner: true }
            : { ledgerOwnerAvailable }),
          ...(this.options.configure.codexMcpLauncher && {
            codexMcpLauncher: this.options.configure.codexMcpLauncher,
          }),
          ...(configuredLease && { ownerLease: configuredLease }),
          ...(this.options.configure.memory && {
            memory: this.options.configure.memory,
          }),
          localSandboxWrites: evaluateDaemonStorageWrite(
            'local_sandbox_state',
            STORAGE_OWNERSHIP,
            this.options.configure.platform,
          ),
          ...(this.ownerRequestFloor() !== undefined && {
            ownerRequestDeadlineMs: this.ownerRequestFloor(),
          }),
        },
        this.requestTimeoutMs,
      );
    } catch {
      host.expectedExit = true;
      process.kill();
      throw pipelineHostUnavailableError(process.startFailure);
    }
    let sentLease = configuredLease;
    for (;;) {
      if (this.stopped || host.exited || this.leaseEnded()) {
        host.expectedExit = true;
        process.kill();
        throw pipelineHostUnavailableError();
      }
      const lease = this.ownerLease;
      if (!lease || lease === sentLease) break;
      const state = await this.forwardLease(host, {
        kind: 'renewed',
        lease,
      });
      if (state !== 'held') {
        host.expectedExit = true;
        process.kill();
        if (attempt < LEASE_RECONFIGURE_ATTEMPTS && !this.leaseEnded())
          return this.launchHost(attempt + 1);
        throw pipelineHostUnavailableError();
      }
      sentLease = lease;
    }
    if (!this.options.remoteOwner) {
      for (;;) {
        const available = this.options.owner?.ownerSubscribed() === true;
        if (available === ledgerOwnerAvailable) break;
        try {
          await this.send(
            host,
            { op: 'ledgerOwnerAvailability', available },
            this.requestTimeoutMs,
          );
        } catch {
          host.expectedExit = true;
          process.kill();
          throw pipelineHostUnavailableError();
        }
        ledgerOwnerAvailable = available;
      }
    }
    if (this.stopped || host.exited || this.leaseEnded()) {
      host.expectedExit = true;
      process.kill();
      throw pipelineHostUnavailableError();
    }
    this.host = host;
    this.scheduleIdleStop(host);
    return host;
  }

  private send(
    host: LiveHost,
    request: PipelineHostRequest,
    timeoutMs: number,
  ): Promise<unknown> {
    if (host.exited || host.draining)
      return Promise.reject(new HostRequestFailure('exited'));
    this.clearIdle(host);
    const id = this.nextId++;
    const start = 'start' in request ? request.start : undefined;
    const executionId = start?.params.executionId;
    if (start && executionId !== undefined)
      this.sentLaunches.set(executionId, start);
    const answered = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        host.pending.delete(id);
        reject(new HostRequestFailure('timeout'));
        this.scheduleIdleStop(host);
      }, timeoutMs);
      host.pending.set(id, { resolve, reject, timer });
      try {
        host.process.postMessage({ id, request });
      } catch {
        clearTimeout(timer);
        host.pending.delete(id);
        reject(new HostRequestFailure('unavailable'));
      }
    });
    if (executionId === undefined) return answered;
    return answered.finally(() => {
      if (this.sentLaunches.get(executionId) === start)
        this.sentLaunches.delete(executionId);
    });
  }

  private receive(host: LiveHost, message: unknown): void {
    if (host.exited || !isPipelineHostMessage(message)) return;
    this.handle(host, message);
    this.scheduleIdleStop(host);
  }

  private handle(host: LiveHost, message: PipelineHostMessage): void {
    switch (message.kind) {
      case 'response': {
        const pending = host.pending.get(message.id);
        if (!pending) return;
        host.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) pending.resolve(message.value);
        else
          pending.reject(
            new HostRequestFailure(
              'refused',
              message.error.code,
              pipelineHostErrorFacts(message.error),
              message.error.message,
            ),
          );
        return;
      }
      case 'execution': {
        const { executionId, event, execution } = message;
        for (const observer of [...(host.observers.get(executionId) ?? [])])
          observer.onExecution(event, execution);
        if (!isSettled(execution)) return;
        this.expireUndelivered(executionId);
        if (host.executions.delete(executionId))
          this.releaseExecution(executionId);
        else if (host.pendingStarts.has(executionId))
          host.settledEarly.add(executionId);
        return;
      }
      case 'child': {
        const { executionId, event, execution } = message;
        host.children.set(execution.executionId, executionId);
        for (const observer of [...(host.observers.get(executionId) ?? [])])
          observer.onChild?.(event, execution);
        return;
      }
      case 'output': {
        const { executionId, ...output } = message;
        for (const observer of [...(host.observers.get(executionId) ?? [])])
          observer.onOutput(output);
        return;
      }
      case 'notification': {
        const { executionId, stepId, title, body } = message;
        let delivered = false;
        for (const observer of [...(host.observers.get(executionId) ?? [])])
          if (observer.onNotification?.({ stepId, title, body }) === true)
            delivered = true;
        if (!delivered)
          this.keepUndelivered(executionId, { stepId, title, body });
        return;
      }
      case 'process':
        if (message.state === 'started')
          host.processGroups.set(message.id, message.processGroupId);
        else host.processGroups.delete(message.id);
        return;
      case 'hostRequest':
        void this.relayHostRequest(host, message.request);
        return;
      case 'hostRequestWithdrawn': {
        const call = host.hostCalls.get(message.requestId);
        if (call?.executionId === message.executionId) call.abort.abort();
        return;
      }
      case 'fenced':
        if (this.host === host) this.closeLease();
        return;
    }
  }

  private async relayHostRequest(
    host: LiveHost,
    request: WorkerPipelineHostRequest,
  ): Promise<void> {
    const { requestId, executionId } = request;
    const runId = host.children.get(executionId) ?? executionId;
    if (host.draining || host.hostCalls.has(requestId)) return;
    const active = host.executions.has(runId) || host.pendingStarts.has(runId);
    const fallback: PipelineHostSettlement | null =
      !this.options.remoteOwner &&
      request.request?.action === 'create-worktree' &&
      request.request.setup === 'run_and_wait'
        ? { kind: 'unavailable' }
        : null;
    if (!active && !fallback) return;
    const abort = new AbortController();
    host.hostCalls.set(requestId, { executionId, abort });
    const hung = this.armHungOwnerPause(request);
    try {
      const settlement = active
        ? await this.settleHostRequest(host, request, runId, abort.signal)
        : null;
      if (hung !== undefined) clearTimeout(hung);
      const reply = abort.signal.aborted ? fallback : (settlement ?? fallback);
      if (reply && !host.draining)
        await this.send(
          host,
          { op: 'hostSettled', requestId, settlement: reply },
          this.requestTimeoutMs,
        ).catch(() => undefined);
    } finally {
      if (hung !== undefined) clearTimeout(hung);
      if (host.hostCalls.get(requestId)?.abort === abort)
        host.hostCalls.delete(requestId);
    }
  }

  private checkChildSource(
    request: WorkerPipelineHostRequest,
    runId: string,
  ): Promise<PipelineHostSettlement | undefined> | undefined {
    const action = request.request;
    if (
      action.action !== 'owner.pipeline.childWorkflow' ||
      action.question.ask !== 'start'
    )
      return undefined;
    const { locator } = action.question;
    const run = this.sentLaunches.get(runId) ?? this.localLaunches.get(runId);
    if (run?.launch.pipelineSource === undefined || locator?.type !== 'file')
      return undefined;
    const admitted: Promise<void> =
      this.options.admitChildDefinition?.(run, locator.value) ??
      Promise.reject(pipelineLaunchRefusedError());
    return admitted.then(
      () => undefined,
      () => childRefused(CHILD_SOURCE_REFUSED),
    );
  }

  private checkChildPlace(
    request: WorkerPipelineHostRequest,
    runId: string,
  ): Promise<PipelineHostSettlement | undefined> | undefined {
    const action = request.request;
    if (
      action.action !== 'owner.pipeline.childWorkflow' ||
      action.question.ask !== 'start'
    )
      return undefined;
    const { place, childExecutionId } = action.question;
    const run = this.sentLaunches.get(runId) ?? this.localLaunches.get(runId);
    return place === undefined && run?.launch.childFolders === undefined
      ? undefined
      : this.refuseChildPlace(request, { runId, run, childExecutionId, place });
  }

  private async refuseChildPlace(
    request: WorkerPipelineHostRequest,
    child: {
      readonly runId: string;
      readonly run: PipelineHostLaunch | undefined;
      readonly childExecutionId: string;
      readonly place: WorkerPipelineChildWorkflowPlace | undefined;
    },
  ): Promise<PipelineHostSettlement | undefined> {
    const { runId, run, childExecutionId, place } = child;
    const admitted = this.childWorktrees.get(runId);
    const parent =
      request.childExecutionId === null
        ? null
        : admitted?.get(request.childExecutionId);
    const admit = this.options.admitChildPlace;
    try {
      if (
        !admit ||
        place === undefined ||
        parent === undefined ||
        run?.launch.childFolders === undefined ||
        request.executionId !== runId ||
        request.owner !== run.params.owner
      )
        throw pipelineLaunchRefusedError();
      const worktree = await admit(run, parent, place);
      const children =
        this.childWorktrees.get(runId) ??
        new Map<string, PipelineChildWorktree | null>();
      children.set(childExecutionId, worktree);
      this.childWorktrees.set(runId, children);
      return undefined;
    } catch {
      return childRefused(CHILD_PLACE_REFUSED);
    }
  }

  private async settleHostRequest(
    host: LiveHost,
    request: WorkerPipelineHostRequest,
    runId: string,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement | null> {
    const action = request.request?.action;
    if (typeof action !== 'string') return { kind: 'unavailable' };
    if (isAgentSettingsRequest(request.request)) {
      const answer = this.options.agentSettings ?? keepsNoAgentSettings;
      const value = await answer(request.request).catch(() => undefined);
      return value === undefined
        ? { kind: 'unavailable' }
        : { kind: 'owner', settlement: { result: { status: 'owner', value } } };
    }
    if (
      action.startsWith('owner.ledger.') &&
      action !== 'owner.ledger.open' &&
      action !== 'owner.ledger.operation' &&
      action !== 'owner.ledger.close'
    )
      return { kind: 'unavailable' };
    const remote = this.options.remoteOwner;
    const noAppRun = host.provisional.get(runId) ?? this.noAppRuns.get(runId);
    if (noAppRun)
      return this.answerWithoutApp(noAppRun, request, signal).then((answered) =>
        signal.aborted ? null : (answered ?? { kind: 'unavailable' }),
      );
    if (this.revokingRuns.has(runId)) return this.answerPaused(runId, signal);
    const sourcing = this.checkChildSource(request, runId);
    if (sourcing) {
      const refused = await sourcing;
      if (signal.aborted) return null;
      if (refused) return refused;
      if (this.revokingRuns.has(runId)) return this.answerPaused(runId, signal);
    }
    const placing = this.checkChildPlace(request, runId);
    if (placing) {
      const refused = await placing;
      if (signal.aborted) return null;
      if (refused) return refused;
      if (this.revokingRuns.has(runId)) return this.answerPaused(runId, signal);
    }
    const hostSteps = this.runHostStepsFor(request, runId);
    if (hostSteps)
      return this.settleRunHostStep(request, runId, hostSteps, signal);
    const daemonAuthority = this.daemonAuthorityFor(request, runId);
    if (daemonAuthority !== undefined)
      return this.answerAsDaemon(
        request,
        runId,
        daemonAuthority,
        signal,
        DEPENDENCY_UNVERIFIED,
      );
    const appLeft =
      this.survivesOrMay(runId) &&
      isWorkerPipelineOwnerAction(request.request.action)
        ? this.appLeavesFrom(runId)
        : undefined;
    const first = await this.answerFirst(request, runId, signal);
    if (first !== undefined) return first;
    const answerer = this.daemonAuthorityFor(request, runId);
    if (answerer !== undefined)
      return this.answerAsDaemon(
        request,
        runId,
        answerer,
        signal,
        DEPENDENCY_UNVERIFIED,
      );
    const departed = this.pauseIfAppLeft(request, runId, appLeft, signal);
    if (departed) return departed;
    if (remote && isWorkerPipelineLocalOwnerAction(request.request.action))
      return {
        kind: 'owner',
        settlement: await this.answerLocally(remote, request),
      };
    const owner = this.options.owner;
    if (!owner) return { kind: 'unavailable' };
    const left = this.localLaunches.get(runId);
    if (!remote && left && !owner.ownerSubscribed()) {
      const answered = await this.answerWithoutApp(
        noAppRunOf(left, runId, false),
        request,
        signal,
      );
      if (signal.aborted) return null;
      if (answered) return answered;
    }
    const present = await this.waitForOwner(owner, signal);
    if (signal.aborted) return null;
    if (!present) return { kind: 'unavailable' };
    if (this.revokingRuns.has(runId)) return this.answerPaused(runId, signal);
    const detachedAuthority = this.daemonAuthorityFor(request, runId);
    if (detachedAuthority !== undefined)
      return this.answerAsDaemon(
        request,
        runId,
        detachedAuthority,
        signal,
        DEPENDENCY_UNVERIFIED,
      );
    let forwardingAppAnswer = false;
    try {
      if (isWorkerPipelineOwnerAction(request.request.action)) {
        if (!remote) {
          const replaced = this.pauseIfAppLeft(request, runId, appLeft, signal);
          if (replaced) return await replaced;
          const epoch = new AbortController();
          this.appOwnerCalls.set(epoch, {
            runId,
            ledgerEpoch: LEDGER_EPOCH_ACTIONS.has(request.request.action),
          });
          let answered: PipelineOwnerSettlement | undefined;
          try {
            if (request.request.action === 'owner.ledger.open')
              this.ownerRuns.get(runId)?.ledger?.retireStep(request);
            answered = await owner.broker.raiseOwner(
              request,
              AbortSignal.any([signal, epoch.signal]),
            );
          } catch (error) {
            if (signal.aborted || !epoch.signal.aborted) throw error;
          } finally {
            this.appOwnerCalls.delete(epoch);
          }
          if (answered !== undefined) {
            forwardingAppAnswer = true;
            return await this.forwardAppOwnerAnswer(runId, answered, signal);
          }
          return await this.answerAsDaemon(
            request,
            runId,
            this.ownerRuns.get(runId),
            signal,
            APP_CLOSED_UNCONFIRMED,
            true,
          );
        }
        const settlement = await owner.broker.raiseOwner(
          remoteOwnerRequestOf(request),
          signal,
        );
        return {
          kind: 'owner',
          settlement: await this.withRemoteValues(remote, request, settlement),
        };
      }
      const answer = await owner.broker.raiseHostStep(request, signal);
      return {
        kind: 'settled',
        result: answer.result,
        values: answer.values ?? null,
      };
    } catch (error) {
      if (forwardingAppAnswer) throw error;
      if (error instanceof PipelineHostUnavailableError) {
        if (
          !remote &&
          isWorkerPipelineOwnerAction(request.request.action) &&
          this.survivesOrMay(runId)
        )
          return this.answerAsDaemon(
            request,
            runId,
            this.ownerRuns.get(runId),
            signal,
            DEPENDENCY_UNVERIFIED,
          );
        if (
          !remote &&
          owner.ownerSubscribed() !== true &&
          !isOptionalToolOwnerAction(request.request.action) &&
          this.survivesOwnerLoss.has(runId)
        )
          void this.revokeAndPause(runId, APP_CLOSED_UNCONFIRMED);
        if (this.revokingRuns.has(runId))
          return this.answerPaused(runId, signal);
        return { kind: 'unavailable' };
      }
      return null;
    }
  }

  private async answerWithoutApp(
    run: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement | undefined> {
    const { noAppOwner } = this.options;
    if (!noAppOwner) return undefined;
    try {
      return await noAppOwner.answer(run, request, signal);
    } catch {
      const result = {
        status: 'failure',
        failureReason: null,
        message: 'The background service could not finish this step.',
        outputs: {},
      } as const;
      return isWorkerPipelineOwnerAction(request.request.action)
        ? { kind: 'owner', settlement: { result } }
        : { kind: 'settled', result, values: null };
    }
  }

  private runHostStepsFor(
    request: WorkerPipelineHostRequest,
    runId: string,
  ): PipelineRunHostSteps | undefined {
    if (
      this.options.remoteOwner ||
      !RUN_HOST_STEP_UNCONFIRMED.has(request.request.action) ||
      !this.survivesOrMay(runId)
    )
      return undefined;
    return this.ownerRuns.get(runId)?.hostSteps;
  }

  private async settleRunHostStep(
    request: WorkerPipelineHostRequest,
    runId: string,
    hostSteps: PipelineRunHostSteps,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement | null> {
    const { owner } = this.options;
    const appTakes = (): boolean =>
      owner?.ownerSubscribed() === true && !this.detachedOwnerRuns.has(runId);
    let sentToApp = false;
    if (appTakes()) {
      await hostSteps.beforeApp?.(request, signal).catch(() => undefined);
      if (signal.aborted) return null;
    }
    if (owner && appTakes()) {
      const epoch = new AbortController();
      this.appOwnerCalls.set(epoch, { runId, ledgerEpoch: false });
      try {
        const { result, values } = await owner.broker.raiseHostStep(
          request,
          AbortSignal.any([signal, epoch.signal]),
        );
        return { kind: 'settled', result, values: values ?? null };
      } catch (error) {
        if (signal.aborted) return null;
        sentToApp = epoch.signal.aborted;
        if (!sentToApp && !(error instanceof PipelineHostUnavailableError))
          return null;
      } finally {
        this.appOwnerCalls.delete(epoch);
      }
    }
    const result = await hostSteps
      .answer(request, { sentToApp }, signal)
      .catch(() => undefined);
    if (signal.aborted) return null;
    if (result) return { kind: 'settled', result, values: null };
    void this.revokeAndPause(
      runId,
      RUN_HOST_STEP_UNCONFIRMED.get(request.request.action) ??
        DEPENDENCY_UNVERIFIED,
    );
    return this.answerPaused(runId, signal);
  }

  private daemonAuthorityFor(
    request: WorkerPipelineHostRequest,
    runId: string,
  ): PipelineOwnerRunAuthority | undefined {
    if (
      this.options.remoteOwner ||
      !isWorkerPipelineOwnerAction(request.request.action) ||
      (this.options.owner?.ownerSubscribed() === true &&
        !this.detachedOwnerRuns.has(runId))
    )
      return undefined;
    return this.ownerRuns.get(runId);
  }

  private async answerFirst(
    request: WorkerPipelineHostRequest,
    runId: string,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement | null | undefined> {
    if (this.options.remoteOwner) return undefined;
    const authority =
      this.ownerRuns.get(runId) ??
      (request.request.action === 'owner.model.release'
        ? this.retiredOwnerRuns.get(runId)
        : undefined);
    let claims = false;
    try {
      claims = authority?.answersFirst?.(request) === true;
    } catch {
      claims = false;
    }
    if (!authority || !claims) return undefined;
    let declined = BACKGROUND_ROUTE_DECLINED;
    try {
      const answer = await authority.answer(request, signal);
      declined = declinedBlocker(answer?.checkpoint, declined);
      if (signal.aborted) {
        if (answer?.values) authority.discardAnswer?.(request);
        return null;
      }
      const stillOwns =
        this.ownerRuns.get(runId) === authority ||
        (request.request.action === 'owner.model.release' &&
          this.retiredOwnerRuns.get(runId) === authority);
      if (!stillOwns) {
        if (answer?.values) authority.discardAnswer?.(request);
        return undefined;
      }
      if (
        answer?.checkpoint === 'policy' &&
        this.survivesOrMay(runId) &&
        (this.options.owner?.ownerSubscribed() !== true ||
          this.detachedOwnerRuns.has(runId))
      ) {
        void this.revokeAndPause(runId, {
          code: 'policy',
          explanation: 'The refreshed account policy blocks this model.',
        });
        return await this.answerPaused(runId, signal);
      }
      if (answer !== undefined && answer.result.status !== 'failure')
        return {
          kind: 'owner',
          settlement: ownerSettlement(request, answer.result, answer.values),
        };
    } catch {}
    if (signal.aborted) return null;
    if (
      this.survivesOrMay(runId) &&
      (this.options.owner?.ownerSubscribed() !== true ||
        this.detachedOwnerRuns.has(runId))
    )
      return this.answerAsDaemon(
        request,
        runId,
        undefined,
        signal,
        declined,
        true,
      );
    if (this.survivesOrMay(runId))
      await this.invalidateSurvival(runId, BACKGROUND_ROUTE_DECLINED);
    return undefined;
  }

  private async forwardAppOwnerAnswer(
    runId: string,
    settlement: PipelineOwnerSettlement,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement | null> {
    const blocker = this.survivesOrMay(runId)
      ? appHostedRouteBlocker(settlement)
      : undefined;
    if (blocker === undefined) return { kind: 'owner', settlement };
    const appGone = this.appLeavesFrom(runId);
    if (!appGone()) await this.invalidateSurvival(runId, blocker);
    if (appGone()) {
      void this.revokeAndPause(runId, blocker);
      return this.answerPaused(runId, signal);
    }
    return { kind: 'owner', settlement };
  }

  private appLeavesFrom(runId: string): () => boolean {
    const ownerLosses = this.ownerLosses;
    return () =>
      this.options.owner?.ownerSubscribed() !== true ||
      this.ownerLosses !== ownerLosses ||
      this.detachedOwnerRuns.has(runId);
  }

  private pauseIfAppLeft(
    request: WorkerPipelineHostRequest,
    runId: string,
    appLeft: (() => boolean) | undefined,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement | null> | undefined {
    if (appLeft?.() !== true) return undefined;
    if (isOptionalToolOwnerAction(request.request.action))
      return Promise.resolve({ kind: 'unavailable' });
    void this.revokeAndPause(runId, APP_CLOSED_UNCONFIRMED);
    return this.answerPaused(runId, signal);
  }

  private survivesOrMay(runId: string): boolean {
    return (
      this.survivesOwnerLoss.has(runId) || this.survivalCandidates.has(runId)
    );
  }

  private async answerAsDaemon(
    request: WorkerPipelineHostRequest,
    runId: string,
    authority: PipelineOwnerRunAuthority | undefined,
    signal: AbortSignal,
    blocker: WorkerPipelineSurvivalAssessment['blockers'][number],
    survivor = this.survivesOrMay(runId),
  ): Promise<PipelineHostSettlement | null> {
    let checkpointFor = blocker;
    try {
      const ledger = authority?.ledger;
      const action = request.request.action;
      const local =
        this.survivesOrMay(runId) &&
        (action.startsWith('owner.agentActions.') ||
          (action.startsWith('owner.ledger.') &&
            this.options.owner?.ownerSubscribed() === false));
      const held =
        ledger && local ? await ledger.answer(request, signal) : undefined;
      const answer = held ?? (await authority?.answer(request, signal));
      checkpointFor = declinedBlocker(answer?.checkpoint, checkpointFor);
      if (signal.aborted) {
        if (answer?.values) authority?.discardAnswer?.(request);
        return null;
      }
      if (authority && this.ownerRuns.get(runId) !== authority) {
        if (answer?.values) authority.discardAnswer?.(request);
      } else if (answer?.checkpoint === 'policy' && survivor) {
        void this.revokeAndPause(runId, {
          code: 'policy',
          explanation: 'The refreshed account policy blocks this model.',
        });
        return await this.answerPaused(runId, signal);
      } else if (answer !== undefined && answer.result.status !== 'failure')
        return {
          kind: 'owner',
          settlement: ownerSettlement(request, answer.result, answer.values),
        };
    } catch {}
    if (!isOptionalToolOwnerAction(request.request.action) && survivor) {
      void this.revokeAndPause(runId, checkpointFor);
      return this.answerPaused(runId, signal);
    }
    return { kind: 'unavailable' };
  }

  private revokeAndPause(
    runId: string,
    blocker: SurvivalBlocker,
  ): Promise<boolean> {
    let fence: Promise<boolean>;
    if (this.survivesOrMay(runId))
      fence = this.invalidateSurvival(runId, blocker).then(() =>
        this.pauseRevoked(runId),
      );
    else if (this.pausable(runId))
      fence = Promise.all([
        this.revokingRuns.get(runId) ?? false,
        this.pauseRevoked(runId),
      ]).then(([earlier, now]) => earlier || now);
    else return Promise.resolve(false);
    this.revokingRuns.set(runId, fence);
    return fence;
  }

  private pausable(runId: string): boolean {
    return (
      this.ownerBound.has(runId) || this.host?.pendingStarts.has(runId) === true
    );
  }

  private async pauseRevoked(runId: string): Promise<boolean> {
    return this.pausable(runId) ? this.pauseOwnerBound([runId]) : false;
  }

  private pauseAdmittedRevoked(executionId: string): void {
    const fence = this.revokingRuns.get(executionId);
    if (fence === undefined) return;
    this.revokingRuns.set(
      executionId,
      fence.then((paused) => paused || this.pauseRevoked(executionId)),
    );
  }

  private async answerPaused(
    runId: string,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement | null> {
    let fence = this.revokingRuns.get(runId);
    while (fence !== undefined && !signal.aborted) {
      await settledOrAborted(fence, signal);
      const starting = this.starts.get(runId);
      if (starting !== undefined) await settledOrAborted(starting, signal);
      const latest = this.revokingRuns.get(runId);
      fence = latest === fence ? undefined : latest;
    }
    return signal.aborted ? null : { kind: 'unavailable' };
  }

  private async answerLocally(
    remote: PipelineRemoteOwner,
    request: WorkerPipelineHostRequest,
  ): Promise<PipelineOwnerSettlement> {
    let value: WorkerPipelineOwnerResult;
    try {
      value = remote.answerLocally
        ? await remote.answerLocally(request)
        : localRefusal(request);
    } catch {
      value = localRefusal(request);
    }
    return ownerSettlement(request, { status: 'owner', value }, undefined);
  }

  private async withRemoteValues(
    remote: PipelineRemoteOwner,
    request: WorkerPipelineHostRequest,
    settlement: PipelineOwnerSettlement,
  ): Promise<PipelineOwnerSettlement> {
    const { result } = settlement;
    if (result.status !== 'owner' || !remote.resolveOwnerValues)
      return { result };
    let values: Omit<WorkerPipelineOwnerValues, 'requestId'> | undefined;
    try {
      values = await remote.resolveOwnerValues(request, result.value);
    } catch {
      values = undefined;
    }
    return values
      ? { result, values: { ...values, requestId: request.requestId } }
      : { result };
  }

  private waitForOwner(
    owner: Pick<PipelineOwnerChannel, 'ownerSubscribed' | 'onOwnerChange'>,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (owner.ownerSubscribed()) return Promise.resolve(true);
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (present: boolean): void => {
        clearTimeout(timer);
        this.ownerWaits.delete(arm);
        off();
        signal.removeEventListener('abort', aborted);
        resolve(present);
      };
      const arm = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => done(false), this.ownerWaitMs);
      };
      const aborted = (): void => done(false);
      arm();
      this.ownerWaits.add(arm);
      const off = owner.onOwnerChange((subscribed) => {
        if (subscribed) done(true);
      });
      signal.addEventListener('abort', aborted, { once: true });
    });
  }

  private abortHostCalls(host: LiveHost): void {
    for (const call of host.hostCalls.values()) call.abort.abort();
    host.hostCalls.clear();
  }

  private ownerChanged(subscribed: boolean): void {
    if (subscribed) {
      this.ownerQuitting = false;
      this.ownerGeneration += 1;
      for (const id of this.detachedOwnerRuns)
        this.ownerRuns.get(id)?.ledger?.dispose();
      this.sendLedgerOwnerAvailability(true);
      this.ownerGone = false;
      if (this.ownerAbsentTimer !== undefined)
        clearTimeout(this.ownerAbsentTimer);
      this.ownerAbsentTimer = undefined;
      return;
    }
    this.ownerEpochEnded(false);
    if (this.stopped || this.ownerAbsentTimer !== undefined) return;
    this.armOwnerAbsence();
  }

  private ownerEpochEnded(replaced: boolean): void {
    this.ownerLosses += 1;
    if (replaced) {
      this.ownerQuitting = false;
      this.ownerGeneration += 1;
    }
    if (this.options.remoteOwner) return;
    this.sendLedgerOwnerAvailability(false);
    for (const executionId of [
      ...this.survivesOwnerLoss,
      ...this.survivalCandidates,
    ])
      this.detachedOwnerRuns.add(executionId);
    this.withdrawAppOwnerCalls(
      (call) => call.ledgerEpoch || this.survivesOrMay(call.runId),
    );
    if (replaced) this.sendLedgerOwnerAvailability(true);
  }

  private sendLedgerOwnerAvailability(available: boolean): void {
    const host = this.host;
    if (this.options.remoteOwner || !host || host.exited) return;
    void this.send(
      host,
      { op: 'ledgerOwnerAvailability', available },
      this.requestTimeoutMs,
    ).catch(() => undefined);
  }

  private withdrawAppOwnerCalls(
    selected: (call: AppOwnerCall) => boolean,
  ): void {
    for (const [epoch, call] of [...this.appOwnerCalls]) {
      if (!selected(call)) continue;
      this.appOwnerCalls.delete(epoch);
      epoch.abort();
    }
  }

  private async invalidateSurvival(
    executionId: string,
    blocker: WorkerPipelineSurvivalAssessment['blockers'][number],
  ): Promise<void> {
    if (this.survivalCandidates.has(executionId))
      this.revokedCandidates.set(executionId, blocker);
    this.releaseOwnerAuthority(executionId, true);
    const host = this.host;
    if (!host || host.exited) return;
    await this.send(
      host,
      { op: 'invalidateSurvival', executionId, blocker },
      this.requestTimeoutMs,
    ).catch(() => undefined);
  }

  private armOwnerAbsence(): void {
    const timer = setTimeout(() => {
      this.ownerAbsentTimer = undefined;
      this.ownerGone = true;
      void this.pauseOwnerBound();
    }, this.ownerAbsentPauseMs);
    timer.unref?.();
    this.ownerAbsentTimer = timer;
  }

  private async pauseOwnerBound(
    executionIds: readonly string[] = [...this.ownerBound],
  ): Promise<boolean> {
    return this.pauseDependentRuns(executionIds).then(
      (count) => count > 0,
      () => false,
    );
  }

  private async pauseDependentRuns(
    executionIds: readonly string[],
  ): Promise<number> {
    const host = this.host;
    const dependent = executionIds.filter(
      (id) => !this.survivesOwnerLoss.has(id),
    );
    if (!host || host.exited || dependent.length === 0) return 0;
    const answer = await this.send(
      host,
      {
        op: 'pause',
        executionIds: dependent,
        ...(this.options.remoteOwner && { reason: 'owner_lost' as const }),
      },
      this.options.checkpointTimeoutMs ?? CHECKPOINT_TIMEOUT_MS,
    );
    if (
      typeof answer !== 'object' ||
      answer === null ||
      !('pausedCount' in answer) ||
      typeof answer.pausedCount !== 'number' ||
      !Number.isInteger(answer.pausedCount) ||
      answer.pausedCount < 0 ||
      answer.pausedCount > dependent.length
    )
      throw new Error('Invalid pipeline pause result.');
    return answer.pausedCount;
  }

  private armHungOwnerPause(
    request: WorkerPipelineHostRequest,
  ): ReturnType<typeof setTimeout> | undefined {
    if (
      !this.options.remoteOwner ||
      !isWorkerPipelineOwnerAction(request.request.action) ||
      isWorkerPipelineLocalOwnerAction(request.request.action)
    )
      return undefined;
    const deadline = Date.parse(request.deadlineAt);
    if (!Number.isFinite(deadline)) return undefined;
    const { executionId } = request;
    const timer = setTimeout(
      () => {
        if (this.ownerBound.has(executionId))
          void this.pauseOwnerBound([executionId]);
      },
      Math.min(
        TIMER_MAX_MS,
        Math.max(0, deadline - Date.now() - HUNG_OWNER_PAUSE_LEAD_MS),
      ),
    );
    timer.unref?.();
    return timer;
  }

  public takeNotifications(
    executionId: string,
  ): readonly PipelineExecutionNotification[] {
    const kept = this.undelivered.get(executionId);
    if (!kept) return [];
    this.undelivered.delete(executionId);
    if (kept.expiry !== undefined) clearTimeout(kept.expiry);
    return kept.items;
  }

  private keepUndelivered(
    executionId: string,
    notification: PipelineExecutionNotification,
  ): void {
    let kept = this.undelivered.get(executionId);
    if (!kept) {
      kept = { items: [] };
      this.undelivered.set(executionId, kept);
    }
    if (kept.items.length < UNDELIVERED_NOTIFICATIONS_MAX)
      kept.items.push(notification);
  }

  private expireUndelivered(executionId: string): void {
    const kept = this.undelivered.get(executionId);
    if (!kept || kept.expiry !== undefined) return;
    const expiry = setTimeout(() => {
      if (this.undelivered.get(executionId) === kept)
        this.undelivered.delete(executionId);
    }, UNDELIVERED_NOTIFICATIONS_TTL_MS);
    expiry.unref?.();
    kept.expiry = expiry;
  }

  private terminateFenced(host: LiveHost): void {
    host.fenced = true;
    host.expectedExit = true;
    if (this.host === host) this.host = null;
    const lost = pipelineHostLostError().payload;
    for (const observers of host.observers.values())
      for (const observer of [...observers]) observer.onEnd?.(lost);
    host.observers.clear();
    for (const executionId of host.executions) {
      this.releaseExecution(executionId);
      this.expireUndelivered(executionId);
    }
    host.executions.clear();
    host.process.kill();
  }

  private releaseOwnerAuthority(
    executionId: string,
    retainRoutes = false,
  ): void {
    const authority = this.ownerRuns.get(executionId);
    this.ownerRuns.delete(executionId);
    this.survivesOwnerLoss.delete(executionId);
    this.survivalCandidates.delete(executionId);
    this.survivalCatalogs.delete(executionId);
    this.detachedOwnerRuns.delete(executionId);
    this.revokingRuns.delete(executionId);
    if (retainRoutes) {
      if (authority) {
        authority.ledger?.dispose();
        authority.retire?.();
        this.retiredOwnerRuns.set(executionId, authority);
      }
    } else {
      this.childWorktrees.delete(executionId);
      this.disposeOwnerAuthority(authority);
      this.disposeOwnerAuthority(this.retiredOwnerRuns.get(executionId));
      this.retiredOwnerRuns.delete(executionId);
    }
  }

  private revokeSurvivalAcrossCatalog(
    launch: WorkerPipelineHostLaunch,
    executionId: string,
  ): void {
    if (this.options.remoteOwner) return;
    const catalog = appliedCatalogOf(launch);
    if (catalog === undefined) return;
    for (const runId of new Set([
      ...this.survivesOwnerLoss,
      ...this.survivalCandidates,
    ])) {
      const applied = this.survivalCatalogs.get(runId);
      if (runId === executionId || applied === undefined || applied === catalog)
        continue;
      if (this.detachedOwnerRuns.has(runId))
        void this.revokeAndPause(runId, CATALOG_CHANGED);
      else void this.invalidateSurvival(runId, CATALOG_CHANGED);
    }
  }

  private disposeOwnerAuthority(
    authority: PipelineOwnerRunAuthority | undefined,
  ): void {
    try {
      authority?.ledger?.dispose();
      authority?.dispose();
    } catch {}
  }

  private releaseExecution(executionId: string): void {
    this.options.noAppOwner?.endRun?.(executionId);
    this.releaseOwnerAuthority(executionId);
    this.ownerBound.delete(executionId);
    this.ownerBoundGeneration.delete(executionId);
    const host = this.host;
    if (host)
      for (const [childId, runId] of host.children)
        if (runId === executionId) host.children.delete(childId);
    const release = this.releases.get(executionId);
    this.releases.delete(executionId);
    release?.();
  }

  private clearIdle(host: LiveHost): void {
    if (host.idleTimer === undefined) return;
    clearTimeout(host.idleTimer);
    host.idleTimer = undefined;
  }

  private busy(host: LiveHost): boolean {
    return (
      host.preparing > 0 ||
      host.executions.size > 0 ||
      host.observers.size > 0 ||
      host.pending.size > 0
    );
  }

  private scheduleIdleStop(host: LiveHost): void {
    if (
      host.exited ||
      host.draining ||
      host.idleTimer !== undefined ||
      this.host !== host ||
      this.busy(host)
    )
      return;
    const timer = setTimeout(() => {
      host.idleTimer = undefined;
      if (this.host !== host || this.busy(host)) return;
      this.host = null;
      host.expectedExit = true;
      this.send(host, { op: 'exit' }, this.requestTimeoutMs).catch(
        () => undefined,
      );
      const kill = setTimeout(() => {
        if (!host.exited) host.process.kill();
      }, EXIT_GRACE_MS);
      kill.unref?.();
    }, this.options.idleStopMs ?? IDLE_STOP_MS);
    timer.unref?.();
    host.idleTimer = timer;
  }

  private waitForExit(host: LiveHost): Promise<void> {
    if (host.exited) return Promise.resolve();
    return new Promise((resolve) => {
      host.exitWaiters.push(resolve);
    });
  }

  private ended(host: LiveHost, code: number): void {
    if (host.exited) return;
    host.exited = true;
    host.lifetime.abort();
    host.provisional.clear();
    this.abortHostCalls(host);
    this.clearIdle(host);
    if (this.host === host) this.host = null;
    for (const pending of host.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new HostRequestFailure('exited'));
    }
    host.pending.clear();
    for (const group of host.processGroups.values())
      if (group > 0) this.options.killProcessGroup?.(group);
    if (!host.expectedExit) {
      const lost = pipelineHostLostError().payload;
      for (const observers of host.observers.values())
        for (const observer of [...observers]) observer.onEnd?.(lost);
      this.options.onHostLost?.({ code, lost: host.executions.size });
    }
    host.processGroups.clear();
    host.observers.clear();
    for (const executionId of host.executions) {
      this.releaseExecution(executionId);
      this.expireUndelivered(executionId);
    }
    host.executions.clear();
    for (const resolve of host.exitWaiters.splice(0)) resolve();
  }
}
