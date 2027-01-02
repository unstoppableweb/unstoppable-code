import { reportsTurnFailure } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import {
  HelperConnectorReadRouteError,
  type ConnectorReadDispatchGuard,
} from '@canopy/core-runtime/node/agent/helpers';
import { daemonClaudeKeptSessions } from './agent-claude-kept-sessions';
import {
  endDaemonAgentSessions,
  type CloseDaemonWorktreeAgents,
  type DaemonAgentChat,
  type DaemonAgentWorktree,
  type DaemonWorktreeClosing,
  type DaemonWorktreeClosingRequest,
} from './agent-worktree-closing';
import { createHash, randomUUID } from 'node:crypto';
import type {
  AgentSessionEventHub,
  SessionEventTurn,
} from '@canopy/core-runtime/node/agent/session-events';
import {
  agentHostEnvironment,
  type DaemonAgentHostPort,
} from './execution-hosts';
import {
  hostedClaudeRefusal,
  isOtherAgentTurn,
  type HostedClaudeFacts,
} from './agent-claude-turn-admission';
import {
  canopyCancelledError,
  canopyCapabilityUnavailableError,
  canopyInvalidArgumentError,
  canopyUnavailableError,
  CanopyOperationError,
  wakeLockHolder,
  type ExecutionWakeLock,
  type PlatformOperatingSystem,
  type RuntimeHealthCheck,
  type RuntimeService,
} from '@canopy/core-runtime';
import {
  AGENT_START_MAY_STILL_RUN,
  DAEMON_AGENT_HOST_LOST_MESSAGE,
  DAEMON_AGENT_HOST_OUT_OF_ORDER_MESSAGE,
  DAEMON_AGENT_HOST_PROTOCOL,
  canServeLegacyDaemonTurn,
  fixedSteerRefusalReason,
  isPluginFreeClaudeTurn,
  isDaemonAgentHostReply,
  parseDaemonAgentHostServingMessage,
  parseDaemonAgentHostServingReply,
  type DaemonAgentCodexThreadFork,
  type DaemonAgentCodexThreadForkResult,
  type DaemonAgentHelperInput,
  type DaemonAgentHelperResult,
  type DaemonAgentHostCodexThreadForkRequest,
  type DaemonAgentHostHelperCancelRequest,
  type DaemonAgentHostHelperRunRequest,
  type DaemonAgentHostReapRequest,
  type DaemonAgentHostRefusal,
  type DaemonAgentHostRequest,
  type DaemonAgentHostServeRequest,
  type DaemonAgentHostSubagentCancelRequest,
  type DaemonAgentHostSubagentRunRequest,
  type DaemonAgentHostTurnCancelRequest,
  type DaemonAgentHostTurnRunRequest,
  type DaemonAgentTurnAttempt,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import type { ProcessPidFiles } from '@canopy/core-runtime/node/agent/process-pid-files';
import {
  agentRunLaunchUnavailableError,
  claudeWorkerAccountProxyRoute,
  controlRevisionStaleError,
  NO_TURN_LAUNCH_REFERENCES,
  resolveSubagentLaunchReferences,
  resolveTurnLaunchReferences,
  steeringGenerationStaleError,
  steeringUnavailableError,
  turnRunNotFoundError,
  type ClaudeTurnCapabilities,
  type SubagentExecutionWorker,
  type TurnControlWorker,
  type TurnEventSink,
  type TurnExecutionWorker,
  type TurnLaunchReferencePort,
  type TurnLaunchResolution,
} from '@canopy/core-runtime/node/agent/turns';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import type { ExecutionHostProcess } from '@canopy/core-platform/execution-host';
import {
  WORKER_AGENT_APPROVAL_MODES,
  WORKER_AGENT_SUBAGENT_FAILED_CODE,
  WORKER_AGENT_TURN_FAILED_CODE,
  type WorkerAgentSubagentRunParams,
  type WorkerAgentSubagentRunResult,
  type WorkerAgentTurnControlParams,
  type WorkerAgentTurnControlResult,
  type WorkerAgentTurnEvent,
  type WorkerAgentTurnLaunch,
  WorkerAgentTurnRunParamsSchema,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnRunResult,
  type WorkerAgentTurnSteerParams,
  type WorkerAgentTurnSteerResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { chatInputDeliveryFailure } from '@canopy/protocol/remote-control/shell/input-delivery';
import {
  DaemonAgentSessionRegistry,
  type DaemonAgentSessions,
} from './agent-session-registry';
import { withDaemonProviderModels } from './agent-provider-turn-harness';
import { createDaemonAgentPidFiles } from './agent-process-pids';
import {
  agentPlacedIn,
  createDaemonAgentProcessRecords,
  type AgentTurnPlace,
  type DaemonAgentProcessRecords,
} from './agent-process-records';
import { readDaemonChatCodexBackgroundWork } from './chat-codex-background-work';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';
import { DAEMON_PREFERENCE_MODEL_PINS } from './preference-model-pins.generated';
import type { DaemonDelegationParents } from './daemon-parent-delegation';
import type { DaemonTurnCapabilities } from './agent-turn-capabilities';
import {
  AGENT_TEXT_DELIVERY_STOP_WAIT_MS,
  stopWaitLimit,
} from './stop-wait-limit';

export function isNativeClaudeModel(model: string): boolean {
  const { aliases, models } = DAEMON_PREFERENCE_MODEL_PINS;
  const id = Object.prototype.hasOwnProperty.call(aliases, model)
    ? aliases[model]
    : model;
  return models.some((pin) => pin.harness === 'claude' && pin.id === id);
}

const daemonModelFacts = createDaemonPreferenceModelFacts({
  platform: process.platform,
});
const executionHarness = withDaemonProviderModels((model) =>
  daemonModelFacts.executionHarness(model),
);

export const DAEMON_AGENT_WORKER_SERVICE = 'worker.daemon.agent-host';

export const DAEMON_AGENT_HOST_MAX_HELPERS = 4;

export const DAEMON_AGENT_HOST_REAP_TIMEOUT_MS = 30_000;

export const DAEMON_AGENT_HOST_SERVE_TIMEOUT_MS = 30_000;

export const DAEMON_AGENT_START_TIMEOUT_MS = 15 * 60_000;

export const DAEMON_AGENT_HOST_END_TIMEOUT_MS = 30_000;

export const DAEMON_AGENT_GIVEN_UP_END_TIMEOUT_MS = 45_000;

export const DAEMON_AGENT_HOST_KEPT_WORK_GRACE_MS = 5 * 60_000;

export const DAEMON_AGENT_HOST_IDLE_TIMEOUT_MS = 60_000;

export const DAEMON_AGENT_HOST_HELPER_CANCEL_GRACE_MS = 5_000;

export const DAEMON_AGENT_HOST_CONTROL_TIMEOUT_MS = 10_000;

export const DAEMON_AGENT_QUESTION_ANSWERS_MESSAGE =
  'Send what the open wait takes: an answer for each open question, keyed by its ID or index, a decision for an approval, or a dismiss.';

const CONTROL_UNANSWERED =
  'The agent host did not answer; the control may have been applied.';
const KEYED = { kind: 'same_idempotency_key' } as const;

type WorkerAgentApprovalMode = (typeof WORKER_AGENT_APPROVAL_MODES)[number];

function approvalModeRank(mode: WorkerAgentApprovalMode): number {
  return WORKER_AGENT_APPROVAL_MODES.indexOf(mode);
}

function loosestApprovalMode(turn: RunningTurn): WorkerAgentApprovalMode {
  let loosest = turn.confirmedMode;
  for (const mode of turn.unconfirmedModes.keys())
    if (approvalModeRank(mode) > approvalModeRank(loosest)) loosest = mode;
  return loosest;
}

function strictestApprovalMode(turn: RunningTurn): WorkerAgentApprovalMode {
  let strictest = turn.confirmedMode;
  for (const mode of turn.unconfirmedModes.keys())
    if (approvalModeRank(mode) < approvalModeRank(strictest)) strictest = mode;
  return strictest;
}

function confirmApprovalMode(
  turn: RunningTurn,
  mode: WorkerAgentApprovalMode,
  change: number,
): void {
  if (
    change < turn.confirmedChange &&
    approvalModeRank(mode) <= approvalModeRank(turn.confirmedMode)
  )
    return;
  turn.confirmedMode = mode;
  turn.confirmedChange = Math.max(turn.confirmedChange, change);
  for (const [sent, latest] of turn.unconfirmedModes)
    if (latest <= change) turn.unconfirmedModes.delete(sent);
}

export const DAEMON_AGENT_HOST_SUBAGENT_LOST_MESSAGE =
  'The agent host ended before the subagent run finished.';

export const DAEMON_AGENT_WORKER_REASONS = [
  'reaping',
  'providers_not_composed',
  'pid_rows_refused',
  'reap_failed',
  'reap_timed_out',
  'host_lost',
  'cleanup_unconfirmed',
] as const;

export type DaemonAgentWorkerReason =
  (typeof DAEMON_AGENT_WORKER_REASONS)[number];

const MESSAGES: Record<DaemonAgentWorkerReason, string> = {
  reaping: 'The agent host is cleaning up previous processes.',
  cleanup_unconfirmed: 'Agent host cleanup could not be confirmed.',
  providers_not_composed:
    'The agent host finished cleanup; this build composes no provider runtime.',
  pid_rows_refused:
    'The ownership rows refuse this daemon the agent PID files, so no agent host was launched.',
  reap_failed: 'The agent host could not reap at start.',
  reap_timed_out: 'The agent host did not finish reaping in time.',
  host_lost: 'The agent host ended before it finished reaping.',
};

function launchCapabilityUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'worker.agent.launchCapabilityUnavailable',
    message: 'The requested turn capabilities are unavailable.',
    retry: { kind: 'never' },
  });
}

