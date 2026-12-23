import { isDeepStrictEqual } from 'node:util';
import {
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
} from '@canopy/protocol/canopy-core';

import {
  canopyCancelledError,
  canopyUnavailableError,
  type SpawnFailureDetails,
} from '../../../runtime/errors';
import {
  evaluateDaemonStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
} from '../../../storage';
import type { RedeemedExecutionSecrets } from '../../execution-secrets';
import {
  PipelineHostUnavailableError,
  ownerSettlement,
  type PipelineOwnerSettlement,
} from '../execution/host-requests';
import type { PipelineOwnerChannel } from '../execution/owner-channel';
import {
  PipelineDrainTimeoutError,
  isTerminalPipelineExecution,
  pipelineCancelFailedError,
  pipelineCheckpointFailedError,
  pipelineControlFailedError,
  pipelineExecutionNotFoundError,
  pipelineHostLostError,
  pipelineHostUnavailableError,
  pipelineLaunchRefusedError,
  pipelineLaunchUnavailableError,
  pipelineModelStepsUnsupportedError,
  pipelineOwnerUnavailableError,
  pipelinePortableLaunchRefusedError,
  pipelineSandboxAdmissionError,
  pipelineStartFailedError,
  type PipelineControlRequest,
  type PipelineExecutionListPage,
  type PipelineExecutionListQuery,
  type PipelineExecutionNotification,
  type PipelineExecutionObserver,
  type PipelineExecutionWorker,
} from '../execution/worker-pipelines';
import {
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

/** A launched pipeline host, as the execution host port reports it. */
export interface PipelineHostProcess {
  /** Why the host never started, set before its `exit` (CAN-7113). */
  readonly startFailure?: SpawnFailureDetails | undefined;
  postMessage(message: PipelineHostRequestMessage): void;
  kill(): boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
}

/**
 * An owner that reaches the supervisor over a network, such as the web core
 * over the relay (CAN-6102), rather than the local app.
 */
export interface PipelineRemoteOwner {
  /**
   * The owner's delegation lease TTL. Owner-bound runs keep running this
   * long after the owner's subscription ends, and host requests wait this
   * long for it to return. Omitted, the supervisor takes the first portable
   * start's `delegationLease.leaseTtlMs` (CP-11): a runner incarnation
   * serves one delegation, so a start that names another TTL is refused
   * `worker.pipeline.launchRefused`, as is one that differs from this.
   */
  readonly leaseTtlMs?: number;
  /**
   * The delegation lease this incarnation holds (CAN-6198): the epoch from
   * its runner credential and when the lease lapses unrenewed. With it the
   * host fences its writes with the epoch instead of its PID, and stops its
   * runs once the lease lapses or a newer epoch is reported
   * ({@link PipelineHostSupervisor.observeOwnerLease}).
   */
  readonly lease?: PipelineOwnerLease;
  /**
   * Resolves what a remote owner's answer names by `routeId` (P9, CAN-6161),
   * such as an LLM proxy route or hosted Feed tools, to the host-local values
   * the step runs with, using credentials the runner holds from bootstrap.
   * A remote owner never sends values itself; without a resolver, or for an
   * answer it cannot resolve, the step runs with none.
   */
  readonly resolveOwnerValues?: (
    request: WorkerPipelineHostRequest,
    answer: WorkerPipelineOwnerResult,
  ) => Promise<Omit<WorkerPipelineOwnerValues, 'requestId'> | undefined>;
  /**
   * Answers the local-only owner requests (`owner.claude.modAdmission`,
   * `owner.mcp.*`), which a remote owner never receives. Default: Claude Mod
   * admission is off for the run, and no MCP credential is bound or presented.
   */
  readonly answerLocally?: (
    request: WorkerPipelineHostRequest,
  ) => Promise<WorkerPipelineOwnerResult>;
}

/** Claude Mod admission off: what a runner answers without its own policy. */
const MOD_ADMISSION_OFF: WorkerPipelineOwnerResult = {
  kind: 'claude.modAdmission',
  context: null,
};

/**
 * What a runner with a remote owner answers a local-only request with when it
 * has no answer of its own: nothing admitted, bound or presented (CAN-6168).
 */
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
    // No policy of its own to apply, so nothing loads: the step fails
    // rather than run without its plugins.
    case 'owner.codex.pluginRefs':
      return { kind: 'codex.pluginRefs', selections: null, warnings: [] };
    // A remote owner never posts as this host's app (CAN-7742): no tools,
    // and a call that never reached an owner posted nothing.
    case 'owner.agentActions.open':
      return { kind: 'agentActions.open', tools: null };
    case 'owner.agentActions.call':
      return {
        kind: 'agentActions.call',
        text: WORKER_PIPELINE_OWNER_AGENT_ACTION_NOT_SENT_TEXT,
        isError: true,
      };
    default:
      return MOD_ADMISSION_OFF;
  }
}

/**
 * An owner request as a remote owner receives it (CAN-6161): the Ledger tool
 * requests without the step's host folder.
 */
function remoteOwnerRequestOf(
  request: WorkerPipelineHostRequest,
): WorkerPipelineHostRequest {
  const action = request.request;
  if (action.action === 'owner.ledger.subprocessTools')
    return {
      ...request,
      request: { action: action.action, attemptKey: action.attemptKey },
    };
  if (action.action === 'owner.ledger.codexTools')
    return {
      ...request,
      request: { action: action.action, attemptKey: action.attemptKey },
    };
  if (action.action === 'owner.ledger.operation') {
    const { cwd: _cwd, ...operation } = action;
    void _cwd;
    return { ...request, request: operation };
  }
  return request;
}

/** Non-secret identity from trusted launch admission, not a worker request. */
export type PipelineOwnerRunIdentity = Readonly<
  Pick<
    WorkerPipelineExecutionStartParams,
    'executionId' | 'owner' | 'runScope' | 'workspaceId' | 'worktreeId'
  >
>;

/** A daemon authority bound to one admitted launch; never a client lease. */
export interface PipelineOwnerRunAuthority {
  /** Whole-run readiness; a model-only answer authority must omit this. */
  readonly survivalAssessment?: WorkerPipelineSurvivalAssessment;
  readonly answer: (
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ) => Promise<PipelineOwnerSettlement | undefined>;
  /**
   * Requests this authority answers while the app is still connected, such as
   * an AI Credits invocation whose route must live in the daemon from launch
   * (CAN-6997). When it does not answer one, the app does and the run no
   * longer survives owner loss.
   */
  readonly answersFirst?: (request: WorkerPipelineHostRequest) => boolean;
  /** Stop new routes without releasing routes already handed to running steps. */
  readonly retire?: () => void;
  /** Release a route whose in-flight settlement lost authority before delivery. */
  readonly discardAnswer?: (request: WorkerPipelineHostRequest) => void;
  /** Bind execution-owned checkpointing before a model route can be revoked. */
  readonly bindCheckpoint?: (
    checkpoint: (blocker: SurvivalBlocker) => Promise<void>,
  ) => void;
  dispose(): void;
}

export interface PipelineHostSupervisorOptions {
  /** Starts a new pipeline host process. Throws when it cannot. */
  readonly launch: () => PipelineHostProcess;
  /** Sent as each new host's first request. */
  readonly configure: {
    readonly dataRoot: string;
    /** The daemon's resolved secure data root, sent verbatim (CAN-10781). */
    readonly secureDataRoot?: string;
    /** The daemon's own command, for the host's Codex runtime (CAN-5095 D18). */
    readonly codexMcpLauncher?: PipelineHostLauncherCommand;
    /** A cloud runner's sandbox memory (CAN-6325); the daemon sets none. */
    readonly memory?: PipelineHostMemoryBudget;
    /**
     * The host's OS, which decides a row still legacy on some platforms;
     * without it such a row's writes are refused as `platform_required`.
     */
    readonly platform?: StorageHostPlatform;
  };
  /**
   * Verifies a start's host-local launch and resolves it for the host.
   * Throws {@link pipelineLaunchRefusedError}.
   */
  readonly resolveLaunch: (
    params: WorkerPipelineExecutionStartParams,
    execution: CanopyHostExecution & {
      pipelineLaunch: WorkerPipelineHostLaunch;
    },
  ) => Promise<PipelineHostLaunch>;
  /**
   * Maps a portable start (CAN-6161) to this host's own paths, as a cloud
   * runner does, with the secrets its bindings redeemed as the launch's
   * `secretEnv`. Without it the supervisor runs only host-local launches.
   * Throws {@link pipelineLaunchRefusedError}.
   */
  readonly resolvePortableLaunch?: (
    params: WorkerPipelineExecutionStartParams & {
      portableLaunch: WorkerPipelinePortableLaunch;
    },
    secrets: RedeemedExecutionSecrets,
  ) => Promise<PipelineHostLaunch>;
  /** Holds the daemon up while `executionId` runs; returns its release. */
  readonly holdExecution?: (executionId: string) => () => void;
  /** Ends a step's process group that outlived its host. */
  readonly killProcessGroup?: (processGroupId: number) => void;
  /** Default 30_000. */
  readonly requestTimeoutMs?: number;
  /** Default 60_000. */
  readonly checkpointTimeoutMs?: number;
  /** Default 5_000. */
  readonly idleStopMs?: number;
  /** Observes each host that ended unexpectedly, with how many executions it ran. */
  readonly onHostLost?: (report: {
    readonly code: number;
    readonly lost: number;
  }) => void;
  /** The daemon's owner channel (CAN-5771). Without it, host requests answer unavailable and owner-bound starts are refused. */
  readonly owner?: Pick<
    PipelineOwnerChannel,
    'broker' | 'ownerSubscribed' | 'onOwnerChange'
  > &
    Partial<Pick<PipelineOwnerChannel, 'onOwnerEpochEnd'>>;
  /** How long a host request waits for an owner subscriber. Default 10_000. */
  readonly ownerWaitMs?: number;
  /** How long the owner may be gone before owner-bound runs pause. Default 10_000. */
  readonly ownerAbsentPauseMs?: number;
  /**
   * Prepares daemon answers from the admitted launch, before any host request.
   * An absent authority or undefined answer retains app settlement. Only an
   * identity-bound whole-run assessment acknowledged by execution authority
   * exempts owner loss; a remote owner's delegation lease is never exempted.
   */
  readonly prepareOwnerRun?: (
    identity: PipelineOwnerRunIdentity,
    start: PipelineHostLaunch,
    signal: AbortSignal,
  ) => Promise<PipelineOwnerRunAuthority | undefined>;
  /**
   * A remote owner (CAN-6102). Its lease TTL replaces `ownerWaitMs` and
   * `ownerAbsentPauseMs`, an owner-loss pause records `owner_lost` instead of
   * `app_shutdown`, and an owner request still unanswered near its deadline
   * pauses its run instead of failing its step. An owner-bound start it
   * refuses `ownerUnavailable` may be retried with its idempotency key
   * (CAN-6161). Without it the owner is the local app and both timers stay
   * 10 s.
   */
  readonly remoteOwner?: PipelineRemoteOwner;
}

const REQUEST_TIMEOUT_MS = 30_000;
const CHECKPOINT_TIMEOUT_MS = 60_000;
const IDLE_STOP_MS = 5_000;
const EXIT_GRACE_MS = 5_000;
// A drain waits up to 10 s for the run to stop inside the host.
const CANCEL_EXTRA_MS = 10_000;
const OWNER_WAIT_MS = 10_000;
/**
 * The most portable starts a supervisor keeps for recovery controls
 * (CAN-6103), the oldest dropped first; a runner serves one delegation.
 */
const RECOVERABLE_RUNS_MAX = 1_024;
/** Notifications kept for a run no stream follows yet (CAN-5868). */
const UNDELIVERED_NOTIFICATIONS_MAX = 32;
/** How long they are kept once the run pauses or ends. */
const UNDELIVERED_NOTIFICATIONS_TTL_MS = 60_000;
const OWNER_ABSENT_PAUSE_MS = 10_000;

/** Resolves once `pending` settles, or rejects as soon as `signal` aborts. */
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

/**
 * How long before an owner request's deadline a remote owner's silence
 * pauses the run: the host fails the step at the deadline itself.
 */
const HUNG_OWNER_PAUSE_LEAD_MS = 5_000;
/** The longest delay a timer takes. */
const TIMER_MAX_MS = 2_147_483_647;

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

/** The pause a daemon decline names, when its answer says why. */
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
const CATALOG_CHANGED: SurvivalBlocker = {
  code: 'configuration-unverified',
  // The cause only: the run surface already says the run pauses.
  explanation: 'Model settings changed after this workflow started.',
};

/**
 * The blocker for an app answer whose model route runs through the app (AI
 * Credits, a gateway or an account proxy) and so ends when the app closes.
 */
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
    // A routing override is never the native route.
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

/** The model registry an owner-bound launch makes its host apply, if any. */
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

/** Host starts a renewal that arrives mid-start may cost (CAN-6198). */
const LEASE_RECONFIGURE_ATTEMPTS = 2;

/** Why a host request failed; the host's own message is never kept. */
class HostRequestFailure extends Error {
  public constructor(
    public readonly reason: 'refused' | 'timeout' | 'exited' | 'unavailable',
    public readonly code?: PipelineHostErrorCode,
    /** The refusal's allowlisted name and errno (CAN-7113). */
    public readonly facts?: PipelineHostErrorFacts,
  ) {
    super('The pipeline host request failed.');
    this.name = 'HostRequestFailure';
  }
}

/** The refusal facts a failed host request carried, if any. */
function factsOf(error: unknown): PipelineHostErrorFacts | undefined {
  return error instanceof HostRequestFailure ? error.facts : undefined;
}

/**
 * Ledger calls the host binds to the app's Ledger epoch and withdraws when it
 * ends; a later app must never receive one (CAN-6996). An agent action call
 * is bound too (CAN-7742): the app that left may have posted the review, and
 * a later app, which never issued its tools, would answer "nothing posted".
 */
const LEDGER_EPOCH_ACTIONS: ReadonlySet<string> = new Set([
  'owner.ledger.open',
  'owner.ledger.operation',
  'owner.agentActions.call',
]);

/**
 * Owner requests for a step's optional tools: its Feed tools and its agent
 * action tools (CAN-7742). Losing the app during one never pauses a run that
 * survives owner loss; the tool answers unavailable instead.
 */
function isOptionalToolOwnerAction(action: string): boolean {
  return (
    action.startsWith('owner.ledger.') ||
    action.startsWith('owner.agentActions.')
  );
}

/** An owner request the current app subscription holds (CAN-6996). */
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
  /** The owner-request deadline floor this host was given (CP-11). */
  ownerRequestDeadlineMs: number | undefined;
  readonly pending: Map<number, Pending>;
  /** Executions this host runs that have not paused or ended. */
  readonly executions: Set<string>;
  /**
   * The child workflows each run started on this host (CAN-6868), by child
   * id, to the run that holds them: a child's host requests are relayed
   * while its run is held.
   */
  readonly children: Map<string, string>;
  /** Each step process the host reported, by registration id. */
  readonly processGroups: Map<string, number>;
  readonly observers: Map<string, Set<PipelineExecutionObserver>>;
  /** Executions whose start request this host has not answered yet. */
  readonly pendingStarts: Set<string>;
  /** Executions that paused or ended while their start was still pending. */
  readonly settledEarly: Set<string>;
  readonly exitWaiters: Array<() => void>;
  /** Host requests this host raised that wait on the owner, by request id (CAN-5771). */
  readonly hostCalls: Map<
    string,
    { readonly executionId: string; readonly abort: AbortController }
  >;
  expectedExit: boolean;
  exited: boolean;
  /** Its lease fence closed: it takes no run again (CAN-6198). */
  fenced?: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

/** A portable start as a recovery control runs it again, without its one-shot secret bindings. */
type RecoverableStart = Omit<WorkerPipelineExecutionStartParams, 'secrets'> & {
  readonly portableLaunch: WorkerPipelinePortableLaunch;
};

/** A start's launch, checked and ready to resolve for the host. */
interface PreparedStart {
  readonly ownerBound: boolean;
  /** A portable start, kept so a recovery control can run it again (CAN-6103). */
  readonly recoverable?: RecoverableStart;
  /** With the secrets the start's bindings redeemed, which only a portable start reads. */
  readonly resolve: (
    secrets: RedeemedExecutionSecrets,
  ) => Promise<PipelineHostLaunch>;
}

function isSettled(execution: WorkerPipelineExecution): boolean {
  return (
    execution.status === 'paused' || isTerminalPipelineExecution(execution)
  );
}

/** Resolves once `promise` settles or `signal` aborts; never rejects. */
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