export interface DaemonAgentWorkerOptions {
  readonly sessionEvents?: AgentSessionEventHub;
  readonly hosts: DaemonAgentHostPort;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly os: PlatformOperatingSystem;
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly pidFiles?: ProcessPidFiles;
  readonly reapTimeoutMs?: number;
  readonly shutdown: () => Promise<void>;
  readonly references?: TurnLaunchReferencePort;
  readonly claudeFacts?: (
    params: WorkerAgentTurnRunParams,
    launch: WorkerAgentTurnLaunch,
  ) => Promise<HostedClaudeFacts>;
  readonly claudeHarness?: boolean;
  readonly serveTimeoutMs?: number;
  readonly bindTimeoutMs?: number;
  readonly startTimeoutMs?: number;
  readonly endTimeoutMs?: number;
  readonly keptWorkGraceMs?: number;
  readonly idleTimeoutMs?: number;
  readonly helperCancelGraceMs?: number;
  readonly capabilities?: Pick<DaemonTurnCapabilities, 'prepare' | 'forget'>;
  readonly onAccepted?: (params: WorkerAgentTurnRunParams) => void;
  readonly controlTimeoutMs?: number;
  readonly owner?: DaemonAgentOwnerPort;
  readonly delegationParents?: DaemonDelegationParents;
  readonly wakeLock?: ExecutionWakeLock;
}

export interface DaemonAgentHelperWorker {
  run(
    helperRunId: string,
    helper: DaemonAgentHelperInput,
    signal: AbortSignal,
    beforeDispatch?: ConnectorReadDispatchGuard,
  ): Promise<DaemonAgentHelperResult>;
}

export interface DaemonAgentCodexThreadWorker {
  fork(fork: DaemonAgentCodexThreadFork): Promise<string>;
}

export type DaemonAgentTurnConsumeOutcome =
  | 'accepted'
  | 'not_accepted'
  | 'outcome_unknown'
  | 'refused';

export interface DaemonAgentTurnBinding {
  consume(): Promise<DaemonAgentTurnConsumeOutcome>;
  recheck?(): Promise<void>;
  revoke(cause?: 'sign_in_lost'): { readonly consumed: boolean };
  readonly result: Promise<WorkerAgentTurnRunResult>;
  readonly ownerLost?: () => boolean;
  readonly appDisconnected?: () => boolean;
}

export interface DaemonAgentOwnerPort {
  forward(message: unknown): void;
}

export interface DaemonAgentWorker extends RuntimeService {
  readonly sessions: DaemonAgentSessions;
  readonly turns: TurnExecutionWorker & TurnControlWorker;
  bindTurn(
    params: WorkerAgentTurnRunParams,
    attempt: DaemonAgentTurnAttempt,
    signal: AbortSignal,
    sink: TurnEventSink,
  ): Promise<DaemonAgentTurnBinding>;
  approvalMode(turnRunId: string): WorkerAgentApprovalMode | undefined;
  childApprovalMode(turnRunId: string): WorkerAgentApprovalMode | undefined;
  readonly subagents: SubagentExecutionWorker;
  readonly helpers: DaemonAgentHelperWorker;
  readonly codexThreads: DaemonAgentCodexThreadWorker;
  readonly closeWorktree?: CloseDaemonWorktreeAgents;
  refusedPosts(): number;
  serving(): boolean;
  stopping?(): boolean;
  readonly codexAccountModels?: (
    signal?: AbortSignal,
  ) => Promise<ReadonlySet<string> | null>;
}

interface Outcome {
  readonly reason: DaemonAgentWorkerReason;
  readonly reaped?: {
    readonly cliProcesses: number;
    readonly appServers: number;
  };
}

const chatOfScope = ({
  workspaceId: projectId,
  worktreeId,
  chatId,
}: AgentTurnPlace['scope']): DaemonAgentChat => ({
  projectId,
  worktreeId,
  chatId,
});
const keyOfChat = ({
  projectId,
  worktreeId,
  chatId,
}: DaemonAgentChat): string => JSON.stringify([projectId, worktreeId, chatId]);

const NOTHING_TO_REAP: Pick<
  DaemonAgentHostReapRequest,
  'cliProcesses' | 'appServers'
> = { cliProcesses: [], appServers: { pids: [], recordedAtMs: null } };

function reapOnce(
  options: DaemonAgentWorkerOptions,
  signal: AbortSignal,
): Promise<Outcome> {
  return new Promise((resolve) => {
    let host: ExecutionHostProcess;
    try {
      const result = agentHostEnvironment(options.environment(), options.os);
      if (!result.ok) return resolve({ reason: 'reap_failed' });
      host = options.hosts.launch({
        env: result.env,
        serviceName: 'Agent host',
      });
    } catch {
      resolve({ reason: 'reap_failed' });
      return;
    }
    let done = false;
    const finish = (outcome: Outcome): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const stop = (reason: DaemonAgentWorkerReason): void => {
      if (!host.kill()) host.once('spawn', () => host.kill());
      finish({ reason });
    };
    const onAbort = (): void => stop('host_lost');
    const timer = setTimeout(
      () => stop('reap_timed_out'),
      options.reapTimeoutMs ?? DAEMON_AGENT_HOST_REAP_TIMEOUT_MS,
    );
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
    host.on('message', (message) => {
      if (!isDaemonAgentHostReply(message)) {
        stop('reap_failed');
        return;
      }
      finish(
        message.kind === 'reaped'
          ? {
              reason: 'providers_not_composed',
              reaped: {
                cliProcesses: message.cliProcesses,
                appServers: message.appServers,
              },
            }
          : { reason: 'reap_failed' },
      );
    });
    host.on('exit', () => finish({ reason: 'host_lost' }));
    const request: DaemonAgentHostRequest = {
      protocol: DAEMON_AGENT_HOST_PROTOCOL,
      kind: 'reap',
      ...NOTHING_TO_REAP,
    };
    try {
      host.postMessage(request);
    } catch {
      stop('reap_failed');
    }
  });
}

interface RunningTurn {
  readonly turnId: string;
  approvalRevision: number;
  approvalMode: WorkerAgentApprovalMode;
  confirmedMode: WorkerAgentApprovalMode;
  confirmedChange: number;
  readonly unconfirmedModes: Map<WorkerAgentApprovalMode, number>;
  approvalChanges: number;

  readonly host: ExecutionHostProcess;
  readonly sink: TurnEventSink;
  readonly effects?: SessionEventTurn;
  readonly resolve: (result: WorkerAgentTurnRunResult) => void;
  next: number;
  terminal: boolean;
  phase: 'posted' | 'ready' | 'consumed' | 'revoked';
  revoked: boolean;
  readonly parentTools: AbortController;
  accepted: boolean;
  readonly onReady: () => void;
  settleConsume?: (outcome: DaemonAgentTurnConsumeOutcome) => void;
  onStarting?: () => void;
  hostExited?: true;
  gaveUp?: true;
  signInLost?: true;
  heldEnd?: WorkerAgentTurnEvent;
  ending?: true;
  gone?: true;
  mayStillRun?: boolean;
  revokeTimer?: ReturnType<typeof setTimeout>;
  endTimer?: ReturnType<typeof setTimeout>;
  overdueAt?: number;
  delivered: Promise<void>;
  readonly params?: WorkerAgentTurnRunParams;
}

type ControlReply = Extract<
  NonNullable<ReturnType<typeof parseDaemonAgentHostServingReply>>,
  { kind: 'turn.control.result' | 'turn.steer.result' }
>;

function lostResult(
  turn: RunningTurn,
  turnRunId: string,
  message = DAEMON_AGENT_HOST_LOST_MESSAGE,
): WorkerAgentTurnRunResult {
  return {
    turnRunId,
    eventCount: turn.next,
    status: 'failed',
    error: { code: WORKER_AGENT_TURN_FAILED_CODE, message },
  };
}

const LOST_CODEX_FORK_RESULT: DaemonAgentCodexThreadForkResult = {
  status: 'failed',
  errorName: 'AgentHostLost',
};

const LOST_HELPER_RESULT: DaemonAgentHelperResult = {
  status: 'failed',
  reason: 'provider_failed',
  usage: {},
};

function lostSubagentResult(
  subagentRunId: string,
): WorkerAgentSubagentRunResult {
  return {
    subagentRunId,
    status: 'failed',
    error: {
      code: WORKER_AGENT_SUBAGENT_FAILED_CODE,
      message: DAEMON_AGENT_HOST_SUBAGENT_LOST_MESSAGE,
    },
  };
}

class ServingAgentHost {
  private host: ExecutionHostProcess | null = null;
  private ready: Promise<ExecutionHostProcess> | null = null;
  readonly running = new DaemonAgentSessionRegistry<RunningTurn>();
  private readonly granted = new Set<string>();
  private readonly subagents = new Map<
    string,
    {
      readonly host: ExecutionHostProcess;
      readonly settle: (result: WorkerAgentSubagentRunResult) => void;
      overdueAt?: number;
    }
  >();
  private readonly helpers = new Map<
    string,
    {
      readonly host: ExecutionHostProcess;
      readonly settle: (result: DaemonAgentHelperResult) => void;
    }
  >();
  private readonly codexForks = new Map<
    string,
    {
      readonly host: ExecutionHostProcess;
      readonly settle: (result: DaemonAgentCodexThreadForkResult) => void;
    }
  >();
  private readonly controls = new Map<
    string,
    {
      readonly host: ExecutionHostProcess;
      readonly turnRunId: string;
      readonly settle: (reply: ControlReply | null, lost?: boolean) => void;
    }
  >();
  private idle: ReturnType<typeof setTimeout> | null = null;
  private keptGrace: ReturnType<typeof setTimeout> | null = null;
  private refused = 0;
  private closed = false;
  private readonly delivering = new Set<Promise<void>>();
  private readonly awakeFor = new Set<string>();
  private helperSlots = 0;
  private readonly helperWaiters: ((granted: boolean) => void)[] = [];