/**
 * The host's side of a resume or retry (CAN-6103), without its secret
 * bindings; a `from_start` retry gets its new execution id here when the
 * caller named none. `null` for the matrix controls, which no host serves.
 */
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

/** Whether the control redeemed secret bindings, so a retry would find its grant spent. */
function hasSecretBindings(request: PipelineControlRequest): boolean {
  return (
    request.operation !== 'worker.pipeline.matrixVariant.cancel' &&
    request.params.secrets !== undefined
  );
}

/** The execution a control runs: a start over runs a new one. */
/**
 * What a recovery control brings (CAN-9910 S3): the execution secrets its
 * owner redeemed for that control only, and the run's current public
 * environment; absent when the control brings none.
 */
export type ControlSecretEnv =
  | {
      readonly secretEnv: Readonly<Record<string, string>>;
      readonly env?: Readonly<Record<string, string>>;
      readonly codexEnvironment?: {
        readonly environment: Readonly<Record<string, string>>;
        readonly logicalWorkspaceEnvironmentId: string;
      };
      readonly holdPaused?: true;
    }
  | undefined;

/**
 * The launch kept for a run's later controls (CAN-9910 S3): nothing
 * secret-bearing. Its execution secrets and its Codex app-server profile,
 * which was resolved with the secrets applied, are dropped; only the fact
 * that the run has Codex steps remains, so a control brings both again.
 */