  private readonly stopWatchingBackgroundWork: (() => void) | undefined;
  private readonly stopWatchingKeptSessions?: () => void;
  private readonly stopWatchingRunningWork?: () => void;

  constructor(
    private readonly options: DaemonAgentWorkerOptions,
    private readonly cleanup: {
      confirmed(): boolean;
      wait(): Promise<boolean>;
      afterExit(exited: Promise<void>): void;
    },
    private readonly records: Pick<
      DaemonAgentProcessRecords,
      | 'admit'
      | 'refuseStarts'
      | 'mayStillRun'
      | 'check'
      | 'host'
      | 'usesIn'
      | 'worksIn'
      | 'closeWorktree'
      | 'endIn'
    >,
  ) {
    if (options.claudeHarness) {
      this.stopWatchingKeptSessions = daemonClaudeKeptSessions().onBusyChange(
        (_chat, busy) => {
          if (!busy) this.scheduleIdle();
        },
      );
      this.stopWatchingRunningWork = daemonClaudeKeptSessions().onRunningChange(
        ({ projectId, worktreeId, chatId }, running) =>
          this.keepAwake(
            'chat',
            JSON.stringify([projectId, worktreeId, chatId]),
            running,
          ),
      );
    }
    this.stopWatchingBackgroundWork = options.hosts.backgroundWork?.subscribe(
      () => {
        this.keepAwake('chat', 'background-work', this.backgroundWorkHeld());
        if (!this.active()) this.scheduleIdle();
      },
    );
  }

  private keepAwake(
    kind: 'chat' | 'delegation',
    id: string,
    working: boolean,
  ): void {
    const { wakeLock } = this.options;
    const [key, reason] = wakeLockHolder(kind, id);
    if (!wakeLock || working === this.awakeFor.has(key)) return;
    if (!working) {
      this.awakeFor.delete(key);
      wakeLock.release(key);
    } else if (!this.closed) {
      this.awakeFor.add(key);
      wakeLock.acquire(key, reason);
    }
  }

  private placeOf(
    scope: AgentTurnPlace['scope'],
    harness: string,
    cwdRootId: string | undefined,
  ): AgentTurnPlace {
    const { resolveCwd } = this.options.hosts;
    return {
      scope,
      registry: harness === 'codex' ? 'codex_app_server' : 'claude_cli',
      folder: async () =>
        (cwdRootId !== undefined &&
          (await resolveCwd?.(scope, cwdRootId).catch(() => null))) ||
        null,
    };
  }

  refusedPosts(): number {
    return this.refused;
  }

  serving(): boolean {
    return this.host !== null;
  }

  private admit(
    params: WorkerAgentTurnRunParams,
    facts: HostedClaudeFacts | undefined,
    useIsolatedProjection: boolean,
  ): Extract<TurnLaunchResolution, { ok: true }> {
    const references = this.options.references ?? NO_TURN_LAUNCH_REFERENCES;
    const isolated = useIsolatedProjection && facts?.isolatedCapabilities;
    if (useIsolatedProjection && !isolated) throw launchCapabilityUnavailable();
    const resolution = resolveTurnLaunchReferences(
      params,
      isolated
        ? {
            ...references,
            readClaudeCapabilities: (): ClaudeTurnCapabilities => isolated,
          }
        : references,
      isNativeClaudeModel,
    );
    let launch: WorkerAgentTurnLaunch;
    if (resolution.ok) launch = resolution.launch;
    else if (resolution.refusal !== 'capability_unavailable')
      throw agentRunLaunchUnavailableError();
    else if (!params.launch || params.launch.claude)
      throw launchCapabilityUnavailable();
    else launch = params.launch;
    if (claudeWorkerAccountProxyRoute(launch) !== null)
      throw agentRunLaunchUnavailableError();
    if (!resolution.ok || !isOtherAgentTurn(params.providerId, launch)) {
      const refusal = hostedClaudeRefusal(
        params,
        launch,
        facts,
        this.options.claudeHarness === true,
      );
      if (refusal !== null || !resolution.ok)
        throw new CanopyOperationError(
          agentRunLaunchUnavailableError().payload,
          refusal ?? 'capability_unavailable',
        );
      return resolution;
    }
    return resolution;
  }

  servable(params: WorkerAgentTurnRunParams): boolean {
    if (params.providerId === 'claude' || params.launch?.claude)
      return (
        this.options.claudeHarness === true && isPluginFreeClaudeTurn(params)
      );
    return canServeLegacyDaemonTurn(params, executionHarness);
  }

  private async claudeFactsFor(
    params: WorkerAgentTurnRunParams,
  ): Promise<HostedClaudeFacts | undefined> {
    const { launch } = params;
    const read = this.options.claudeFacts;
    if (!read || !launch || isOtherAgentTurn(params.providerId, launch))
      return undefined;
    return read(params, launch).catch(() => undefined);
  }

  control(
    params: WorkerAgentTurnControlParams,
    signal?: AbortSignal,
    markDispatched?: () => void,
  ): Promise<WorkerAgentTurnControlResult> {
    const { turnRunId, control } = params;
    if (signal?.aborted) return Promise.reject(canopyCancelledError());
    const turn = this.running.get(turnRunId);
    if (!turn || turn.terminal || turn.revoked || turn.phase !== 'consumed')
      return Promise.reject(turnRunNotFoundError());
    if (control.kind === 'stop' || control.kind === 'interrupt') {
      if (
        control.kind === 'stop' &&
        (control.userMessageId !== turn.turnId || control.fence !== undefined)
      )
        return Promise.resolve({ kind: 'stop', outcome: 'turn_not_active' });
      turn.revoked = true;
      this.retireParent(turn, turnRunId);
      if (
        !this.post(turn.host, {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.cancel',
          turnRunId,
        })
      ) {
        turn.resolve(lostResult(turn, turnRunId));
        return Promise.reject(
          canopyUnavailableError(CONTROL_UNANSWERED, KEYED),
        );
      }
      markDispatched?.();
      this.expectEnd(turn);
      return Promise.resolve(
        control.kind === 'interrupt'
          ? { kind: 'interrupt' }
          : { kind: 'stop', outcome: 'stop_requested' },
      );
    }
    if (control.kind === 'approvalMode') {
      if (!turn.accepted) return Promise.reject(steeringUnavailableError());
      if (
        control.authorityRevision < turn.approvalRevision ||
        (control.authorityRevision === turn.approvalRevision &&
          approvalModeRank(control.mode) > approvalModeRank(turn.approvalMode))
      )
        return Promise.reject(controlRevisionStaleError());
      if (turn.approvalMode === 'full-access' && control.mode !== 'full-access')
        this.retireParent(turn, turnRunId);
      turn.approvalRevision = control.authorityRevision;
      turn.approvalMode = control.mode;
      turn.approvalChanges += 1;
      turn.unconfirmedModes.set(control.mode, turn.approvalChanges);
    }
    const change = turn.approvalChanges;
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const entry = {
        host: turn.host,
        turnRunId,
        settle: (reply: ControlReply | null, lost = false): void => {
          if (
            reply &&
            (reply.kind !== 'turn.control.result' ||
              ('result' in reply && reply.result.kind !== control.kind))
          )
            return;
          if (!this.controls.delete(requestId)) return;
          clearTimeout(timer);
          const answer = reply && 'result' in reply ? reply.result : null;
          const taken = answer?.kind === 'withdraw' ? answer.withdrawal : null;
          if (lost) reject(turnRunNotFoundError());
          else if (
            control.kind === 'withdraw' &&
            (!reply || answer) &&
            (taken?.attemptId !== control.attemptId ||
              taken.kind === 'unconfirmed')
          ) {
            const { attemptId } = control;
            const withdrawal = { kind: 'unconfirmed', attemptId } as const;
            resolve({
              kind: 'withdraw',
              withdrawal: { ...withdrawal, reason: CONTROL_UNANSWERED },
            });
          } else if (!reply)
            reject(canopyUnavailableError(CONTROL_UNANSWERED, KEYED));
          else if (
            control.kind === 'approvalMode' &&
            answer?.kind === 'approvalMode' &&
            answer.mode !== control.mode
          )
            reject(steeringUnavailableError());
          else if ('result' in reply) {
            if (control.kind === 'approvalMode')
              confirmApprovalMode(turn, control.mode, change);
            resolve(reply.result);
          } else if (reply.error === 'invalid_answers')
            reject(
              canopyInvalidArgumentError(DAEMON_AGENT_QUESTION_ANSWERS_MESSAGE),
            );
          else if (reply.error === 'unavailable')
            reject(steeringUnavailableError());
          else reject(turnRunNotFoundError());
        },
      };
      this.controls.set(requestId, entry);
      const timer = setTimeout(
        () => entry.settle(null),
        this.options.controlTimeoutMs ?? DAEMON_AGENT_HOST_CONTROL_TIMEOUT_MS,
      );
      timer.unref?.();
      if (
        this.post(turn.host, {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.control',
          turnRunId,
          requestId,
          control,
        })
      )
        markDispatched?.();
      else
        entry.settle({
          kind: 'turn.control.result',
          turnRunId,
          requestId,
          error: 'run_not_found',
        });
    });
  }

  steer(
    params: WorkerAgentTurnSteerParams,
  ): Promise<WorkerAgentTurnSteerResult> {
    const { turnRunId, ...steer } = params;
    const turn = this.running.get(turnRunId);
    if (!turn || turn.terminal || turn.revoked || turn.phase !== 'consumed')
      return Promise.reject(turnRunNotFoundError());
    const unknown = (
      code: 'steer-timeout' | 'host-restart' | 'transport-error',
    ): WorkerAgentTurnSteerResult => {
      const failure = chatInputDeliveryFailure(code);
      const { attemptId } = steer;
      return { kind: 'unknown', attemptId, reason: failure.summary, failure };
    };
    const fits = (r: WorkerAgentTurnSteerResult): boolean =>
      r.attemptId === steer.attemptId &&
      (r.kind === 'accepted' ||
        (r.kind === 'rejected'
          ? !!r.refusal &&
            !r.failure &&
            r.reason ===
              fixedSteerRefusalReason(r.refusal, r.reason, r.fallback)
          : r.kind === 'unknown' &&
            !!r.failure &&
            !r.refusal &&
            !r.fallback &&
            r.reason === r.failure.summary));
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const entry = {
        host: turn.host,
        turnRunId,
        settle: (reply: ControlReply | null, lost = false): void => {
          if (reply && reply.kind !== 'turn.steer.result') return;
          if (!this.controls.delete(requestId)) return;
          clearTimeout(timer);
          if (!reply) resolve(unknown(lost ? 'host-restart' : 'steer-timeout'));
          else if ('result' in reply)
            resolve(
              fits(reply.result) ? reply.result : unknown('transport-error'),
            );
          else if (reply.error === 'generation_stale')
            reject(steeringGenerationStaleError());
          else if (reply.error === 'unavailable')
            reject(steeringUnavailableError());
          else reject(turnRunNotFoundError());
        },
      };
      this.controls.set(requestId, entry);
      const timer = setTimeout(
        () => entry.settle(null),
        this.options.controlTimeoutMs ?? DAEMON_AGENT_HOST_CONTROL_TIMEOUT_MS,
      );
      timer.unref?.();
      const message = { protocol: DAEMON_AGENT_HOST_PROTOCOL, turnRunId };
      if (
        !this.post(turn.host, {
          ...message,
          kind: 'turn.steer',
          requestId,
          steer,
        })
      )
        entry.settle({
          kind: 'turn.steer.result',
          turnRunId,
          requestId,
          error: 'run_not_found',
        });
    });
  }

  async run(
    input: WorkerAgentTurnRunParams,
    signal: AbortSignal,
    sink: TurnEventSink,
  ): Promise<WorkerAgentTurnRunResult> {
    const { result } = await this.start(input, signal, sink, (turn) => {
      void this.consume(turn, input);
    });
    return result;
  }

  async bind(
    input: WorkerAgentTurnRunParams,
    attempt: DaemonAgentTurnAttempt,
    signal: AbortSignal,
    sink: TurnEventSink,
  ): Promise<DaemonAgentTurnBinding> {
    let ready!: (prepared: boolean) => void;
    const prepared = new Promise<boolean>((resolve) => {
      ready = resolve;
    });
    const { turn, result } = await this.start(
      input,
      signal,
      sink,
      () => ready(true),
      attempt,
    );
    let refusal: string | undefined;
    void result.then((ended) => {
      if (ended.status === 'failed') refusal = ended.error.message;
      ready(false);
    });
    if (!turn || !(await prepared))
      throw canopyCapabilityUnavailableError(
        refusal ?? 'The agent host refused the turn.',
      );
    return {
      consume: () => this.consume(turn, input, attempt),
      revoke: (cause) => this.revoke(turn, input.turnRunId, cause),
      result,
    };
  }

  private expectEnd(turn: RunningTurn): void {
    if (turn.phase !== 'consumed' || turn.endTimer) return;
    turn.endTimer = setTimeout(
      () => {
        turn.overdueAt = performance.now();
        if (turn.gaveUp || turn.settleConsume) void this.endUnanswered(turn);
        else this.retireSilent(turn.host);
      },
      this.options.endTimeoutMs ??
        (turn.gaveUp
          ? DAEMON_AGENT_GIVEN_UP_END_TIMEOUT_MS
          : DAEMON_AGENT_HOST_END_TIMEOUT_MS),
    );
    turn.endTimer.unref?.();
  }

  private async endUnanswered(turn: RunningTurn): Promise<void> {
    const turnRunId = turn.params?.turnRunId;
    if (turn.ending || turnRunId === undefined) return;
    turn.gaveUp = true;
    turn.ending = true;
    this.records.refuseStarts(turnRunId);
    await this.agentGone(turn, true);
    if (
      !turn.hostExited &&
      [turn.params?.providerId, turn.params?.launch?.executionHarness].includes(
        'codex',
      )
    )
      turn.mayStillRun = true;
    turn.gone = true;
    turn.settleConsume?.('outcome_unknown');
    turn.ending = undefined;
    setImmediate(() => {
      if (this.running.get(turnRunId) !== turn || turn.ending) return;
      this.retireSilent(turn.host);
      if (this.host !== turn.host && !turn.hostExited) return;
      if (!turn.heldEnd) {
        turn.heldEnd = {
          turnRunId,
          sequence: turn.next,
          kind: 'terminal',
          outcome: 'failed',
        };
        turn.next += 1;
      }
      this.deliver(turn, turn.heldEnd);
      turn.resolve(lostResult(turn, turnRunId));
    });
  }

  private retireSilent(host: ExecutionHostProcess): void {
    const runs = [
      ...[...this.running.entries()].map(([, turn]) => turn),
      ...this.subagents.values(),
    ].filter((run) => run.host === host);
    const overdue = runs.flatMap(({ overdueAt }) => overdueAt ?? []);
    if (
      this.host !== host ||
      runs.length === 0 ||
      overdue.length < runs.length ||
      [...this.helpers.values(), ...this.codexForks.values()].some(
        (entry) => entry.host === host,
      )
    )
      return;
    if (this.keptWorkHeld()) {
      const left =
        Math.min(...overdue) +
        (this.options.keptWorkGraceMs ?? DAEMON_AGENT_HOST_KEPT_WORK_GRACE_MS) -
        performance.now();
      if (left > 0) {
        this.cancelKeptGrace();
        this.keptGrace = setTimeout(() => this.retireSilent(host), left);
        this.keptGrace.unref?.();
        return;
      }
      daemonClaudeKeptSessions().endKept('host-restart');
    }
    this.retire(host, false);
  }

  private revoke(
    turn: RunningTurn,
    turnRunId: string,
    cause?: 'sign_in_lost',
  ): { consumed: boolean } {
    const consumed = turn.phase === 'consumed';
    if (this.running.get(turnRunId) === turn && !turn.revoked) {
      turn.revoked = true;
      this.retireParent(turn, turnRunId);
      if (!consumed) {
        turn.phase = 'revoked';
        turn.revokeTimer = setTimeout(
          () => turn.resolve(lostResult(turn, turnRunId)),
          this.options.bindTimeoutMs ?? DAEMON_AGENT_HOST_SERVE_TIMEOUT_MS,
        );
        turn.revokeTimer.unref?.();
      }
      const starting =
        cause !== undefined && consumed && !turn.accepted && !turn.gaveUp;
      if (starting) {
        turn.signInLost = true;
        this.records.refuseStarts(turnRunId);
      }
      if (
        !this.post(turn.host, {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          turnRunId,
          ...(starting
            ? { kind: 'turn.cancel', whenStopped: true }
            : { kind: 'turn.revoke' }),
        }) &&
        !consumed
      )
        turn.resolve(lostResult(turn, turnRunId));
      this.expectEnd(turn);
    }
    return { consumed };
  }

  private consume(
    turn: RunningTurn,
    params: WorkerAgentTurnRunParams,
    attempt?: DaemonAgentTurnAttempt,
  ): Promise<DaemonAgentTurnConsumeOutcome> {
    const key = attempt && `${attempt.attemptRef}#${attempt.generation}`;
    if (
      turn.phase !== 'ready' ||
      this.running.get(params.turnRunId) !== turn ||
      (key !== undefined && this.granted.has(key))
    )
      return Promise.resolve('refused');
    turn.phase = 'consumed';
    if (key !== undefined) {
      this.granted.add(key);
      for (const old of this.granted)
        if (this.granted.size > 4_096) this.granted.delete(old);
    }
    return new Promise((resolve) => {
      const giveUp = (): void => {
        turn.gaveUp = true;
        this.records.refuseStarts(params.turnRunId);
        this.retireParent(turn, params.turnRunId);
        this.post(turn.host, {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.cancel',
          turnRunId: params.turnRunId,
          whenStopped: true,
        });
        this.expectEnd(turn);
      };
      let timer = setTimeout(
        giveUp,
        this.options.bindTimeoutMs ?? DAEMON_AGENT_HOST_SERVE_TIMEOUT_MS,
      );
      timer.unref?.();
      turn.onStarting = (): void => {
        clearTimeout(timer);
        if (turn.gaveUp) return;
        timer = setTimeout(
          giveUp,
          this.options.startTimeoutMs ?? DAEMON_AGENT_START_TIMEOUT_MS,
        );
        timer.unref?.();
      };
      turn.settleConsume = (outcome): void => {
        clearTimeout(timer);
        turn.settleConsume = undefined;
        turn.onStarting = undefined;
        resolve(outcome);
      };
      if (
        !this.post(turn.host, {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.consume',
          turnRunId: params.turnRunId,
          generation: attempt?.generation ?? 0,
        })
      )
        turn.resolve(lostResult(turn, params.turnRunId));
    });
  }

  private async agentGone(
    turn: RunningTurn,
    unanswered = false,
  ): Promise<void> {
    const { params } = turn;
    if (!params || this.closed) return;
    const { workspaceId, worktreeId, chatId } = params.scope;
    if (
      !unanswered &&
      this.options.claudeHarness === true &&
      daemonClaudeKeptSessions().keepsEarlierWork(
        { projectId: workspaceId, worktreeId, chatId },
        params.turnRunId,
      )
    )
      return;
    let left: string | undefined;
    try {
      const programs = await this.records.endIn(
        { workspaceId, worktreeId, folder: null },
        (use) =>
          use.workspaceId === workspaceId &&
          use.worktreeId === worktreeId &&
          use.chatId === chatId,
      );
      if (programs.length > 0) left = programs.join(', ');
    } catch (error) {
      left = error instanceof Error ? error.message : 'unknown';
    }
    if (turn.hostExited) return this.agentGoneWithHost(turn);
    if (left === undefined || this.closed) return;
    turn.mayStillRun = true;
    process.stderr.write(
      `The turn ${params.turnRunId} was given up, but its agent may still be running: ${left}.\n`,
    );
  }

  private async agentGoneWithHost(turn: RunningTurn): Promise<void> {
    if (!turn.params) return;
    try {
      await this.cleanup.wait();
      await this.records.check();
      turn.mayStillRun = this.records.mayStillRun(turn.params.scope);
    } catch {
      turn.mayStillRun = true;
    }
    if (turn.mayStillRun && !this.closed)
      process.stderr.write(
        `The turn ${turn.params.turnRunId} was given up, but its agent may still be running after its host ended.\n`,
      );
  }

  private async start(
    input: WorkerAgentTurnRunParams,
    signal: AbortSignal,
    sink: TurnEventSink,
    onReady: (turn: RunningTurn) => void,
    attempt?: DaemonAgentTurnAttempt,
  ): Promise<{
    turn?: RunningTurn;
    result: Promise<WorkerAgentTurnRunResult>;
  }> {
    const parsed = WorkerAgentTurnRunParamsSchema.safeParse(input);
    if (!parsed.success) throw agentRunLaunchUnavailableError();
    const params = parsed.data;
    const initial = await this.claudeFactsFor(params);
    const isolated = initial?.isolatedCapabilities;
    const project =
      !!attempt && !!isolated && !!params.launch && !params.launch.claude;
    if (project && isolated && params.launch) {
      params.launch.claude = {
        preferencesRevision: isolated.preferencesRevision,
        pluginDefaultsRevision: isolated.pluginDefaultsRevision,
        pluginSelection: null,
        modAdmissionRevision: null,
        mcp: 'none',
        fingerprint: createHash('sha256')
          .update(JSON.stringify(isolated.plugins))
          .digest('hex'),
      };
    }
    const resolution = this.admit(params, initial, project);
    if (!this.servable(params)) throw agentRunLaunchUnavailableError();
    if (this.closed || !(await this.cleanup.wait()))
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    await this.records.admit(
      this.placeOf(params.scope, params.providerId, params.launch?.cwdRootId),
    );
    if (!this.servable(params) || !this.running.available(params))
      throw agentRunLaunchUnavailableError();
    this.cancelIdle();
    const host = await this.servingHost();
    const facts = await this.claudeFactsFor(params);
    if (this.closed || host !== this.host)
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    if (!this.servable(params) || !this.running.available(params)) {
      this.scheduleIdle();
      throw agentRunLaunchUnavailableError();
    }
    if (signal.aborted) {
      this.scheduleIdle();
      return {
        result: Promise.resolve({
          turnRunId: params.turnRunId,
          eventCount: 0,
          status: 'cancelled',
        }),
      };
    }
    let effects: RunningTurn['effects'];
    try {
      this.admit(params, facts, project);
      if (reportsTurnFailure(params.providerId, params.scope))
        effects = this.options.sessionEvents?.admit(
          {
            ...params.scope,
            turnRunId: params.turnRunId,
          },
          params.turnId,
        );
    } catch (error) {
      this.scheduleIdle();
      throw error;
    }
    let resolve!: (result: WorkerAgentTurnRunResult) => void;
    const done = new Promise<WorkerAgentTurnRunResult>((settle) => {
      resolve = settle;
    });
    const turn: RunningTurn = {
      turnId: params.turnId,
      approvalRevision: resolution.launch.approval.policyRevision,
      approvalMode: resolution.launch.approval.mode,
      confirmedMode: resolution.launch.approval.mode,
      confirmedChange: 0,
      unconfirmedModes: new Map(),
      approvalChanges: 0,
      ...(effects && { effects }),
      host,
      sink,
      phase: 'posted',
      revoked: false,
      parentTools: new AbortController(),
      accepted: false,
      onReady: () => {
        clearTimeout(readyTimer);
        readyTimer = setTimeout(expire, bindTimeoutMs);
        readyTimer.unref?.();
        onReady(turn);
      },
      resolve: (result) => {
        if (this.running.get(params.turnRunId) !== turn) return;
        clearTimeout(readyTimer);
        clearTimeout(turn.revokeTimer);
        clearTimeout(turn.endTimer);
        if ((turn.gaveUp || turn.signInLost) && !turn.gone) {
          if (turn.ending) return;
          turn.ending = true;
          void this.agentGone(turn).then(() => {
            turn.gone = true;
            turn.settleConsume?.('outcome_unknown');
            setImmediate(() => {
              if (turn.heldEnd) this.deliver(turn, turn.heldEnd);
              turn.resolve(result);
            });
          });
          return;
        }
        turn.settleConsume?.('outcome_unknown');
        signal.removeEventListener('abort', onAbort);
        this.running.release(params.turnRunId, turn);
        effects?.release();
        const outcome =
          turn.mayStillRun && !turn.accepted
            ? lostResult(turn, params.turnRunId, AGENT_START_MAY_STILL_RUN)
            : result;
        void turn.delivered.then(
          () => resolve(outcome),
          () => resolve(outcome),
        );
        this.retireParent(turn, params.turnRunId);
        this.scheduleIdle();
      },
      next: 0,
      terminal: false,
      delivered: Promise.resolve(),
      params,
    };
    const onAbort = (): void => {
      this.retireParent(turn, params.turnRunId);
      const cancel: DaemonAgentHostTurnCancelRequest = {
        protocol: DAEMON_AGENT_HOST_PROTOCOL,
        kind: 'turn.cancel',
        turnRunId: params.turnRunId,
      };
      this.post(host, cancel);
      this.expectEnd(turn);
    };
    const expire = (): void => {
      if (turn.phase === 'ready') this.revoke(turn, params.turnRunId);
      if (turn.phase !== 'posted') return;
      turn.phase = 'revoked';
      this.post(host, {
        protocol: DAEMON_AGENT_HOST_PROTOCOL,
        kind: 'turn.revoke',
        turnRunId: params.turnRunId,
      });
      turn.resolve(lostResult(turn, params.turnRunId));
    };
    const bindTimeoutMs =
      this.options.bindTimeoutMs ?? DAEMON_AGENT_HOST_SERVE_TIMEOUT_MS;
    let readyTimer = setTimeout(expire, bindTimeoutMs);
    readyTimer.unref?.();
    this.running.admit(params, turn);
    signal.addEventListener('abort', onAbort, { once: true });
    const request: DaemonAgentHostTurnRunRequest = {
      protocol: DAEMON_AGENT_HOST_PROTOCOL,
      kind: 'turn.run',
      turnRunId: params.turnRunId,
      params,
      session: resolution.session,
      ...(attempt && { attempt }),
      confirmsConsume: true,
    };
    if (!this.post(host, request))
      turn.resolve(lostResult(turn, params.turnRunId));
    return { turn, result: done };
  }

  async runSubagent(
    params: WorkerAgentSubagentRunParams,
    signal: AbortSignal,
  ): Promise<WorkerAgentSubagentRunResult> {
    const resolution = resolveSubagentLaunchReferences(
      params,
      this.options.references ?? NO_TURN_LAUNCH_REFERENCES,
    );
    if (!resolution.ok) throw agentRunLaunchUnavailableError();
    if (this.closed || !(await this.cleanup.wait()))
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    await this.records.admit(
      this.placeOf(params.scope, params.harnessId, params.launch?.cwdRootId),
    );
    const { subagentRunId } = params;
    if (this.subagents.has(subagentRunId))
      throw agentRunLaunchUnavailableError();
    this.cancelIdle();
    const host = await this.servingHost();
    if (this.closed || host !== this.host)
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    if (
      this.subagents.has(subagentRunId) ||
      (!signal.aborted &&
        !resolveSubagentLaunchReferences(
          params,
          this.options.references ?? NO_TURN_LAUNCH_REFERENCES,
        ).ok)
    ) {
      this.scheduleIdle();
      throw agentRunLaunchUnavailableError();
    }
    if (signal.aborted) {
      this.scheduleIdle();
      return { subagentRunId, status: 'cancelled' };
    }
    return new Promise<WorkerAgentSubagentRunResult>((resolve) => {
      let endTimer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => {
        const cancel: DaemonAgentHostSubagentCancelRequest = {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'subagent.cancel',
          subagentRunId,
        };
        this.post(host, cancel);
        endTimer = setTimeout(() => {
          const entry = this.subagents.get(subagentRunId);
          if (!entry) return;
          entry.overdueAt = performance.now();
          this.retireSilent(host);
        }, this.options.endTimeoutMs ?? DAEMON_AGENT_HOST_END_TIMEOUT_MS);
        endTimer.unref?.();
      };
      this.subagents.set(subagentRunId, {
        host,
        settle: (result) => {
          clearTimeout(endTimer);
          signal.removeEventListener('abort', onAbort);
          this.subagents.delete(subagentRunId);
          this.keepAwake('delegation', subagentRunId, false);
          resolve(result);
          this.scheduleIdle();
        },
      });
      this.keepAwake('delegation', subagentRunId, true);
      signal.addEventListener('abort', onAbort, { once: true });
      const request: DaemonAgentHostSubagentRunRequest = {
        protocol: DAEMON_AGENT_HOST_PROTOCOL,
        kind: 'subagent.run',
        subagentRunId,
        params,
      };
      if (!this.post(host, request))
        this.subagents
          .get(subagentRunId)
          ?.settle(lostSubagentResult(subagentRunId));
    });
  }

  async runHelper(
    helperRunId: string,
    helper: DaemonAgentHelperInput,
    signal: AbortSignal,
    beforeDispatch?: ConnectorReadDispatchGuard,
  ): Promise<DaemonAgentHelperResult> {
    if (this.closed || !(await this.cleanup.wait()))
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    if (this.helpers.has(helperRunId)) throw agentRunLaunchUnavailableError();
    const request: DaemonAgentHostHelperRunRequest = {
      protocol: DAEMON_AGENT_HOST_PROTOCOL,
      kind: 'helper.run',
      helperRunId,
      helper,
    };
    if (parseDaemonAgentHostServingMessage(request) === null)
      return LOST_HELPER_RESULT;
    const slot = await this.helperSlot(signal);
    if (slot === 'cancelled') return { status: 'cancelled', usage: {} };
    if (slot === 'closed')
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    try {
      return await this.runHelperInSlot(
        helperRunId,
        request,
        signal,
        beforeDispatch,
      );
    } finally {
      this.releaseHelperSlot();
    }
  }

  private helperSlot(
    signal: AbortSignal,
  ): Promise<'granted' | 'cancelled' | 'closed'> {
    if (this.closed) return Promise.resolve('closed');
    if (signal.aborted) return Promise.resolve('cancelled');
    if (this.helperSlots < DAEMON_AGENT_HOST_MAX_HELPERS) {
      this.helperSlots += 1;
      return Promise.resolve('granted');
    }
    return new Promise((resolve) => {
      const waiter = (granted: boolean): void => {
        signal.removeEventListener('abort', onAbort);
        if (granted) this.helperSlots += 1;
        resolve(granted ? 'granted' : 'closed');
      };
      const onAbort = (): void => {
        const index = this.helperWaiters.indexOf(waiter);
        if (index >= 0) this.helperWaiters.splice(index, 1);
        resolve('cancelled');
      };
      this.helperWaiters.push(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async codexAccountModels(
    signal?: AbortSignal,
  ): Promise<ReadonlySet<string> | null> {
    this.cancelIdle();
    try {
      await this.servingHost();
      return (await this.options.hosts.codexAccountModels?.(signal)) ?? null;
    } finally {
      this.scheduleIdle();
    }
  }

  private releaseHelperSlot(): void {
    this.helperSlots -= 1;
    this.helperWaiters.shift()?.(true);
  }

  private async runHelperInSlot(
    helperRunId: string,
    request: DaemonAgentHostHelperRunRequest,
    signal: AbortSignal,
    beforeDispatch?: ConnectorReadDispatchGuard,
  ): Promise<DaemonAgentHelperResult> {
    this.cancelIdle();
    const host = await this.servingHost();
    if (this.closed || host !== this.host)
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    if (this.helpers.has(helperRunId)) {
      this.scheduleIdle();
      throw agentRunLaunchUnavailableError();
    }
    if (signal.aborted) {
      this.scheduleIdle();
      return { status: 'cancelled', usage: {} };
    }
    let checkAtPost: (() => void) | undefined;
    if (beforeDispatch !== undefined) {
      try {
        checkAtPost = await beforeDispatch();
      } catch (error) {
        this.scheduleIdle();
        throw error;
      }
      if (this.closed || host !== this.host)
        throw canopyCapabilityUnavailableError(
          'The agent host is unavailable.',
        );
      if (this.helpers.has(helperRunId)) {
        this.scheduleIdle();
        throw agentRunLaunchUnavailableError();
      }
      if (signal.aborted) {
        this.scheduleIdle();
        return { status: 'cancelled', usage: {} };
      }
    }
    if (request.helper.connectorRead && !checkAtPost) {
      this.scheduleIdle();
      throw new HelperConnectorReadRouteError();
    }
    return new Promise<DaemonAgentHelperResult>((resolve, reject) => {
      let grace: ReturnType<typeof setTimeout> | null = null;
      const onAbort = (): void => {
        const cancel: DaemonAgentHostHelperCancelRequest = {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'helper.cancel',
          helperRunId,
        };
        this.post(host, cancel);
        grace = setTimeout(() => {
          grace = null;
          const entry = this.helpers.get(helperRunId);
          if (entry?.host === host)
            entry.settle({ status: 'cancelled', usage: {} });
        }, this.options.helperCancelGraceMs ?? DAEMON_AGENT_HOST_HELPER_CANCEL_GRACE_MS);
        grace.unref?.();
      };
      const release = (): void => {
        signal.removeEventListener('abort', onAbort);
        if (grace !== null) clearTimeout(grace);
        this.helpers.delete(helperRunId);
        this.scheduleIdle();
      };
      this.helpers.set(helperRunId, {
        host,
        settle: (result) => {
          release();
          resolve(result);
        },
      });
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        checkAtPost?.();
      } catch (error) {
        release();
        reject(
          error instanceof Error ? error : new HelperConnectorReadRouteError(),
        );
        return;
      }
      if (!this.post(host, request))
        this.helpers.get(helperRunId)?.settle(LOST_HELPER_RESULT);
    });
  }

  async forkCodexThread(fork: DaemonAgentCodexThreadFork): Promise<string> {
    if (this.closed || !(await this.cleanup.wait()))
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    const forkId = randomUUID();
    const request: DaemonAgentHostCodexThreadForkRequest = {
      protocol: DAEMON_AGENT_HOST_PROTOCOL,
      kind: 'codexThread.fork',
      forkId,
      fork,
    };
    if (parseDaemonAgentHostServingMessage(request) === null)
      throw canopyInvalidArgumentError('The Codex thread fork is invalid.');
    this.cancelIdle();
    const host = await this.servingHost();
    if (this.closed || host !== this.host)
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    const result = await new Promise<DaemonAgentCodexThreadForkResult>(
      (resolve) => {
        this.codexForks.set(forkId, {
          host,
          settle: (settled) => {
            this.codexForks.delete(forkId);
            this.scheduleIdle();
            resolve(settled);
          },
        });
        if (!this.post(host, request))
          this.codexForks.get(forkId)?.settle(LOST_CODEX_FORK_RESULT);
      },
    );
    if (result.status === 'completed') return result.threadId;
    const error = new Error('Codex could not fork the thread.');
    error.name = result.errorName ?? error.name;
    throw error;
  }

  private async turnsIn(
    worktree: DaemonAgentWorktree,
  ): Promise<DaemonAgentChat[]> {
    const turns = await Promise.all(
      [...this.running.entries()].map(async ([, { params }]) => {
        if (!params) return [];
        const { scope, providerId, launch } = params;
        const folder = await this.placeOf(
          scope,
          providerId,
          launch?.cwdRootId,
        ).folder();
        return agentPlacedIn(worktree, { ...scope, folder })
          ? [chatOfScope(scope)]
          : [];
      }),
    );
    return turns.flat();
  }

  async closeWorktree({
    worktree,
    stopsWork,
    stopTurns,
  }: DaemonWorktreeClosingRequest): Promise<DaemonWorktreeClosing> {
    const release = this.records.closeWorktree(worktree);
    let closed = false;
    try {
      const isOwn = (chat: DaemonAgentChat): boolean =>
        chat.projectId === worktree.workspaceId &&
        chat.worktreeId === worktree.worktreeId;
      const ownWorkRefuses =
        !stopsWork && !isBotProjectId(worktree.workspaceId);
      if (
        ownWorkRefuses &&
        readDaemonChatCodexBackgroundWork({
          projectId: worktree.workspaceId,
          worktreeId: worktree.worktreeId,
        }).length > 0
      )
        return { state: 'working' };
      if (
        !stopsWork &&
        this.records
          .worksIn(worktree)
          .some((use) => ownWorkRefuses || !isOwn(chatOfScope(use)))
      )
        return { state: 'working' };
      const others = (await this.turnsIn(worktree)).filter(
        (chat) => !isOwn(chat),
      );
      if (others.length > 0) {
        if (!stopsWork) return { state: 'working' };
        const byWorktree = new Map<
          string,
          { scope: DaemonAgentChat; chatIds: Set<string> }
        >();
        for (const chat of others) {
          const key = JSON.stringify([chat.projectId, chat.worktreeId]);
          const { chatIds } = byWorktree.get(key) ?? {
            chatIds: new Set<string>(),
          };
          byWorktree.set(key, {
            scope: chat,
            chatIds: chatIds.add(chat.chatId),
          });
        }
        await Promise.all(
          [...byWorktree.values()].map(({ scope, chatIds }) =>
            stopTurns(scope, chatIds),
          ),
        );
        if ((await this.turnsIn(worktree)).some((chat) => !isOwn(chat)))
          return { state: 'working' };
      }
      const here = new Set(
        this.records.usesIn(worktree).map((use) => keyOfChat(chatOfScope(use))),
      );
      const ended = new Set<string>();
      let stillWorks = false;
      await endDaemonAgentSessions((chat, working) => {
        if (!isOwn(chat) && !here.has(keyOfChat(chat))) return false;
        if (working && !stopsWork) {
          stillWorks ||= ownWorkRefuses || !isOwn(chat);
          return false;
        }
        ended.add(keyOfChat(chat));
        return true;
      });
      if (stillWorks) return { state: 'working' };
      const programs = await this.records.endIn(
        worktree,
        (use) => stopsWork || ended.has(keyOfChat(chatOfScope(use))),
      );
      if (programs.length > 0) return { state: 'left', programs };
      closed = true;
      return { state: 'closed', release };
    } finally {
      if (!closed) release();
    }
  }

  close(): void {
    this.closed = true;
    this.stopWatchingBackgroundWork?.();
    this.stopWatchingKeptSessions?.();
    this.stopWatchingRunningWork?.();
    for (const key of this.awakeFor) this.options.wakeLock?.release(key);
    this.awakeFor.clear();
    this.cancelIdle();
    this.cancelKeptGrace();
    for (const waiter of this.helperWaiters.splice(0)) waiter(false);
    const host = this.host;
    if (host && !host.kill()) host.once('spawn', () => host.kill());
  }

  private lastWords(host: ExecutionHostProcess, message: unknown): void {
    const reply = parseDaemonAgentHostServingReply(message);
    if (reply?.kind === 'turn.event' || reply?.kind === 'turn.result')
      this.answer(host, reply);
  }

  private deliver(turn: RunningTurn, event: WorkerAgentTurnEvent): void {
    const delivered = turn.delivered.then(() => turn.sink(event));
    turn.delivered = delivered;
    this.delivering.add(delivered);
    const done = (): void => {
      this.delivering.delete(delivered);
    };
    void delivered.then(done, done);
  }

  async allDelivered(limitMs: number, signal: AbortSignal): Promise<void> {
    if (this.delivering.size === 0) return;
    const limit = stopWaitLimit(limitMs, signal);
    let expired = false;
    void limit.over.then(() => {
      expired = true;
    });
    while (this.delivering.size > 0 && !expired)
      await Promise.race([Promise.allSettled(this.delivering), limit.over]);
    limit.clear();
  }

  private post(host: ExecutionHostProcess, message: unknown): boolean {
    try {
      host.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }

  private retire(host: ExecutionHostProcess, exited: boolean): void {
    if (this.host !== host) return;
    this.cancelIdle();
    this.cancelKeptGrace();
    if (!this.closed) {
      this.cleanup.afterExit(
        exited
          ? Promise.resolve()
          : new Promise<void>((resolve) => host.once('exit', () => resolve())),
      );
    }
    this.host = null;
    this.ready = null;
    if (!exited && !host.kill()) host.once('spawn', () => host.kill());
  }

  private servingHost(): Promise<ExecutionHostProcess> {
    if (this.closed || !this.cleanup.confirmed())
      return Promise.reject(
        canopyCapabilityUnavailableError('The agent host is unavailable.'),
      );
    if (this.ready) return this.ready;
    const ready = new Promise<ExecutionHostProcess>((resolve, reject) => {
      let host: ExecutionHostProcess;
      const processes = this.records.host();
      try {
        const result = agentHostEnvironment(
          this.options.environment(),
          this.options.os,
        );
        if (!result.ok)
          return reject(
            canopyCapabilityUnavailableError('The agent host did not start.'),
          );
        host = this.options.hosts.launch({
          env: result.env,
          serviceName: 'Agent host',
          processes,
        });
      } catch {
        reject(
          canopyCapabilityUnavailableError('The agent host did not start.'),
        );
        return;
      }
      this.host = host;
      let serving = false;
      const timer = setTimeout(() => {
        if (serving) return;
        this.retire(host, false);
        reject(
          canopyCapabilityUnavailableError('The agent host did not start.'),
        );
      }, this.options.serveTimeoutMs ?? DAEMON_AGENT_HOST_SERVE_TIMEOUT_MS);
      timer.unref?.();
      host.on('message', (message) => {
        if (this.host !== host) return;
        if (this.closed) {
          this.lastWords(host, message);
          return;
        }
        const about: unknown = Reflect.get(Object(message), 'turnRunId');
        const over =
          typeof about === 'string' ? this.running.get(about) : undefined;
        if (over?.host === host && (over.ending || over.gone)) {
          this.refuse(host);
          return;
        }
        if (Reflect.get(Object(message), 'kind') === 'session.event') {
          const id: unknown = Reflect.get(Object(message), 'turnRunId');
          const turn =
            typeof id === 'string' ? this.running.get(id) : undefined;
          if (
            !serving ||
            turn?.host !== host ||
            turn.terminal ||
            !turn.effects?.receive(message)
          )
            this.refuse(host);
          return;
        }
        const reply = parseDaemonAgentHostServingReply(message);
        if (reply?.kind === 'serving' && !serving) {
          serving = true;
          clearTimeout(timer);
          resolve(host);
          return;
        }
        if (
          serving &&
          reply &&
          reply.kind !== 'serving' &&
          this.answer(host, reply)
        )
          return;
        this.refuse(host);
        const kind: unknown = Reflect.get(Object(message), 'kind');
        if (kind === 'turn.control.result' || kind === 'turn.steer.result')
          return;
        const named: unknown = Reflect.get(Object(message), 'turnRunId');
        const turn =
          typeof named === 'string' ? this.running.get(named) : undefined;
        if (serving && turn?.host === host && typeof named === 'string') {
          turn.terminal = true;
          const cancel: DaemonAgentHostTurnCancelRequest = {
            protocol: DAEMON_AGENT_HOST_PROTOCOL,
            kind: 'turn.cancel',
            turnRunId: named,
          };
          this.post(host, cancel);
          const terminalEvent: WorkerAgentTurnEvent = {
            turnRunId: named,
            sequence: turn.next,
            kind: 'terminal',
            outcome: 'failed',
          };
          turn.next += 1;
          if (turn.settleConsume) {
            turn.gaveUp = true;
            turn.heldEnd = terminalEvent;
          } else this.deliver(turn, terminalEvent);
          turn.resolve(
            lostResult(turn, named, DAEMON_AGENT_HOST_OUT_OF_ORDER_MESSAGE),
          );
        }
      });
      host.on('exit', () => {
        clearTimeout(timer);
        processes.ended();
        this.retire(host, true);
        if (!serving)
          reject(
            canopyCapabilityUnavailableError('The agent host did not start.'),
          );
        for (const [turnRunId, turn] of [...this.running.entries()]) {
          if (turn.host !== host) continue;
          turn.hostExited = true;
          if (turn.ending) continue;
          turn.terminal = true;
          const end = (): void => {
            const terminalEvent: WorkerAgentTurnEvent = {
              turnRunId,
              sequence: turn.next,
              kind: 'terminal',
              outcome: 'failed',
            };
            turn.next += 1;
            this.deliver(turn, terminalEvent);
            turn.resolve(lostResult(turn, turnRunId));
          };
          if (this.closed || !(turn.settleConsume || turn.gaveUp)) end();
          else {
            turn.ending = true;
            turn.gone = true;
            void this.agentGoneWithHost(turn).then(end, end);
          }
        }
        for (const [subagentRunId, entry] of [...this.subagents])
          if (entry.host === host)
            entry.settle(lostSubagentResult(subagentRunId));
        for (const entry of [...this.controls.values()])
          if (entry.host === host) entry.settle(null, true);
        for (const entry of [...this.helpers.values()])
          if (entry.host === host) entry.settle(LOST_HELPER_RESULT);
        for (const entry of [...this.codexForks.values()])
          if (entry.host === host) entry.settle(LOST_CODEX_FORK_RESULT);
      });
      const serve: DaemonAgentHostServeRequest = {
        protocol: DAEMON_AGENT_HOST_PROTOCOL,
        kind: 'serve',
      };
      this.post(host, serve);
    });
    this.ready = ready;
    ready.catch(() => {
      if (this.ready === ready) this.ready = null;
    });
    return ready;
  }

  private answer(
    host: ExecutionHostProcess,
    reply: Exclude<
      ReturnType<typeof parseDaemonAgentHostServingReply>,
      null | { kind: 'serving' }
    >,
  ): boolean {
    if (reply.kind === 'subagent.result') {
      const entry = this.subagents.get(reply.subagentRunId);
      if (entry?.host !== host) return false;
      entry.settle(reply.result);
      return true;
    }
    if (reply.kind === 'codexThread.fork.result') {
      const entry = this.codexForks.get(reply.forkId);
      if (entry?.host !== host) return false;
      entry.settle(reply.result);
      return true;
    }
    if (reply.kind === 'helper.result') {
      const entry = this.helpers.get(reply.helperRunId);
      if (entry?.host !== host) return false;
      entry.settle(reply.result);
      return true;
    }
    if (
      reply.kind === 'turn.tools.open' ||
      reply.kind === 'turn.tool.call' ||
      reply.kind === 'turn.tool.ack'
    )
      return this.parentTool(host, reply);
    if ('requestId' in reply) {
      const entry = this.controls.get(reply.requestId);
      if (entry?.host === host && entry.turnRunId === reply.turnRunId)
        entry.settle(reply);
      return this.host === host;
    }
    const turn = this.running.get(reply.turnRunId);
    if (turn?.host !== host) return false;
    if (reply.kind === 'turn.ready') {
      if (turn.phase !== 'posted' || turn.terminal) return false;
      turn.phase = 'ready';
      turn.onReady();
      return true;
    }
    if (reply.kind === 'turn.starting') {
      if (turn.phase !== 'consumed' || turn.terminal) return false;
      turn.onStarting?.();
      return true;
    }
    if (reply.kind === 'turn.revoked')
      return turn.revoked && reply.consumed === (turn.phase === 'consumed');
    if (reply.kind === 'turn.consume.refused') {
      if (turn.phase !== 'consumed' || !turn.settleConsume || turn.accepted)
        return false;
      turn.settleConsume('refused');
      if (turn.revoked) turn.phase = 'revoked';
      else {
        turn.phase = 'ready';
        this.revoke(turn, reply.turnRunId);
      }
      return true;
    }
    if (reply.kind === 'turn.result') {
      if (
        !(turn.terminal || turn.heldEnd) ||
        reply.result.eventCount !== turn.next
      )
        return false;
      turn.resolve(reply.result);
      return true;
    }
    const { event } = reply;
    if (
      turn.terminal ||
      turn.heldEnd ||
      event.sequence !== turn.next ||
      (turn.phase !== 'consumed' && event.kind !== 'terminal') ||
      (event.kind === 'accepted' && turn.accepted)
    )
      return false;
    turn.next += 1;
    if (turn.gaveUp) {
      if (event.kind === 'terminal') turn.heldEnd = event;
      return true;
    }
    if (event.kind === 'accepted') {
      turn.accepted = true;
      turn.settleConsume?.('accepted');
    }
    if (event.kind === 'terminal') {
      turn.terminal = true;
      this.retireParent(turn, reply.turnRunId);
      if (!turn.accepted) turn.settleConsume?.('not_accepted');
    }
    this.deliver(turn, event);
    return true;
  }

  private retireParent(turn: RunningTurn, turnRunId: string): void {
    if (turn.parentTools.signal.aborted) return;
    turn.parentTools.abort();
    this.options.delegationParents?.close(turnRunId);
  }

  private parentTool(
    host: ExecutionHostProcess,
    reply: Extract<
      NonNullable<ReturnType<typeof parseDaemonAgentHostServingReply>>,
      { kind: 'turn.tools.open' | 'turn.tool.call' | 'turn.tool.ack' }
    >,
  ): boolean {
    const { turnRunId } = reply;
    const turn = this.running.get(turnRunId);
    const params = turn?.params;
    if (
      !turn ||
      turn.host !== host ||
      turn.terminal ||
      turn.phase !== 'consumed' ||
      params?.turnRunId !== turnRunId
    )
      return false;
    const { signal } = turn.parentTools;
    const parents =
      turn.revoked || signal.aborted
        ? undefined
        : this.options.delegationParents;
    if (reply.kind === 'turn.tool.ack') {
      parents?.ack(turnRunId, reply.call);
      return true;
    }
    const { requestId } = reply;
    const live = (): boolean =>
      this.running.get(turnRunId) === turn &&
      !turn.terminal &&
      !turn.revoked &&
      !signal.aborted;
    if (reply.kind === 'turn.tools.open') {
      const opened = parents
        ? parents.open(params)
        : Promise.resolve({ tools: null, guidance: null });
      void opened.then((opening) => {
        if (!live()) parents?.close(turnRunId);
        this.post(host, {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.tools',
          turnRunId,
          requestId,
          ...(live() ? opening : { tools: null, guidance: null }),
        });
      });
      return true;
    }
    const called = parents
      ? parents.call(turnRunId, reply.call, signal)
      : Promise.resolve({
          contentItems: [
            {
              type: 'inputText' as const,
              text: 'The owning parent turn is unavailable.',
            },
          ],
          success: false,
        });
    void called
      .catch(() => ({
        contentItems: [
          { type: 'inputText' as const, text: 'The tool call failed.' },
        ],
        success: false,
      }))
      .then((response) =>
        this.post(host, {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.tool.result',
          turnRunId,
          requestId,
          response,
        }),
      );
    return true;
  }

  private refuse(host: ExecutionHostProcess): void {
    this.refused += 1;
    const refusal: DaemonAgentHostRefusal = {
      protocol: DAEMON_AGENT_HOST_PROTOCOL,
      kind: 'refused',
      reason: 'not_a_reply',
    };
    this.post(host, refusal);
  }

  private cancelIdle(): void {
    if (this.idle !== null) clearTimeout(this.idle);
    this.idle = null;
  }

  private cancelKeptGrace(): void {
    if (this.keptGrace !== null) clearTimeout(this.keptGrace);
    this.keptGrace = null;
  }

  private active(): boolean {
    return (
      this.running.size > 0 ||
      this.subagents.size > 0 ||
      this.helpers.size > 0 ||
      this.codexForks.size > 0 ||
      this.keptWorkHeld() ||
      this.backgroundWorkHeld()
    );
  }

  private keptWorkHeld(): boolean {
    return (
      this.options.claudeHarness === true &&
      daemonClaudeKeptSessions().hasKeptWork()
    );
  }

  private backgroundWorkHeld(): boolean {
    return this.options.hosts.backgroundWork?.held() === true;
  }

  private scheduleIdle(): void {
    if (this.host) this.retireSilent(this.host);
    if (this.active() || this.closed || !this.host) return;
    this.cancelIdle();
    this.idle = setTimeout(() => {
      this.idle = null;
      const host = this.host;
      if (this.active() || !host) return;
      this.retire(host, false);
    }, this.options.idleTimeoutMs ?? DAEMON_AGENT_HOST_IDLE_TIMEOUT_MS);
    this.idle.unref?.();
  }
}

export function createDaemonAgentWorker(
  options: DaemonAgentWorkerOptions,
): DaemonAgentWorker {
  let outcome: Outcome = { reason: 'reaping' };
  let reap: Promise<void> = Promise.resolve();
  let started = false;
  const lifetime = new AbortController();
  const working = (turnRunId: string): RunningTurn | undefined => {
    const turn = serving.running.get(turnRunId);
    return turn &&
      (turn.accepted || turn.phase === 'consumed') &&
      !turn.revoked &&
      !turn.terminal
      ? turn
      : undefined;
  };
  const records = createDaemonAgentProcessRecords({
    files:
      options.pidFiles ??
      createDaemonAgentPidFiles({
        dataRoot: options.dataRoot,
        ownership: options.ownership,
        platform: options.os,
      }),
  });
  let reaped = false;
  const confirmed = (): boolean => !lifetime.signal.aborted && reaped;
  let checked: Promise<void> = Promise.resolve();
  let cleaning = 0;
  const clean = async (failure?: DaemonAgentWorkerReason): Promise<void> => {
    const run = (cleaning += 1);
    const stopped = records.check();
    const result = await reapOnce(options, lifetime.signal);
    reaped = result.reason === 'providers_not_composed';
    if (!reaped || lifetime.signal.aborted) {
      outcome = { reason: failure ?? result.reason };
      return;
    }
    checked = stopped.then((counts) => {
      if (run === cleaning) outcome = { ...result, reaped: counts };
    });
  };
  const serving = new ServingAgentHost(
    options,
    {
      confirmed,
      async wait(): Promise<boolean> {
        await reap;
        return confirmed();
      },
      afterExit(exited): void {
        outcome = { reason: 'reaping' };
        reaped = false;
        cleaning += 1;
        reap = exited.then(async () => {
          if (lifetime.signal.aborted)
            outcome = { reason: 'cleanup_unconfirmed' };
          else await clean('cleanup_unconfirmed');
        });
      },
    },
    records,
  );
  const { capabilities, onAccepted } = options;
  const noticing =
    (params: WorkerAgentTurnRunParams, sink: TurnEventSink): TurnEventSink =>
    async (event, local) => {
      await sink(event, local);
      if (event.kind === 'accepted') onAccepted?.(params);
    };
  return {
    sessions: serving.running,
    turns: {
      run: async (params, signal, events) => {
        const sink = noticing(params, events);
        if (!capabilities) return serving.run(params, signal, sink);
        if (!serving.servable(params)) throw agentRunLaunchUnavailableError();
        try {
          await capabilities.prepare(params, signal);
          return await serving.run(params, signal, sink);
        } finally {
          capabilities.forget(params.turnRunId);
        }
      },
      control: (params, signal, markDispatched) =>
        serving.control(params, signal, markDispatched),
      steer: (params, signal) =>
        signal.aborted
          ? Promise.reject(canopyCancelledError())
          : serving.steer(params),
    },
    bindTurn: async (params, attempt, signal, events) => {
      const sink = noticing(params, events);
      if (!capabilities) return serving.bind(params, attempt, signal, sink);
      const forget = (): void => capabilities.forget(params.turnRunId);
      try {
        await capabilities.prepare(params, signal);
        const binding = await serving.bind(params, attempt, signal, sink);
        void binding.result.then(forget, forget);
        return binding;
      } catch (error) {
        forget();
        throw error;
      }
    },
    approvalMode: (turnRunId) => {
      const turn = working(turnRunId);
      return turn && loosestApprovalMode(turn);
    },
    childApprovalMode: (turnRunId) => {
      const turn = working(turnRunId);
      return turn && strictestApprovalMode(turn);
    },
    subagents: {
      run: (params, signal) => serving.runSubagent(params, signal),
    },
    helpers: {
      run: (helperRunId, helper, signal, beforeDispatch) =>
        serving.runHelper(helperRunId, helper, signal, beforeDispatch),
    },
    codexThreads: { fork: (fork) => serving.forkCodexThread(fork) },
    closeWorktree: (request) => serving.closeWorktree(request),
    refusedPosts: () => serving.refusedPosts(),
    codexAccountModels: (signal) =>
      serving.codexAccountModels(signal).catch(() => null),
    serving: () => serving.serving(),
    stopping: () => lifetime.signal.aborted,
    name: DAEMON_AGENT_WORKER_SERVICE,
    plane: 'worker',
    required: false,
    start: (): void => {
      if (started || lifetime.signal.aborted) return;
      started = true;
      const cliPids = evaluateStorageWrite(
        'claude_process_pids',
        'daemon',
        options.ownership,
      );
      const appServerPids = evaluateStorageWrite(
        'codex_app_server_pids',
        'daemon',
        options.ownership,
      );
      if (!cliPids.allowed || !appServerPids.allowed) {
        outcome = { reason: 'pid_rows_refused' };
        return;
      }
      reap = clean();
    },
    health: (): RuntimeHealthCheck => ({
      name: DAEMON_AGENT_WORKER_SERVICE,
      status: 'warn',
      message: MESSAGES[outcome.reason],
      reason: outcome.reason,
      ...(outcome.reaped && { details: { ...outcome.reaped } }),
    }),
    stop: {
      5: async (signal): Promise<void> => {
        lifetime.abort();
        serving.close();
        await options.hosts.shutdown();
        await serving.allDelivered(AGENT_TEXT_DELIVERY_STOP_WAIT_MS, signal);
        await reap;
        await records.dispose();
        await checked;
        await options.shutdown();
      },
    },
  };
}