export function retainedLaunchOf(
  launch: PipelineHostLaunch,
): PipelineHostLaunch {
  const { codexEnvironment, ...rest } = launch.launch;
  return {
    ...launch,
    launch: {
      ...rest,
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

/**
 * The launch a control runs (CAN-9910 S3): the retained one, with the
 * control's own secrets, current public environment and Codex profile. A
 * run with Codex steps whose control brings no profile keeps none, so those
 * steps refuse to start rather than run with stale values.
 */
export function controlledLaunch(
  stored: PipelineHostLaunch,
  control: ControlSecretEnv,
): PipelineHostLaunch['launch'] {
  const { codexEnvironment: retained, ...rest } = stored.launch;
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

function controlTargetOf(control: PipelineHostControl): string {
  return control.operation === 'worker.pipeline.execution.retry' &&
    control.params.mode === 'from_start' &&
    control.params.newExecutionId !== undefined
    ? control.params.newExecutionId
    : control.params.executionId;
}

/** A list page as the host answers it (CAN-6117); `null` for anything else. */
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

/**
 * Runs host-local pipeline launches in a supervised pipeline host
 * (CAN-5086): starts the host on first use, routes requests and execution
 * events, and starts a new host on the next request after one ends. A host
 * that ends unexpectedly takes its executions with it: their step process
 * groups are killed and their event streams end with
 * `worker.pipeline.hostLost`.
 *
 * A supervisor that maps portable starts serves resume and retry for the
 * runs it started (CAN-6103), as a cloud runner has no other executor;
 * host-local launches are still resumed by the app that sent them (D10).
 *
 * Owner-bound runs keep running while their owner is away, whether or not
 * the current step needs it, until the owner-absence timer pauses them all.
 * With a remote owner that timer is the delegation lease: once it lapses
 * the owner may hand the run to another runner, so nothing keeps running
 * past it (CAN-6102).
 */
export class PipelineHostSupervisor implements PipelineExecutionWorker {
  private host: LiveHost | null = null;

  private starting: Promise<LiveHost> | null = null;

  private stopped = false;

  private nextId = 1;

  private readonly releases = new Map<string, () => void>();

  /** Notifications no observer received, until a stream takes them (CAN-5868). */
  private readonly undelivered = new Map<
    string,
    {
      readonly items: PipelineExecutionNotification[];
      expiry?: ReturnType<typeof setTimeout>;
    }
  >();

  private readonly starts = new Map<string, Promise<WorkerPipelineExecution>>();
  private readonly ownerRuns = new Map<string, PipelineOwnerRunAuthority>();
  /** Revoking future answers must not tear down an already-running model route. */
  private readonly retiredOwnerRuns = new Map<
    string,
    PipelineOwnerRunAuthority
  >();

  /** Each portable start, by execution id, for recovery controls (CAN-6103). */
  private readonly recoverable = new Map<string, RecoverableStart>();

  /**
   * Each host-local launch, by execution id, for daemon-side controls
   * (CAN-9910 S3). The daemon has no `resolvePortableLaunch`, so it stores
   * each launch as it is sent to the host, and reconstructs it on control.
   * A launch is kept without its secrets: each control brings the ones its
   * owner redeemed for it, so a rotated or revoked secret is never reused.
   */
  private readonly localLaunches = new Map<string, PipelineHostLaunch>();

  /** Executions a recovery control is resuming or retrying (CAN-6103). */
  private readonly controlling = new Set<string>();

  private ownerQuitting = false;
  private readonly ownerAdmissions = new Set<Promise<void>>();
  /** Counts owner subscriptions; a quit pauses only its own owner's runs. */
  private ownerGeneration = 0;
  /** The owner generation each `ownerBound` run was admitted under. */
  private readonly ownerBoundGeneration = new Map<string, number>();

  /** Executions started with `ownerBound` that have not paused or ended (CAN-5771). */
  private readonly ownerBound = new Set<string>();
  /** Only readiness acknowledged by the execution writer exempts owner loss. */
  private readonly survivesOwnerLoss = new Set<string>();
  /**
   * Starts not yet answered whose launch assessment continues after owner
   * loss: an app leaving meanwhile detaches them as it does survivors.
   */
  private readonly survivalCandidates = new Set<string>();
  /**
   * The model catalog each survivor or candidate was admitted under. The
   * host's process registry takes the latest launch's, so a later start with
   * another catalog revokes their survival instead of being refused.
   */
  private readonly survivalCatalogs = new Map<string, string | undefined>();
  /**
   * Candidates whose survival was revoked before their start answered: the
   * host had no live run to record it on, so it is recorded once it does.
   */
  private readonly revokedCandidates = new Map<string, SurvivalBlocker>();
  /** Once detached, a run cannot hand requests to an unrelated app subscriber. */
  private readonly detachedOwnerRuns = new Set<string>();
  /**
   * Runs being revoked and paused, until they pause or settle: their
   * requests reach no app and are answered as paused once the pause is
   * answered (answerPaused). Each value is the latest revocation and pause,
   * resolving to whether the host reported pausing the run.
   */
  private readonly revokingRuns = new Map<string, Promise<boolean>>();
  /** Counts owner losses, so a start can tell its app left while it was admitted. */
  private ownerLosses = 0;
  /**
   * Owner requests with the current app subscription: aborting one
   * withdraws it from the broker so no later subscription receives it.
   */
  private readonly appOwnerCalls = new Map<AbortController, AppOwnerCall>();

  private ownerAbsentTimer: ReturnType<typeof setTimeout> | undefined;

  /** The owner has been gone past the pause deadline and has not returned. */
  private ownerGone = false;

  private readonly offOwnerChange: (() => void) | undefined;
  private readonly offOwnerEpochEnd: (() => void) | undefined;

  /** The lease as last observed (CAN-6198); each new host is configured with it. */
  private ownerLease: PipelineOwnerLease | undefined;

  /**
   * The remote owner's lease TTL: configured, or the first portable
   * start's (CP-11). Undefined until then.
   */
  private leaseTtlMs: number | undefined;

  /**
   * When the delegation lease lapses unless renewed again, as the owner last
   * reported a renewal of this incarnation's epoch (CP-11). The owner timers
   * run to it; the fence keeps its own, later, end. Undefined until a
   * renewal is reported.
   */
  private renewedLeaseExpiresAt: number | undefined;

  /** Owner waits under way, re-armed when the lease is renewed (CP-11). */
  private readonly ownerWaits = new Set<() => void>();

  /**
   * A newer lease epoch exists, or the published host's fence closed: this
   * incarnation starts no host again (CAN-6198).
   */
  private leaseClosed = false;

  /**
   * Whether this incarnation's lease is gone for good (CAN-6198): a newer
   * epoch exists, or it lapsed unrenewed. A renewal that comes after the
   * expiry does not reopen it.
   */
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

  /** Whether this supervisor maps portable starts to its own paths (CAN-6161). */
  public get portableLaunches(): boolean {
    return this.options.resolvePortableLaunch !== undefined;
  }

  /**
   * The executions the running host runs that have not paused or ended,
   * with the starts it has not answered yet: a stop checkpoints those too.
   */
  public runningExecutionIds(): readonly string[] {
    const host = this.host;
    return host && !host.exited
      ? [...new Set([...host.executions, ...host.pendingStarts])]
      : [];
  }

  /**
   * A renewal of this incarnation's lease (CP-11): the owner-absence pause
   * and an owner wait run to its expiry instead of a TTL from when the
   * owner left, so an outage early in the lease lasts the lease.
   */
  private noteRenewal(expiresAt: number): void {
    if (
      this.renewedLeaseExpiresAt !== undefined &&
      expiresAt <= this.renewedLeaseExpiresAt
    )
      return;
    this.renewedLeaseExpiresAt = expiresAt;
    // Requests already waiting for the owner wait to the new expiry too.
    for (const rearm of this.ownerWaits) rearm();
    // An owner already away keeps its runs going to the new expiry.
    if (this.ownerAbsentTimer !== undefined) {
      clearTimeout(this.ownerAbsentTimer);
      this.ownerAbsentTimer = undefined;
      this.armOwnerAbsence();
    }
  }

  /**
   * Applies what the runner's binding learned about its delegation lease
   * over the relay (CAN-6198): a renewal, a newer epoch the web core
   * reported, or the relay closing its leg as `superseded`. The host's
   * fence stops its runs once the lease is gone. Ignored without a lease.
   */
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
    // A renewal that does not reach the host only makes it stop sooner.
    const host = this.host;
    if (host && !host.exited) void this.forwardLease(host, observation);
  }

  /**
   * Ends this incarnation's lease for good (CAN-6198) and stops the
   * published host: its process is killed, so nothing it runs writes or
   * reports again, whatever became of a message to it. Its runs end as for
   * a lost host, and no host starts again.
   */
  private closeLease(): void {
    this.leaseClosed = true;
    const host = this.host;
    if (host && !host.exited) this.terminateFenced(host);
  }

  /**
   * Sends a lease observation to `host` and answers its fence's state, or
   * null when it did not answer. A published host whose fence closed ends
   * the lease here too, even when the supervisor's own view still holds it,
   * as when a renewal reaches the host just after its expiry.
   */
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

  /** Starts the host if none runs. Throws {@link pipelineHostUnavailableError}. */
  public async ready(): Promise<void> {
    await this.liveHost();
  }

  /** Quit waits for each owner-bound start or control to publish its run
   * (including its survival decision) or fail before choosing what to pause. */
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
    const prepared = this.prepareStart(params, execution);
    const { executionId } = params;
    const joined = this.starts.get(executionId);
    if (joined) return joined;
    if (this.host?.executions.has(executionId)) {
      // A resent keyed start joins the run its host is running.
      const current = await this.get(executionId);
      if (current) return current;
    }
    const release = this.beginOwnerAdmission(prepared.ownerBound);
    const run = this.runStart(params, signal, prepared, secrets);
    this.starts.set(executionId, run);
    try {
      return await run;
    } finally {
      if (this.starts.get(executionId) === run) this.starts.delete(executionId);
      release?.();
    }
  }

  /**
   * The launch a start runs: its host-local launch, or its portable one on
   * a supervisor that maps them (CAN-6161), never both.
   */
  private prepareStart(
    params: WorkerPipelineExecutionStartParams,
    execution: CanopyHostExecution | undefined,
  ): PreparedStart {
    // A control of this execution is under way (CAN-6103).
    if (this.controlling.has(params.executionId))
      throw pipelineStartFailedError(
        new Error('A control of this workflow run is under way.'),
      );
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
        ownerBound: portableLaunch.ownerBound === true,
        recoverable: { ...recoverable, portableLaunch },
        resolve: (secrets) => resolve({ ...params, portableLaunch }, secrets),
      };
    }
    if (!execution || !pipelineLaunch) throw pipelineLaunchUnavailableError();
    return {
      ownerBound: pipelineLaunch.ownerBound === true,
      resolve: () =>
        this.options.resolveLaunch(params, { ...execution, pipelineLaunch }),
    };
  }

  /**
   * One runner incarnation serves one delegation (CP-11): its remote-owner
   * timers follow the first portable start's lease TTL, and a start that
   * names another is refused.
   */
  private admitLeaseTtl(ttl: number): void {
    if (!this.options.remoteOwner) return;
    if (this.leaseTtlMs === undefined) {
      if (!leaseTtlInRange(ttl)) throw pipelineLaunchRefusedError();
      this.leaseTtlMs = ttl;
      return;
    }
    if (ttl !== this.leaseTtlMs) throw pipelineLaunchRefusedError();
  }

  /**
   * Admits a start before its secrets are redeemed: refuses a launch it
   * cannot run, or an owner-bound one with no owner subscribed, which a
   * remote owner may retry with the same key (CAN-6161). Resolves the run a
   * resend of a start already under way joins.
   */
  public async admitStart(
    params: WorkerPipelineExecutionStartParams,
    execution?: CanopyHostExecution,
  ): Promise<WorkerPipelineExecution | null> {
    const prepared = this.prepareStart(params, execution);
    const { executionId } = params;
    const joined = this.starts.get(executionId);
    if (joined) return joined;
    if (this.host?.executions.has(executionId)) {
      const current = await this.get(executionId);
      if (current) return current;
    }
    if (
      prepared.ownerBound &&
      (this.ownerQuitting || this.options.owner?.ownerSubscribed() !== true)
    )
      throw pipelineOwnerUnavailableError({
        retryable: this.options.remoteOwner !== undefined,
      });
    return null;
  }

  /**
   * Takes a portable start sent again for a run the store already holds
   * (CAN-6376): on a new runner incarnation, its owner restored the run
   * from its handoff, and this start is the launch its resume and retry run
   * with from now on. Nothing starts and no secret is redeemed; the run
   * answers as `stored` holds it. A start that names another workflow, run
   * owner, scope or workspace than the stored run is refused, and so is one
   * this supervisor would refuse to start.
   */
  public adoptStart(
    params: WorkerPipelineExecutionStartParams,
    stored: WorkerPipelineExecution,
  ): Promise<WorkerPipelineExecution> {
    // Checked first, so a start refused here leaves no lease TTL behind.
    if (
      stored.executionId !== params.executionId ||
      stored.pipelineId !== params.pipelineId ||
      stored.owner !== params.owner ||
      stored.runScope !== params.runScope ||
      stored.workspaceId !== params.workspaceId ||
      stored.worktreeId !== params.worktreeId
    )
      throw pipelineStartFailedError(
        new Error('The stored workflow run does not match this start.'),
      );
    const { recoverable } = this.prepareStart(params, undefined);
    if (!recoverable) return Promise.resolve(stored);
    // A start this incarnation already ran keeps its own launch.
    if (!this.recoverable.has(params.executionId))
      this.keepRecoverable(recoverable);
    return Promise.resolve(stored);
  }

  /**
   * Whether this incarnation still holds its delegation lease (CAN-6198):
   * true without one. A runner restores no run once it is over.
   */
  public leaseHeld(): boolean {
    return !this.leaseEnded();
  }

  private async runStart(
    params: WorkerPipelineExecutionStartParams,
    signal: AbortSignal,
    prepared: PreparedStart,
    secrets: RedeemedExecutionSecrets,
  ): Promise<WorkerPipelineExecution> {
    const ownerLossesAtStart = this.ownerLosses;
    // The owner left since admission. A retry would find the secret grant
    // already redeemed, so only a start without bindings may retry.
    if (prepared.ownerBound && this.options.owner?.ownerSubscribed() !== true)
      throw pipelineOwnerUnavailableError({
        retryable:
          this.options.remoteOwner !== undefined &&
          params.secrets === undefined,
      });
    const resolvedStart = await prepared.resolve(secrets);
    const host = await this.liveHost();
    await this.sendOwnerRequestFloor(host);
    const authority =
      !this.options.remoteOwner && prepared.ownerBound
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
    // Ignore caller-supplied assessments: only this composition may grant
    // whole-run readiness. The host persists this before acknowledging start.
    const start: PipelineHostLaunch = {
      ...resolvedStart,
      survivalAssessment: assessment,
    };
    if (signal.aborted) {
      this.disposeOwnerAuthority(authority);
      throw pipelineStartFailedError(
        new Error('The workflow start was cancelled.'),
      );
    }
    // From here on the signal is ignored: a dropped connection never
    // cancels a started run.
    const { executionId } = params;
    // Posted ahead of the start, so the host revokes before it applies.
    this.revokeSurvivalAcrossCatalog(start.launch, executionId);
    // Another client may follow the run before its start answers.
    host.pendingStarts.add(executionId);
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
      // Retirement retains live routes; it does not imply the run has paused.
      if (!this.revokingRuns.has(executionId))
        void this.revokeAndPause(executionId, blocker);
      await this.answerPaused(executionId, new AbortController().signal);
    });
    let projection: WorkerPipelineExecution;
    let settledEarly: boolean;
    let revoked: SurvivalBlocker | undefined;
    try {
      projection = await this.sendStart(host, start);
    } catch (error) {
      this.endObservers(host, executionId);
      this.releaseOwnerAuthority(executionId);
      throw error;
    } finally {
      host.pendingStarts.delete(executionId);
      this.survivalCandidates.delete(executionId);
      revoked = this.revokedCandidates.get(executionId);
      this.revokedCandidates.delete(executionId);
      settledEarly = host.settledEarly.delete(executionId);
    }
    // A start the host answered just before its fence closed: the run
    // stopped without an outcome, so it is not followed (CAN-6198).
    if (host.fenced) {
      this.releaseOwnerAuthority(executionId);
      throw pipelineHostLostError();
    }
    if (prepared.recoverable) this.keepRecoverable(prepared.recoverable);
    else this.keepLocalLaunch(executionId, start);
    // A request answered meanwhile may already have revoked survival.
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
    // Revoked while its host was still admitting it, with no live run to
    // record that on: the host records it now, before any quit can pause it.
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
    // The starting app may have left, and another subscribed, before the
    // start answered; that subscriber has no context for this run, nor for
    // a request the run raised to the departed app meanwhile.
    if (
      this.survivesOwnerLoss.has(executionId) &&
      (this.options.owner?.ownerSubscribed() !== true ||
        this.ownerLosses !== ownerLossesAtStart)
    ) {
      this.detachedOwnerRuns.add(executionId);
      this.withdrawAppOwnerCalls(({ runId }) => runId === executionId);
    }
    // A run can settle in the same tick its start answers.
    if (!host.exited && !settledEarly && !isSettled(projection)) {
      this.admitRunning(host, executionId, prepared.ownerBound);
      this.pauseAdmittedRevoked(executionId);
    } else this.releaseOwnerAuthority(executionId);
    return projection;
  }

  /** A run the host runs now: held, and paused with the owner-bound ones. */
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
      // The owner went past the deadline while this start was pending.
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
  ): void {
    this.localLaunches.delete(executionId);
    this.localLaunches.set(executionId, retainedLaunchOf(launch));
    if (this.localLaunches.size > RECOVERABLE_RUNS_MAX) {
      // Evict the oldest entry that is not currently being controlled, started,
      // or actively running/pending on the host, so a live run's control record
      // is never silently dropped (CAN-9910 S3).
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
          break;
        }
      }
    }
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
        if (error.reason === 'exited') throw pipelineHostLostError();
        if (error.reason === 'timeout') {
          // A host that stops answering is faulted; its exit runs the loss path.
          host.process.kill();
          throw pipelineStartFailedError(
            new Error('The pipeline host did not answer.'),
          );
        }
      }
      throw pipelineStartFailedError(
        new Error('The pipeline host refused the start.'),
        factsOf(error),
      );
    }
    const parsed = WorkerPipelineExecutionSchema.safeParse(value);
    if (!parsed.success)
      throw pipelineStartFailedError(
        new Error('The pipeline host refused the start.'),
      );
    return parsed.data;
  }

  /** Ends the streams that followed a start that never ran. */
  private endObservers(host: LiveHost, executionId: string): void {
    const observers = host.observers.get(executionId);
    if (!observers) return;
    host.observers.delete(executionId);
    const notFound = pipelineExecutionNotFoundError().payload;
    for (const observer of [...observers]) observer.onEnd?.(notFound);
    this.scheduleIdleStop(host);
  }

  /**
   * Resumes or retries a run this supervisor started from a portable launch
   * (CAN-6103), with the CAN-4141 semantics the host's executor applies:
   * the launch is resolved again with the secrets the control's own
   * bindings redeemed, and a `from_start` retry runs it as a new execution.
   * Any other run, and the matrix controls, answer
   * {@link pipelineLaunchUnavailableError}, as before: the app that started
   * a host-local launch resumes it.
   */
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
    // One control or start of an execution at a time: they share its host markers.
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
    // A run resumed without its owner would only pause again.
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
    // From here on the signal is ignored, as for a start.
    this.revokeSurvivalAcrossCatalog(start.launch, target);
    // Requests the run raises before the answer are relayed, as for a start.
    host.pendingStarts.add(target);
    let result: WorkerPipelineControlResult;
    try {
      result = await this.sendControl(host, control, start);
    } finally {
      host.pendingStarts.delete(target);
      // An end seen meanwhile may be an earlier attempt's: the read below decides.
      host.settledEarly.delete(target);
    }
    // A control the host answered just before its fence closed: the run
    // stopped without an outcome, so it is not followed (CAN-6198).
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

  /**
   * Releases a run a control admitted if the host reports it settled: it
   * may have ended before or as the control answered (CAN-6103). The read
   * follows every message the host posted before it, so an end it reports
   * is this attempt's, and a later one reaches the execution handler.
   */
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

  private async sendControl(
    host: LiveHost,
    control: PipelineHostControl,
    start: PipelineHostLaunch,
  ): Promise<WorkerPipelineControlResult> {
    let value: unknown;
    try {
      value = await this.send(
        host,
        { op: 'control', control, start },
        this.requestTimeoutMs,
      );
    } catch (error) {
      if (error instanceof HostRequestFailure) {
        if (error.code === 'not_found') throw pipelineExecutionNotFoundError();
        if (isPipelineSandboxErrorCode(error.code))
          throw pipelineSandboxAdmissionError(error.code);
        if (error.reason === 'exited') throw pipelineHostLostError();
        if (error.reason === 'timeout') {
          // A host that stops answering is faulted; its exit runs the loss path.
          host.process.kill();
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
    const parsed = WorkerPipelineControlResultSchema.safeParse(value);
    if (!parsed.success)
      throw pipelineControlFailedError(
        new Error('The pipeline host refused the control.'),
      );
    return parsed.data;
  }

  /**
   * Resumes or retries a host-local run this supervisor started (CAN-9910 S3).
   * Uses the launch stored when the run started, with the secrets the
   * control brings (CAN-9910 S3): the stored launch keeps none, so a rotated
   * or revoked secret is never replayed. Throws {@link pipelineExecutionNotFoundError}
   * when no stored launch is found and {@link pipelineControlFailedError} on
   * host refusal.
   */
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
  ): Promise<WorkerPipelineControlResult> {
    const { executionId } = request.params;
    const stored = this.localLaunches.get(executionId);
    if (!stored) throw pipelineExecutionNotFoundError();
    const control = hostControlOf(request);
    if (!control)
      throw pipelineControlFailedError(new Error('Not a host control.'));
    const target = controlTargetOf(control);
    const claimed = [executionId, target];
    if (claimed.some((id) => this.controlling.has(id) || this.starts.has(id)))
      throw pipelineControlFailedError(
        new Error('Another control or start of this run is under way.'),
      );
    const release = this.beginOwnerAdmission(stored.launch.ownerBound === true);
    for (const id of claimed) this.controlling.add(id);
    try {
      // Use the target execution ID in the launch so the host sees the correct
      // new execution ID on a from_start retry (finding CAN-9910 S3 #8).
      const start: PipelineHostLaunch = {
        ...stored,
        params: { ...stored.params, executionId: target },
        launch: controlledLaunch(stored, secretEnv),
      };
      const host = await this.liveHost();
      if (signal.aborted)
        throw pipelineControlFailedError(
          new Error('The workflow control was cancelled.'),
        );
      this.revokeSurvivalAcrossCatalog(start.launch, target);
      host.pendingStarts.add(target);
      let result: WorkerPipelineControlResult;
      try {
        result = await this.sendControl(host, control, start);
      } finally {
        host.pendingStarts.delete(target);
        host.settledEarly.delete(target);
      }
      if (host.fenced) throw pipelineHostLostError();
      if (target !== executionId) this.keepLocalLaunch(target, start);
      if (
        result.outcome === 'started' &&
        !host.exited &&
        !isSettled(result.execution)
      ) {
        this.admitRunning(host, target, start.launch.ownerBound === true);
        await this.releaseIfSettled(host, target);
      }
      return result;
    } finally {
      for (const id of claimed) this.controlling.delete(id);
      release?.();
    }
  }

  /**
   * Cancels one matrix variant in a host-local run (CAN-9910 S3), either in
   * place while live or against stored state once paused (auto-resuming if
   * cancelling the last blocker leaves pending work). Throws
   * {@link pipelineExecutionNotFoundError} for an unknown execution.
   */
  public async cancelVariantLocal(
    params: WorkerPipelineMatrixVariantCancelParams,
    signal?: AbortSignal,
    secretEnv?: ControlSecretEnv,
  ): Promise<WorkerPipelineControlResult> {
    const { executionId, jobId, variantJobId } = params;
    const stored = this.localLaunches.get(executionId);
    if (!stored) throw pipelineExecutionNotFoundError();
    if (this.controlling.has(executionId) || this.starts.has(executionId))
      throw pipelineControlFailedError(
        new Error('Another control or start of this run is under way.'),
      );
    const release = this.beginOwnerAdmission(stored.launch.ownerBound === true);
    this.controlling.add(executionId);
    try {
      // A cancel that leaves pending work resumes the run with these secrets.
      const start: PipelineHostLaunch = {
        ...stored,
        launch: controlledLaunch(stored, secretEnv),
      };
      if (signal?.aborted)
        throw pipelineControlFailedError(
          new Error('The workflow control was cancelled.'),
        );
      const host = await this.liveHost();
      if (signal?.aborted)
        throw pipelineControlFailedError(
          new Error('The workflow control was cancelled.'),
        );
      if (!host.executions.has(executionId))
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
            start,
            ...(secretEnv?.holdPaused && { holdPaused: true }),
          },
          this.requestTimeoutMs,
        );
      } catch (error) {
        if (error instanceof HostRequestFailure) {
          if (error.code === 'not_found')
            throw pipelineExecutionNotFoundError();
          if (isPipelineSandboxErrorCode(error.code))
            throw pipelineSandboxAdmissionError(error.code);
          if (error.reason === 'exited') throw pipelineHostLostError();
          if (error.reason === 'timeout') {
            host.process.kill();
            throw pipelineControlFailedError(
              new Error('The pipeline host did not answer.'),
            );
          }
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
      if (
        result.outcome === 'started' &&
        !host.exited &&
        !isSettled(result.execution)
      ) {
        this.admitRunning(host, executionId, start.launch.ownerBound === true);
        await this.releaseIfSettled(host, executionId);
      }
      return result;
    } finally {
      this.controlling.delete(executionId);
      release?.();
    }
  }

  /**
   * Retries one matrix job from a stored host-local execution (CAN-9910 S3).
   * Throws {@link pipelineExecutionNotFoundError} for an unknown execution.
   */
  public async retryJobLocal(
    params: WorkerPipelineMatrixJobRetryParams,
    signal: AbortSignal,
    secretEnv?: ControlSecretEnv,
  ): Promise<WorkerPipelineControlResult> {
    const { executionId } = params;
    const stored = this.localLaunches.get(executionId);
    if (!stored) throw pipelineExecutionNotFoundError();
    if (this.controlling.has(executionId) || this.starts.has(executionId))
      throw pipelineControlFailedError(
        new Error('Another control or start of this run is under way.'),
      );
    const release = this.beginOwnerAdmission(stored.launch.ownerBound === true);
    this.controlling.add(executionId);
    try {
      const start: PipelineHostLaunch = {
        ...stored,
        launch: controlledLaunch(stored, secretEnv),
      };
      if (signal.aborted)
        throw pipelineControlFailedError(
          new Error('The workflow control was cancelled.'),
        );
      const host = await this.liveHost();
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
            executionId: params.executionId,
            jobId: params.jobId,
            mode: params.mode,
            ...(params.variantJobIds && {
              variantJobIds: params.variantJobIds,
            }),
            secretEnv: start.launch.secretEnv,
          },
          this.requestTimeoutMs,
        );
      } catch (error) {
        if (error instanceof HostRequestFailure) {
          if (error.code === 'not_found')
            throw pipelineExecutionNotFoundError();
          if (isPipelineSandboxErrorCode(error.code))
            throw pipelineSandboxAdmissionError(error.code);
          if (error.reason === 'exited') throw pipelineHostLostError();
          if (error.reason === 'timeout') {
            host.process.kill();
            throw pipelineControlFailedError(
              new Error('The pipeline host did not answer.'),
            );
          }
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
        this.admitRunning(host, target, start.launch.ownerBound === true);
        await this.releaseIfSettled(host, target);
      }
      return result;
    } finally {
      this.controlling.delete(executionId);
      release?.();
    }
  }

  /** One read the host answers; a host that exits under it is lost, as during a start. */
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
    const page = parseHostListPage(await this.read({ op: 'list', query }));
    if (page === null) throw pipelineHostUnavailableError();
    return page;
  }

  public async cancel(
    executionId: string,
    mode: WorkerPipelineCancelMode,
  ): Promise<WorkerPipelineExecution> {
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

  /**
   * `abandoned`, asked once the host is ready, ends a sweep before it is
   * sent: no call is left to answer. A sent sweep runs to its request timeout.
   */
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
      // The recovery contract has no launch-specific host error code.
      throw canopyUnavailableError('Workflow recovery is unavailable.', {
        kind: 'same_idempotency_key',
      });
    }
  }

  /** Desktop quit pauses only runs that cannot outlive this owner. The
   * shared host and its independent runs stay available to other clients.
   * `signal` ends with the owner's call (its deadline, cancel or connection):
   * an ended checkpoint sends no further pause. */
  public async checkpointOwner(
    signal?: AbortSignal,
  ): Promise<WorkerPipelineRecoveryCheckpointResult> {
    this.ownerQuitting = true;
    const generation = this.ownerGeneration;
    try {
      signal?.throwIfAborted();
      // Pause stable runs while admissions finish. A control can resume an
      // existing ID, so leave those IDs and pending survival decisions for
      // the second snapshot. Join both pauses even if one fails.
      const running = new Set(
        [...this.ownerBound].filter(
          (id) =>
            !this.controlling.has(id) &&
            !this.starts.has(id) &&
            !this.survivesOwnerLoss.has(id),
        ),
      );
      // A replacement owner may subscribe and start runs before the last
      // admission settles: those stay with it, never paused by this quit.
      // Runs admitted under an earlier subscription of this owner, still
      // live once their control settles, are paused with the rest.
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

  /**
   * Checkpoints one run so its host can roll over (CAN-6199): no new step
   * starts, its running steps may finish within `drainMs`, then the rest
   * pauses with `host_rollover`. Resolves once it stopped; a run the host
   * is not running answers as it is.
   */
  public async checkpointExecution(params: {
    readonly executionId: string;
    readonly drainMs: number;
  }): Promise<WorkerPipelineExecution> {
    const { executionId, drainMs } = params;
    const host = this.host;
    // A run whose start is still pending is live too: the host waits for it.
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

  /** Phase 5: checkpoint every live execution, then stop the host. */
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
      } catch {
        // The host is stopped below whatever it answered.
      }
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

  // Until a remote owner's TTL is known no run has started, so the local
  // defaults only time an owner that leaves before the first start.
  private get ownerWaitMs(): number {
    // To a renewed expiry, a wait outlasts the owner-absence pause at that
    // expiry by the checkpoint's time, so the pause withdraws its request
    // instead of the wait failing its step as unavailable.
    const untilExpiry = this.untilRenewedExpiry();
    if (untilExpiry !== null)
      return Math.min(
        TIMER_MAX_MS,
        untilExpiry +
          (this.options.checkpointTimeoutMs ?? CHECKPOINT_TIMEOUT_MS),
      );
    return this.leaseTtlMs ?? this.options.ownerWaitMs ?? OWNER_WAIT_MS;
  }

  /** A remote owner's lease TTL, the least its requests wait (CP-11). */
  private ownerRequestFloor(): number | undefined {
    return this.options.remoteOwner ? this.leaseTtlMs : undefined;
  }

  /**
   * Gives a host that started before the lease TTL was known, as a read
   * starts one before the first start, the owner-request floor (CP-11).
   */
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

  /** Milliseconds to the reported lease expiry, or null before a renewal. */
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

  private liveHost(): Promise<LiveHost> {
    if (this.stopped) return Promise.reject(pipelineHostUnavailableError());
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
      settledEarly: new Set(),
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
          ...(!this.options.remoteOwner && {
            ledgerOwnerAvailable,
          }),
          ...(this.options.configure.codexMcpLauncher && {
            codexMcpLauncher: this.options.configure.codexMcpLauncher,
          }),
          ...(configuredLease && { ownerLease: configuredLease }),
          ...(this.options.configure.memory && {
            memory: this.options.configure.memory,
          }),
          // The host's sandbox bindings are the daemon's own writes (CAN-8965).
          localSandboxWrites: evaluateDaemonStorageWrite(
            'local_sandbox_state',
            STORAGE_OWNERSHIP,
            this.options.configure.platform,
          ),
          // A remote owner's requests wait as long as its lease lasts, so
          // one raised early in an outage outlives it (CP-11).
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
    // A renewal observed while the host started must hold in it before it
    // serves, and the lease may have ended meanwhile (CAN-6198). A host
    // whose fence already lapsed on an older lease is replaced by one
    // configured with the renewed lease.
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
    // Owner changes while configure is in flight cannot reach this host yet.
    // Synchronize before publishing it, with no await between the last check
    // and publication so subsequent changes use ownerChanged normally.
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
    if (host.exited) return Promise.reject(new HostRequestFailure('exited'));
    this.clearIdle(host);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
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
        // A run can notify before a stream can take it; keep it for the next one.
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
        // A host still starting is replaced instead (launchHost).
        if (this.host === host) this.closeLease();
        return;
    }
  }

  /**
   * Raises one host step on the owner channel and answers the host with its
   * settlement (CAN-5771). Nothing here logs or keeps the request.
   */
  private async relayHostRequest(
    host: LiveHost,
    request: WorkerPipelineHostRequest,
  ): Promise<void> {
    const { requestId, executionId } = request;
    // A child's requests are its run's (CAN-6868).
    const runId = host.children.get(executionId) ?? executionId;
    // A request can arrive in the same read as its start's answer.
    if (
      !(host.executions.has(runId) || host.pendingStarts.has(runId)) ||
      host.hostCalls.has(requestId)
    )
      return;
    const abort = new AbortController();
    host.hostCalls.set(requestId, { executionId, abort });
    const hung = this.armHungOwnerPause(request);
    try {
      const settlement = await this.settleHostRequest(
        request,
        runId,
        abort.signal,
      );
      // The owner answered: only an unanswered request pauses its run.
      if (hung !== undefined) clearTimeout(hung);
      if (settlement && !abort.signal.aborted)
        await this.send(
          host,
          { op: 'hostSettled', requestId, settlement },
          this.requestTimeoutMs,
        ).catch(() => undefined);
    } finally {
      if (hung !== undefined) clearTimeout(hung);
      if (host.hostCalls.get(requestId)?.abort === abort)
        host.hostCalls.delete(requestId);
    }
  }

  /** The owner's settlement, `unavailable` without one, or null when withdrawn. */
  private async settleHostRequest(
    request: WorkerPipelineHostRequest,
    runId: string,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement | null> {
    const remote = this.options.remoteOwner;
    if (this.revokingRuns.has(runId)) return this.answerPaused(runId, signal);
    // Unexpected setup, changed content or an uncovered owner dependency
    // checkpoints before a request timeout can look like a provider failure.
    const daemonAuthority = this.daemonAuthorityFor(request, runId);
    if (daemonAuthority !== undefined)
      return this.answerAsDaemon(
        request,
        runId,
        daemonAuthority,
        signal,
        DEPENDENCY_UNVERIFIED,
      );
    // Taken while the run may still survive: its survival can end, and its
    // app leave, before the request reaches that app.
    const appLeft =
      this.survivesOrMay(runId) &&
      isWorkerPipelineOwnerAction(request.request.action)
        ? this.appLeavesFrom(runId)
        : undefined;
    const first = await this.answerFirst(request, runId, signal);
    if (first !== undefined) return first;
    // An app that left meanwhile leaves a survivor to its daemon authority.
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
    // A remote owner never receives a request only this host can answer.
    if (remote && isWorkerPipelineLocalOwnerAction(request.request.action))
      return {
        kind: 'owner',
        settlement: await this.answerLocally(remote, request),
      };
    const owner = this.options.owner;
    if (!owner) return { kind: 'unavailable' };
    const present = await this.waitForOwner(owner, signal);
    if (signal.aborted) return null;
    if (!present) return { kind: 'unavailable' };
    if (this.revokingRuns.has(runId)) return this.answerPaused(runId, signal);
    // The app may have left, or the run detached, during the wait.
    const detachedAuthority = this.daemonAuthorityFor(request, runId);
    if (detachedAuthority !== undefined)
      return this.answerAsDaemon(
        request,
        runId,
        detachedAuthority,
        signal,
        DEPENDENCY_UNVERIFIED,
      );
    // Set while forwarding an app's answer: that failure is rethrown as is,
    // so the daemon never answers a request the app already answered.
    let forwardingAppAnswer = false;
    try {
      // A model step's owner request (CAN-5095) takes the owner's answer and values as they are.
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
          // The app left without answering: it may have acted on the request,
          // so no later app receives it again (withdrawAppOwnerCalls).
          // Only a survivor's request or an epoch-bound Ledger call is
          // withdrawn; a survivor's counts as one even if its survival has
          // been revoked since, and a Ledger call never checkpoints.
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
        // No app received it, so the survivor's daemon authority may answer.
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
        // Do not replay an app call whose settlement was lost. Checkpoint a
        // selected run instead of reporting a misleading provider failure.
        if (
          !remote &&
          owner.ownerSubscribed() !== true &&
          !isOptionalToolOwnerAction(request.request.action) &&
          this.survivesOwnerLoss.has(runId)
        )
          void this.revokeAndPause(runId, APP_CLOSED_UNCONFIRMED);
        // Revoked, here or meanwhile: this step waits for its checkpoint too.
        if (this.revokingRuns.has(runId))
          return this.answerPaused(runId, signal);
        return { kind: 'unavailable' };
      }
      return null;
    }
  }

  /**
   * The run's daemon authority when it, not the app, answers `request` now:
   * the app is gone or the run detached from it. The starting owner resolves
   * current settings until it leaves; a later subscriber has no context for
   * the run. Never replay owner calls.
   */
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

  /**
   * The run's daemon authority answering a request it owns from launch while
   * the app is connected (CAN-6997). Undefined hands the request to the app:
   * nothing is refused that the app answered before, and survival ends first,
   * since an app-hosted route does not outlive the app.
   */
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
    } catch {
      // The app answers instead; no retry against this authority.
    }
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
    // A connected app routes the declined step, as without the daemon.
    if (this.survivesOrMay(runId))
      await this.invalidateSurvival(runId, BACKGROUND_ROUTE_DECLINED);
    return undefined;
  }

  /**
   * The app's answer to a survivor's request. A route through the app ends
   * the run's survival before the step can use it, so the owner-loss pause
   * covers the run; once the app has left, the run checkpoints instead.
   */
  private async forwardAppOwnerAnswer(
    runId: string,
    settlement: PipelineOwnerSettlement,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement | null> {
    const blocker = this.survivesOrMay(runId)
      ? appHostedRouteBlocker(settlement)
      : undefined;
    if (blocker === undefined) return { kind: 'owner', settlement };
    // The answering app's route ended with its own subscription.
    const appGone = this.appLeavesFrom(runId);
    if (!appGone()) await this.invalidateSurvival(runId, blocker);
    // The app may have left meanwhile: its route is gone with it.
    if (appGone()) {
      void this.revokeAndPause(runId, blocker);
      return this.answerPaused(runId, signal);
    }
    return { kind: 'owner', settlement };
  }

  /**
   * Whether the app subscribed now has left since: its subscription ended or
   * was replaced, or the run detached. A replacing subscription is another
   * app, with no context for the run's earlier requests (CAN-6997).
   */
  private appLeavesFrom(runId: string): () => boolean {
    const ownerLosses = this.ownerLosses;
    return () =>
      this.options.owner?.ownerSubscribed() !== true ||
      this.ownerLosses !== ownerLosses ||
      this.detachedOwnerRuns.has(runId);
  }

  /**
   * A survivor's request on its way to the app whose app left meanwhile:
   * no later app receives the request, and the run checkpoints unless the
   * request is for an optional tool, which answers unavailable (CAN-7742).
   * Undefined hands it to the app.
   */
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

  /** A survivor, or a start whose assessment continues and has not answered. */
  private survivesOrMay(runId: string): boolean {
    return (
      this.survivesOwnerLoss.has(runId) || this.survivalCandidates.has(runId)
    );
  }

  /**
   * The run's daemon authority answers an owner request the app cannot. An
   * unanswered non-Ledger request of a survivor revokes survival and
   * checkpoints the run; Ledger calls degrade to no Ledger without replay.
   */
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
      const answer = await authority?.answer(request, signal);
      checkpointFor = declinedBlocker(answer?.checkpoint, checkpointFor);
      if (signal.aborted) {
        if (answer?.values) authority?.discardAnswer?.(request);
        return null;
      }
      if (authority && this.ownerRuns.get(runId) !== authority) {
        if (answer?.values) authority.discardAnswer?.(request);
        // Fall through to checkpointing: another withdrawn request may have
        // released the authority while its invalidation is still in flight.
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
    } catch {
      // No retry against another authority or writer after an uncertain call.
    }
    // Another request may have revoked survival meanwhile; its pause may
    // still be on its way, and this step must not fail first.
    if (!isOptionalToolOwnerAction(request.request.action) && survivor) {
      void this.revokeAndPause(runId, checkpointFor);
      return this.answerPaused(runId, signal);
    }
    return { kind: 'unavailable' };
  }

  /**
   * Revokes a survivor's survival, then pauses it; a run already revoked is
   * paused at once. Until it pauses or settles, it stays fenced in
   * `revokingRuns`: no app, nor its released authority, answers its
   * requests, since a later app has no context for it (CAN-6996). A run
   * already released is not fenced: a resume of it must reach its app.
   */
  private revokeAndPause(
    runId: string,
    blocker: SurvivalBlocker,
  ): Promise<boolean> {
    let fence: Promise<boolean>;
    if (this.survivesOrMay(runId))
      // Releases the run, so any earlier fence ends here.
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

  /** A start still pending is paused too: the host may already run it. */
  private pausable(runId: string): boolean {
    return (
      this.ownerBound.has(runId) || this.host?.pendingStarts.has(runId) === true
    );
  }

  private async pauseRevoked(runId: string): Promise<boolean> {
    return this.pausable(runId) ? this.pauseOwnerBound([runId]) : false;
  }

  /**
   * A run fenced while its start was pending, once the host registered it:
   * a pause that found no run on the host yet is sent again.
   */
  private pauseAdmittedRevoked(executionId: string): void {
    const fence = this.revokingRuns.get(executionId);
    if (fence === undefined) return;
    this.revokingRuns.set(
      executionId,
      fence.then((paused) => paused || this.pauseRevoked(executionId)),
    );
  }

  /**
   * A fenced run's request: answered as paused once its latest pause is
   * answered or the run pauses, or withdrawn with the request. Answered
   * earlier, the step could fail before its checkpoint.
   */
  private async answerPaused(
    runId: string,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement | null> {
    let fence = this.revokingRuns.get(runId);
    while (fence !== undefined && !signal.aborted) {
      await settledOrAborted(fence, signal);
      // A pending start's pause may have found no run; once the start
      // answers, pauseAdmittedRevoked extends the fence.
      const starting = this.starts.get(runId);
      if (starting !== undefined) await settledOrAborted(starting, signal);
      const latest = this.revokingRuns.get(runId);
      fence = latest === fence ? undefined : latest;
    }
    return signal.aborted ? null : { kind: 'unavailable' };
  }

  /** A local-only request's answer, checked as an owner's would be (CAN-6161). */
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

  /**
   * A remote owner's settlement with the host-local values its route ids
   * resolve to (P9). Values never come from the owner itself.
   */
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

  /** Whether an owner subscribed within the wait; false on timeout or abort. */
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

  /** Every waiting host call ends; the broker withdraws each from the owner. */
  private abortHostCalls(host: LiveHost): void {
    for (const call of host.hostCalls.values()) call.abort.abort();
    host.hostCalls.clear();
  }

  /** Owner-bound runs pause once the owner has been gone a while (CAN-5771). */
  private ownerChanged(subscribed: boolean): void {
    if (subscribed) {
      this.ownerQuitting = false;
      this.ownerGeneration += 1;
      this.sendLedgerOwnerAvailability(true);
      this.ownerGone = false;
      if (this.ownerAbsentTimer !== undefined)
        clearTimeout(this.ownerAbsentTimer);
      this.ownerAbsentTimer = undefined;
      return;
    }
    // Also announced by the channel's epoch end; repeating it is harmless.
    this.ownerEpochEnded(false);
    if (this.stopped || this.ownerAbsentTimer !== undefined) return;
    this.armOwnerAbsence();
  }

  /**
   * An app subscription ended or was replaced (CAN-6996). Each subscription
   * is its own Ledger epoch: the host ends it before any withdrawn call
   * settles, so issued tools and interrupted writes see no Ledger, and a
   * replacing app starts a fresh one. Survivors stay with their daemon
   * authority from now on. Their requests still with that app, and every
   * epoch-bound Ledger call, are withdrawn before a later subscription could
   * receive them; app-dependent runs keep their other requests for the
   * returning app.
   */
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

  /** Messages to the host keep their order, so settlements follow this. */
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

  /**
   * Pauses owner-bound runs once the owner has been away for the lease: to
   * its reported expiry when the owner reported a renewal, otherwise for
   * the TTL from now.
   */
  private armOwnerAbsence(): void {
    const timer = setTimeout(() => {
      this.ownerAbsentTimer = undefined;
      this.ownerGone = true;
      void this.pauseOwnerBound();
    }, this.ownerAbsentPauseMs);
    timer.unref?.();
    this.ownerAbsentTimer = timer;
  }

  /** Whether the host reported pausing any of them. */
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
        // Desktop keeps `app_shutdown`: its resume after restart looks for it.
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

  /**
   * With a remote owner, an owner request still unanswered shortly before
   * its deadline pauses its run with `owner_lost`; the host would fail the
   * step at the deadline (CAN-6102). The owner may be silent, as in a web
   * core redeploy that keeps the relay open, or away.
   */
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

  /** Takes the notifications no stream has received yet for `executionId`. */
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

  /**
   * Stops a host whose lease ended (CAN-6198): its runs end as for a lost
   * host, without an outcome, their holds are released and its process is
   * killed; the step process groups go when it exits.
   */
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
        authority.retire?.();
        this.retiredOwnerRuns.set(executionId, authority);
      }
    } else {
      this.disposeOwnerAuthority(authority);
      this.disposeOwnerAuthority(this.retiredOwnerRuns.get(executionId));
      this.retiredOwnerRuns.delete(executionId);
    }
  }

  /**
   * A launch that makes the host apply another model catalog revokes the
   * survival of every survivor and pending candidate admitted under a
   * different one: their later model steps would resolve against it. The
   * launch itself is never refused for it (CAN-6996).
   */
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
      if (runId === executionId || this.survivalCatalogs.get(runId) === catalog)
        continue;
      // A run its starting app already left has no app to answer it now:
      // it checkpoints, as any other revoked survivor does. Either call is
      // synchronous up to its message, which keeps its place ahead of the
      // start.
      if (this.detachedOwnerRuns.has(runId))
        void this.revokeAndPause(runId, CATALOG_CHANGED);
      else void this.invalidateSurvival(runId, CATALOG_CHANGED);
    }
  }

  private disposeOwnerAuthority(
    authority: PipelineOwnerRunAuthority | undefined,
  ): void {
    try {
      authority?.dispose();
    } catch {
      // A failing route cleanup must not retain the run's process or hold.
    }
  }

  private releaseExecution(executionId: string): void {
    this.releaseOwnerAuthority(executionId);
    this.ownerBound.delete(executionId);
    this.ownerBoundGeneration.delete(executionId);
    // A run let go lets go of its children; a resume reports them again.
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
      host.executions.size > 0 ||
      host.observers.size > 0 ||
      host.pending.size > 0
    );
  }

  /**
   * Stops a host that holds nothing: no execution, observer or request. It
   * leaves the current slot first, so a request meanwhile starts another.
   */
  private scheduleIdleStop(host: LiveHost): void {
    if (
      host.exited ||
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
    this.abortHostCalls(host);
    this.clearIdle(host);
    if (this.host === host) this.host = null;
    for (const pending of host.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new HostRequestFailure('exited'));
    }
    host.pending.clear();
    // Step process groups outlive their host's tree, however it ended.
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
