import {
  HelperConnectorReadRouteError,
  type ConnectorReadDispatchGuard,
} from '@canopy/core-runtime/node/agent/helpers';
import { randomUUID } from 'node:crypto';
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
  type PlatformOperatingSystem,
  type RuntimeHealthCheck,
  type RuntimeService,
} from '@canopy/core-runtime';
import {
  DAEMON_AGENT_HOST_PROTOCOL,
  canServeLegacyDaemonTurn,
  fixedSteerRefusalReason,
  isPluginFreeClaudeTurn,
  isDaemonAgentHostReply,
  parseDaemonAgentHostServingMessage,
  parseDaemonAgentHostServingReply,
  type DaemonAgentHelperInput,
  type DaemonAgentHelperResult,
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
import {
  createProcessPidFiles,
  type ProcessPidFiles,
} from '@canopy/core-runtime/node/agent/process-pid-files';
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
import { chatInputDeliveryFailure } from '@canopy/protocol/remote-control/shell/input-delivery';
import {
  DaemonAgentSessionRegistry,
  type DaemonAgentSessions,
} from './agent-session-registry';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';
import { DAEMON_PREFERENCE_MODEL_PINS } from './preference-model-pins.generated';
import type { DaemonDelegationParents } from './daemon-parent-delegation';

// Only bundled native IDs and their aliases qualify. Dynamic gateway-only
// IDs need not contain an organization suffix. The session still has to
// establish that the work owner may use the selected model.
export function isNativeClaudeModel(model: string): boolean {
  const { aliases, models } = DAEMON_PREFERENCE_MODEL_PINS;
  const id = Object.prototype.hasOwnProperty.call(aliases, model)
    ? aliases[model]
    : model;
  return models.some((pin) => pin.harness === 'claude' && pin.id === id);
}

// Use the daemon's own package pins. A caller cannot supply a model mapping.
const daemonModelFacts = createDaemonPreferenceModelFacts({
  platform: process.platform,
});
const executionHarness: typeof daemonModelFacts.executionHarness = (model) =>
  daemonModelFacts.executionHarness(model);

/** The agent worker's service, and its health check's name. */
export const DAEMON_AGENT_WORKER_SERVICE = 'worker.daemon.agent-host';

/**
 * How many helper runs the serving host runs at once (CAN-9909 8a-H). The
 * host is served inside the daemon, so it has no heap budget of its own;
 * this cap bounds the provider CLIs and app-server threads it holds. A run
 * past it waits for a slot, and one cancelled while it waits never starts.
 */
export const DAEMON_AGENT_HOST_MAX_HELPERS = 4;

export const DAEMON_AGENT_HOST_REAP_TIMEOUT_MS = 30_000;

/** How long a serving host may take to answer `serve`. */
export const DAEMON_AGENT_HOST_SERVE_TIMEOUT_MS = 30_000;

/** How long a serving host stays up with no turn running. */
export const DAEMON_AGENT_HOST_IDLE_TIMEOUT_MS = 60_000;

/**
 * How long a cancelled helper waits for the host's `cancelled` reply before
 * the daemon settles it itself, so a host that never answers cannot keep the
 * run, its route lease and the host itself alive.
 */
export const DAEMON_AGENT_HOST_HELPER_CANCEL_GRACE_MS = 5_000;

/** How long a turn control may wait for the host's answer (CAN-9909 S2). */
export const DAEMON_AGENT_HOST_CONTROL_TIMEOUT_MS = 10_000;

/** The response does not fit the open wait (S2 answers, S3-i decisions). */
export const DAEMON_AGENT_QUESTION_ANSWERS_MESSAGE =
  'Send what the open wait takes: an answer for each open question, keyed by its ID or index, a decision for an approval, or a dismiss.';

/** The host never answered a control: it may still have been applied. */
const CONTROL_UNANSWERED =
  'The agent host did not answer; the control may have been applied.';
const KEYED = { kind: 'same_idempotency_key' } as const;

type WorkerAgentApprovalMode = (typeof WORKER_AGENT_APPROVAL_MODES)[number];

/** Approval modes by authority, least first. */
function approvalModeRank(mode: WorkerAgentApprovalMode): number {
  return WORKER_AGENT_APPROVAL_MODES.indexOf(mode);
}

/** The loosest mode the provider may be in now, never the stricter guess. */
function loosestApprovalMode(turn: RunningTurn): WorkerAgentApprovalMode {
  let loosest = turn.confirmedMode;
  for (const mode of turn.unconfirmedModes.keys())
    if (approvalModeRank(mode) > approvalModeRank(loosest)) loosest = mode;
  return loosest;
}

/**
 * The provider took this change, so it and every earlier one is settled. An
 * answer that arrives after a later change's can only loosen the mode.
 */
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

/** A running turn's result when its serving host ends first. */
export const DAEMON_AGENT_HOST_LOST_MESSAGE =
  'The agent host ended before the chat turn finished.';

/** A running subagent's result when its serving host ends first. */
export const DAEMON_AGENT_HOST_SUBAGENT_LOST_MESSAGE =
  'The agent host ended before the subagent run finished.';

/** A running turn's result when its serving host answers it out of order. */
export const DAEMON_AGENT_HOST_OUT_OF_ORDER_MESSAGE =
  'The agent host answered the chat turn out of order.';

export const DAEMON_AGENT_WORKER_REASONS = [
  /** Reaping at start. */
  'reaping',
  /** Reaped; no provider runtime is composed yet. */
  'providers_not_composed',
  /** The selecting rows refuse the daemon a PID file; nothing was launched. */
  'pid_rows_refused',
  /** The host answered that it could not reap. */
  'reap_failed',
  'reap_timed_out',
  /** The host ended before it answered. */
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

/**
 * A projected plugin-free launch (`launch.claude`) the worker cannot verify
 * against its current capabilities (CAN-9909 8a-6). Never retried: the
 * desktop projects a fresh launch for the next send.
 */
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
  /** The rows that selected the agent host; the PID file writes answer to them. */
  readonly ownership: readonly StorageOwnershipRow[];
  /**
   * The PID files' single writer (CAN-9909), shared with the module that
   * serves Electron main's slice. Absent, the worker opens its own over
   * `dataRoot` and `ownership`.
   */
  readonly pidFiles?: ProcessPidFiles;
  readonly reapTimeoutMs?: number;
  /** Stops the host port's process services once the reap has settled. */
  readonly shutdown: () => Promise<void>;
  /**
   * How turn runs resolve their launch's references (S5c-1). Absent, the
   * worker resolves none, so every turn is refused before a host launches.
   */
  readonly references?: TurnLaunchReferencePort;
  /**
   * The hosted Claude gate's facts, read by the daemon for each run it
   * admits (CAN-9909 G0-3b). Absent, every hosted Claude turn is refused.
   */
  readonly claudeFacts?: (
    params: WorkerAgentTurnRunParams,
    launch: WorkerAgentTurnLaunch,
  ) => Promise<HostedClaudeFacts>;
  /**
   * Whether the serving host composes a Claude turn harness (G0-3b). Absent,
   * the hosted gate admits no Claude turn, even on complete facts.
   */
  readonly claudeHarness?: boolean;
  readonly serveTimeoutMs?: number;
  /** How long a run may take to post ready, then to be accepted (AQ-5b1). */
  readonly bindTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly helperCancelGraceMs?: number;
  readonly controlTimeoutMs?: number;
  /**
   * The owner channel the host's owner requests will travel on. This slice
   * holds it closed: a host post that answers no turn is refused typed and
   * never reaches it. The slice that admits owner requests opens it.
   */
  readonly owner?: DaemonAgentOwnerPort;
  /**
   * CAN-9909 B5a: the daemon's delegation parents for Codex parent turns.
   * Absent, a parent's tool requests are answered with no tools.
   */
  readonly delegationParents?: DaemonDelegationParents;
}

/**
 * Structured helper runs on the serving host (CAN-9909 B2). The input goes
 * to the host process only; the result is the host's reply, or `failed`
 * with `provider_failed` when the host ends first.
 */
export interface DaemonAgentHelperWorker {
  run(
    helperRunId: string,
    helper: DaemonAgentHelperInput,
    signal: AbortSignal,
    beforeDispatch?: ConnectorReadDispatchGuard,
  ): Promise<DaemonAgentHelperResult>;
}

/**
 * How a spent enqueue permission ended (R4, CAN-9909 AQ-5b1): the provider
 * took the prompt; the host ended the run without it taking it; or neither
 * is known (timeout, host lost), which never earns a second grant.
 * `refused` spends nothing: not ready, revoked, or already granted.
 */
export type DaemonAgentTurnConsumeOutcome =
  | 'accepted'
  | 'not_accepted'
  | 'outcome_unknown'
  | 'refused';

/** A turn prepared on the serving host, waiting for its one permission. */
export interface DaemonAgentTurnBinding {
  consume(): Promise<DaemonAgentTurnConsumeOutcome>;
  /** Before consume nothing starts; after it the turn is cancelled. */
  revoke(): { readonly consumed: boolean };
  readonly result: Promise<WorkerAgentTurnRunResult>;
}

/** The daemon end of the agent host's owner requests (S5b-0b). */
export interface DaemonAgentOwnerPort {
  forward(message: unknown): void;
}

/**
 * The daemon's agent worker: its service, and the turn runs it serves on an
 * agent host it launches on the first turn and stops once idle.
 */
export interface DaemonAgentWorker extends RuntimeService {
  readonly sessions: DaemonAgentSessions;
  /** Turn runs, and the controls of the running ones (CAN-9909 S2). */
  readonly turns: TurnExecutionWorker & TurnControlWorker;
  /**
   * A turn run bound to a launch attempt (AQ-5b1): resolves once the host
   * prepared it, and rejects typed when it refused or never got ready.
   */
  bindTurn(
    params: WorkerAgentTurnRunParams,
    attempt: DaemonAgentTurnAttempt,
    signal: AbortSignal,
    sink: TurnEventSink,
  ): Promise<DaemonAgentTurnBinding>;
  /**
   * The approval mode an accepted, running turn has now: the loosest it may
   * be in while a change is unconfirmed.
   */
  approvalMode(turnRunId: string): WorkerAgentApprovalMode | undefined;
  /** Subagent runs on the same serving host (CAN-9909). */
  readonly subagents: SubagentExecutionWorker;
  /** Structured helper runs on the same serving host (CAN-9909 B2). */
  readonly helpers: DaemonAgentHelperWorker;
  /** Host posts refused as answering no turn, for health and tests. */
  refusedPosts(): number;
  /** Whether a serving host is up now. */
  serving(): boolean;
}

interface Outcome {
  readonly reason: DaemonAgentWorkerReason;
  readonly reaped?: {
    readonly cliProcesses: number;
    readonly appServers: number;
  };
}

/**
 * Reaps the children a previous agent host recorded, and only those: the
 * host gets the daemon agent host's slice of each PID file, never Electron
 * main's, and the daemon clears that slice once the host has reaped it.
 */
type ReapSlices = Pick<
  DaemonAgentHostReapRequest,
  'cliProcesses' | 'appServers'
>;

async function reapDaemonSlices(
  options: DaemonAgentWorkerOptions,
  signal: AbortSignal,
): Promise<Outcome> {
  const files =
    options.pidFiles ??
    createProcessPidFiles({
      dataRoot: options.dataRoot,
      ownership: options.ownership,
      platform: options.os,
    });
  // Read synchronously: the request is posted as the host launches.
  let slices: ReapSlices;
  try {
    const cli = files.readNow('claude_cli', 'daemon_agent_host');
    const appServers = files.readNow('codex_app_server', 'daemon_agent_host');
    slices = {
      cliProcesses: [...cli.processes],
      appServers: {
        pids: [...appServers.pids],
        recordedAtMs: appServers.recordedAtMs,
      },
    };
  } catch {
    return { reason: 'reap_failed' };
  }
  const outcome = await reapOnce(options, signal, slices);
  if (!outcome.reaped) return outcome;
  // Only a slice that recorded something is cleared; an empty one stays as it is.
  try {
    await Promise.all([
      ...(slices.cliProcesses.length > 0
        ? [files.replace('claude_cli', 'daemon_agent_host', [])]
        : []),
      ...(slices.appServers.pids.length > 0
        ? [files.replace('codex_app_server', 'daemon_agent_host', [])]
        : []),
    ]);
  } catch {
    return { reason: 'reap_failed' };
  }
  return outcome;
}

function reapOnce(
  options: DaemonAgentWorkerOptions,
  signal: AbortSignal,
  slices: ReapSlices,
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
      // A host still starting is killed as it starts, before it receives the
      // queued request.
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
      ...slices,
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
  /** The mode last admitted at `approvalRevision`; it orders changes only. */
  approvalMode: WorkerAgentApprovalMode;
  /** The mode the provider last confirmed; at first, the launch's. */
  confirmedMode: WorkerAgentApprovalMode;
  /** The number of the latest change it confirmed. */
  confirmedChange: number;
  /**
   * Each mode sent since that confirmation, with its latest change number. A
   * refused or unanswered change stays here: it may still have applied.
   */
  readonly unconfirmedModes: Map<WorkerAgentApprovalMode, number>;
  approvalChanges: number;

  /** The host the turn was posted to; only its replies and exit settle it. */
  readonly host: ExecutionHostProcess;
  readonly sink: TurnEventSink;
  readonly effects?: SessionEventTurn;
  readonly resolve: (result: WorkerAgentTurnRunResult) => void;
  next: number;
  terminal: boolean;
  /** The R4 binding: no event but a terminal before the permission. */
  phase: 'posted' | 'ready' | 'consumed' | 'revoked';
  revoked: boolean;
  readonly parentTools: AbortController;
  accepted: boolean;
  readonly onReady: () => void;
  /** Settles a spent permission once; set while it is pending. */
  settleConsume?: (outcome: DaemonAgentTurnConsumeOutcome) => void;
  /** The second bound of an unspent revoke: a silent host loses the run. */
  revokeTimer?: ReturnType<typeof setTimeout>;
  /** The sink's queue: envelopes reach it in order. */
  delivered: Promise<void>;
  /** CAN-9909 B5a: the run's params, the parent identity its tools take. */
  readonly params?: WorkerAgentTurnRunParams;
}

/** A host's answer to one turn control or steer (CAN-9909 S1). */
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

/** A running helper's result when its serving host ends first. */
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

/**
 * The serving agent host (S5c-1): launched on the first turn, after the
 * start's reap has settled, and stopped once no turn has run for the idle
 * time. Every host message must answer a turn this daemon sent, in order;
 * anything else is refused typed and forwarded nowhere. A host that ends
 * mid-turn fails each running turn typed, keeps nothing for a retry and
 * retries nothing. Replacement waits for exit and a fresh reaped reply.
 * A failed cleanup leaves this worker unavailable until restart.
 */
class ServingAgentHost {
  private host: ExecutionHostProcess | null = null;
  private ready: Promise<ExecutionHostProcess> | null = null;
  readonly running = new DaemonAgentSessionRegistry<RunningTurn>();
  /** Attempt generations whose permission this worker spent (AQ-5b1). */
  private readonly granted = new Set<string>();
  /** Running subagents (CAN-9909), each settled by its one result reply. */
  private readonly subagents = new Map<
    string,
    {
      /** The host the run was posted to; only its replies and exit settle it. */
      readonly host: ExecutionHostProcess;
      readonly settle: (result: WorkerAgentSubagentRunResult) => void;
    }
  >();
  /** Running helpers (CAN-9909 B2), each settled by its one result reply. */
  private readonly helpers = new Map<
    string,
    {
      readonly host: ExecutionHostProcess;
      readonly settle: (result: DaemonAgentHelperResult) => void;
    }
  >();
  /** Turn controls waiting for the host's answer, by request id. */
  private readonly controls = new Map<
    string,
    {
      readonly host: ExecutionHostProcess;
      readonly turnRunId: string;
      /** No reply: unanswered in time, or `lost` with its host. */
      readonly settle: (reply: ControlReply | null, lost?: boolean) => void;
    }
  >();
  private idle: ReturnType<typeof setTimeout> | null = null;
  private refused = 0;
  private closed = false;
  /** Helper runs holding a slot, and those waiting for one, in order. */
  private helperSlots = 0;
  private readonly helperWaiters: ((granted: boolean) => void)[] = [];

  constructor(
    private readonly options: DaemonAgentWorkerOptions,
    private readonly cleanup: {
      confirmed(): boolean;
      wait(): Promise<boolean>;
      afterExit(exited: Promise<void>): void;
    },
  ) {}

  refusedPosts(): number {
    return this.refused;
  }

  serving(): boolean {
    return this.host !== null;
  }

  /**
   * Admits a turn or throws its typed refusal. A projected launch is checked
   * against the current capabilities first and answers
   * `launchCapabilityUnavailable`; an unprojected Claude turn whose other
   * references resolve meets the hosted gate, which keeps its reason inside
   * the worker. The gate reads `facts`, which the daemon read for this run,
   * and admits a projected launch only once a Claude harness is composed
   * (G0-3b, R3-Val).
   */
  private admit(
    params: WorkerAgentTurnRunParams,
    facts: HostedClaudeFacts | undefined,
  ): Extract<TurnLaunchResolution, { ok: true }> {
    const resolution = resolveTurnLaunchReferences(
      params,
      this.options.references ?? NO_TURN_LAUNCH_REFERENCES,
      isNativeClaudeModel,
    );
    let launch: WorkerAgentTurnLaunch;
    if (resolution.ok) launch = resolution.launch;
    else if (resolution.refusal !== 'capability_unavailable')
      throw agentRunLaunchUnavailableError();
    else if (!params.launch || params.launch.claude)
      throw launchCapabilityUnavailable();
    else launch = params.launch;
    // The daemon refuses an account-proxy route, so no key reaches the host.
    if (claudeWorkerAccountProxyRoute(launch) !== null)
      throw agentRunLaunchUnavailableError();
    if (!resolution.ok || !isOtherAgentTurn(params.providerId, launch)) {
      const refusal = hostedClaudeRefusal(
        params,
        launch,
        facts,
        this.options.claudeHarness === true,
      );
      // Keep prerequisite details inside the worker. All reasons use the same
      // non-retryable wire error. Only a projected launch can be admitted.
      if (refusal !== null || !resolution.ok)
        throw new CanopyOperationError(
          agentRunLaunchUnavailableError().payload,
          refusal ?? 'capability_unavailable',
        );
      return resolution;
    }
    return resolution;
  }

  /**
   * Whether the serving host can run this turn: a Claude turn only as a
   * plugin-free projected launch, and only where a Claude harness is
   * composed (G0-3b), as the host dispatches it; any other only on the
   * legacy harness.
   */
  private servable(params: WorkerAgentTurnRunParams): boolean {
    if (params.providerId === 'claude' || params.launch?.claude)
      return (
        this.options.claudeHarness === true && isPluginFreeClaudeTurn(params)
      );
    return canServeLegacyDaemonTurn(params, executionHarness);
  }

  /**
   * The hosted gate's facts for this run, read by the daemon now (G0-3b).
   * None for a run the gate never reads, or when the read fails: the gate
   * then refuses.
   */
  private async claudeFactsFor(
    params: WorkerAgentTurnRunParams,
  ): Promise<HostedClaudeFacts | undefined> {
    // The gate reads the run's own launch: the references only verify it.
    const { launch } = params;
    const read = this.options.claudeFacts;
    if (!read || !launch || isOtherAgentTurn(params.providerId, launch))
      return undefined;
    return read(params, launch).catch(() => undefined);
  }

  /**
   * One control for a running turn. Stop and interrupt request cancellation
   * on that run's host. The other controls wait for the host's result. A run this worker does not hold running, or whose host
   * ends first, answers `runNotFound`; a silent host times out unavailable.
   * A call aborted before it is sent never reaches the host; once sent it is
   * marked dispatched, so a later abort is an unknown outcome (S2b-ii).
   */
  control(
    params: WorkerAgentTurnControlParams,
    signal?: AbortSignal,
    markDispatched?: () => void,
  ): Promise<WorkerAgentTurnControlResult> {
    const { turnRunId, control } = params;
    // Never sent, so nothing was applied.
    if (signal?.aborted) return Promise.reject(canopyCancelledError());
    const turn = this.running.get(turnRunId);
    if (!turn || turn.terminal || turn.revoked || turn.phase !== 'consumed')
      return Promise.reject(turnRunNotFoundError());
    if (control.kind === 'stop' || control.kind === 'interrupt') {
      // Fences captured in another worker cannot be redeemed here.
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
      return Promise.resolve(
        control.kind === 'interrupt'
          ? { kind: 'interrupt' }
          : { kind: 'stop', outcome: 'stop_requested' },
      );
    }
    if (control.kind === 'approvalMode') {
      if (!turn.accepted) return Promise.reject(steeringUnavailableError());
      // Two changes can read the same revision when a downgrade syncs before
      // its commit and an escalation syncs after its own. At an equal
      // revision only a stricter mode lands, so a later downgrade is never
      // overtaken by an earlier escalation.
      if (
        control.authorityRevision < turn.approvalRevision ||
        (control.authorityRevision === turn.approvalRevision &&
          approvalModeRank(control.mode) > approvalModeRank(turn.approvalMode))
      )
        return Promise.reject(controlRevisionStaleError());
      // A downgrade can interrupt the provider before the chat revision
      // advances. Withdraw this launch's tools and native child authority
      // before posting it, even if the host never answers.
      if (approvalModeRank(control.mode) < approvalModeRank(turn.approvalMode))
        this.retireParent(turn, turnRunId);
      // An unanswered change may have applied. Never admit an older revision.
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
          // Only this attempt's withdrawal crosses; any other text is fixed.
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
      // Settling clears it; nothing settles before it is set.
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

  /** One steer on its turn's host (CAN-9909 S1); never `pending`. */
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
    // Only this attempt's fixed answer is taken, never `pending`.
    // A rejection carries only its refusal, an unknown only its failure.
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

  /** An unbound run spends its permission as soon as the host is ready. */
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
    // A turn the host ends before ready keeps its reason (G0-3b-2b).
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
      revoke: () => this.revoke(turn, input.turnRunId),
      result,
    };
  }

  /**
   * Before consume the run can never start; after it, it is cancelled. An
   * unspent run the host does not end within a second bound resolves lost
   * here, so a live but silent host never keeps it running.
   */
  private revoke(turn: RunningTurn, turnRunId: string): { consumed: boolean } {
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
      if (
        !this.post(turn.host, {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.revoke',
          turnRunId,
        }) &&
        !consumed
      )
        turn.resolve(lostResult(turn, turnRunId));
    }
    return { consumed };
  }

  /**
   * Spends a ready run's single enqueue permission, at most once per attempt
   * generation for this worker's life. Only the host's acceptance answers
   * `accepted`; a lost host or a timeout answers `outcome_unknown`.
   */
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
      // Bounded: the durable fence is the attempt record (AQ-5b2).
      for (const old of this.granted)
        if (this.granted.size > 4_096) this.granted.delete(old);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        turn.settleConsume?.('outcome_unknown');
        this.retireParent(turn, params.turnRunId);
        this.post(turn.host, {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.cancel',
          turnRunId: params.turnRunId,
        });
      }, this.options.bindTimeoutMs ?? DAEMON_AGENT_HOST_SERVE_TIMEOUT_MS);
      timer.unref?.();
      turn.settleConsume = (outcome): void => {
        clearTimeout(timer);
        turn.settleConsume = undefined;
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
    // The local host can call the worker without going through the dispatcher.
    // Keep the parsed copy through the awaits so the selection cannot change.
    const parsed = WorkerAgentTurnRunParamsSchema.safeParse(input);
    if (!parsed.success) throw agentRunLaunchUnavailableError();
    const params = parsed.data;
    const resolution = this.admit(params, await this.claudeFactsFor(params));
    if (!this.servable(params)) throw agentRunLaunchUnavailableError();
    if (this.closed || !(await this.cleanup.wait()))
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    if (!this.servable(params) || !this.running.available(params))
      throw agentRunLaunchUnavailableError();
    this.cancelIdle();
    const host = await this.servingHost();
    // The facts the admission below reads, after the host is acquired.
    const facts = await this.claudeFactsFor(params);
    if (this.closed || host !== this.host)
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    // A run with the same id may have registered while this one awaited the
    // host; check again now that registration below is synchronous.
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
      // Acquiring even a reused host yields, so the references and the
      // capabilities a projected launch names may have changed. Admit again
      // after the last await, before the session-events slot, registration
      // and the synchronous turn.run post.
      this.admit(params, facts);
      if (params.providerId === 'claude')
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
      // Set before the post, so a synchronous ready is never missed. A
      // ready run still waits a bounded time for its permission.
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
        // A spent permission the run never confirmed stays unknown.
        turn.settleConsume?.('outcome_unknown');
        signal.removeEventListener('abort', onAbort);
        this.running.release(params.turnRunId, turn);
        effects?.release();
        // The result waits for every envelope to reach the sink.
        void turn.delivered.then(
          () => resolve(result),
          () => resolve(result),
        );
        // CAN-9909 B5a: the run's delegation tools retire with it.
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
    };
    // A run never made ready is lost; one never spent is revoked, and lost
    // if the host does not end it either. Neither was granted.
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
    };
    if (!this.post(host, request))
      turn.resolve(lostResult(turn, params.turnRunId));
    return { turn, result: done };
  }

  /**
   * A subagent run (CAN-9909), served only from its launch, resolved through
   * the shared resolver as a turn is: the worker root, the core's admitted
   * approval for this subagent run at its revision, and every billing route.
   * Anything unresolved is refused before a host launches. A reference port
   * with no subagent admission lookup refuses every run.
   */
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
    const { subagentRunId } = params;
    if (this.subagents.has(subagentRunId))
      throw agentRunLaunchUnavailableError();
    this.cancelIdle();
    const host = await this.servingHost();
    if (this.closed || host !== this.host)
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    // The parent and its approval must still be live when the host is ready.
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
      const onAbort = (): void => {
        const cancel: DaemonAgentHostSubagentCancelRequest = {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'subagent.cancel',
          subagentRunId,
        };
        this.post(host, cancel);
      };
      this.subagents.set(subagentRunId, {
        host,
        settle: (result) => {
          signal.removeEventListener('abort', onAbort);
          this.subagents.delete(subagentRunId);
          resolve(result);
          this.scheduleIdle();
        },
      });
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

  /**
   * A structured helper run (CAN-9909 B2). Nothing is resolved here: the
   * daemon's helper host already checked policy and resolved the route
   * through the owner. A host that ends first fails the run.
   */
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
    // The host starts nothing for a run it cannot read and never answers
    // it, so a run it would reject fails here, before any host launches,
    // and its caller releases the route lease.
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

  /**
   * Waits for one of {@link DAEMON_AGENT_HOST_MAX_HELPERS} helper slots.
   * A run cancelled while it waits, or one waiting when the worker closes,
   * gives its place up without starting.
   */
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
        // A host that never answers the cancel (a timed-out run included)
        // must not hold the run open: settle it after the grace time.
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
      // Even synchronous registration can invalidate admission. Check after
      // all setup, with no yield or callback between validation and post.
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

  close(): void {
    this.closed = true;
    this.cancelIdle();
    for (const waiter of this.helperWaiters.splice(0)) waiter(false);
    const host = this.host;
    if (host && !host.kill()) host.once('spawn', () => host.kill());
  }

  private post(host: ExecutionHostProcess, message: unknown): boolean {
    try {
      host.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }

  // Invalidate the host and publish pending cleanup before kill, even when
  // kill emits exit synchronously. Only one caller can retire this host.
  private retire(host: ExecutionHostProcess, exited: boolean): void {
    if (this.host !== host) return;
    this.cancelIdle();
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
        if (this.host !== host || this.closed) return;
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
          return; // A control's answer, late or malformed, fails no run.
        // A reply that names a running turn but breaks its order fails that
        // turn typed; the host keeps serving the others.
        const named: unknown = Reflect.get(Object(message), 'turnRunId');
        const turn =
          typeof named === 'string' ? this.running.get(named) : undefined;
        // Only the host a turn was posted to can break that turn's order.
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
          turn.delivered = turn.delivered.then(() => turn.sink(terminalEvent));
          turn.resolve(
            lostResult(turn, named, DAEMON_AGENT_HOST_OUT_OF_ORDER_MESSAGE),
          );
        }
      });
      host.on('exit', () => {
        clearTimeout(timer);
        this.retire(host, true);
        if (!serving)
          reject(
            canopyCapabilityUnavailableError('The agent host did not start.'),
          );
        // Only runs posted to this host are lost.
        for (const [turnRunId, turn] of [...this.running.entries()]) {
          if (turn.host !== host) continue;
          turn.terminal = true;
          const terminalEvent: WorkerAgentTurnEvent = {
            turnRunId,
            sequence: turn.next,
            kind: 'terminal',
            outcome: 'failed',
          };
          turn.next += 1;
          turn.delivered = turn.delivered.then(() => turn.sink(terminalEvent));
          turn.resolve(lostResult(turn, turnRunId));
        }
        for (const [subagentRunId, entry] of [...this.subagents])
          if (entry.host === host)
            entry.settle(lostSubagentResult(subagentRunId));
        // A control or steer the lost host never answered.
        for (const entry of [...this.controls.values()])
          if (entry.host === host) entry.settle(null, true);
        for (const entry of [...this.helpers.values()])
          if (entry.host === host) entry.settle(LOST_HELPER_RESULT);
      });
      const serve: DaemonAgentHostServeRequest = {
        protocol: DAEMON_AGENT_HOST_PROTOCOL,
        kind: 'serve',
      };
      this.post(host, serve);
    });
    this.ready = ready;
    // A start that fails leaves nothing behind for the next turn to reuse.
    ready.catch(() => {
      if (this.ready === ready) this.ready = null;
    });
    return ready;
  }

  /**
   * Delivers a reply to the run it answers; false when it answers none. A
   * host answers only the runs posted to it.
   */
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
    if (reply.kind === 'helper.result') {
      const entry = this.helpers.get(reply.helperRunId);
      if (entry?.host !== host) return false;
      entry.settle(reply.result);
      return true;
    }
    // CAN-9909 B5a: a parent's tool requests, before any requestId answer.
    if (
      reply.kind === 'turn.tools.open' ||
      reply.kind === 'turn.tool.call' ||
      reply.kind === 'turn.tool.ack'
    )
      return this.parentTool(host, reply);
    // A control's or a steer's answer (CAN-9909 S2, S1).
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
    if (reply.kind === 'turn.revoked')
      return turn.revoked && reply.consumed === (turn.phase === 'consumed');
    if (reply.kind === 'turn.consume.refused') {
      // The host spent nothing. The generation stays granted here, so the
      // run is revoked and this attempt never asks again.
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
      if (!turn.terminal || reply.result.eventCount !== turn.next) return false;
      turn.resolve(reply.result);
      return true;
    }
    const { event } = reply;
    if (
      turn.terminal ||
      event.sequence !== turn.next ||
      // Before its permission a run can only end; acceptance comes once.
      (turn.phase !== 'consumed' && event.kind !== 'terminal') ||
      (event.kind === 'accepted' && turn.accepted)
    )
      return false;
    turn.next += 1;
    if (event.kind === 'accepted') {
      turn.accepted = true;
      turn.settleConsume?.('accepted');
    }
    if (event.kind === 'terminal') {
      turn.terminal = true;
      this.retireParent(turn, reply.turnRunId);
      if (!turn.accepted) turn.settleConsume?.('not_accepted');
    }
    turn.delivered = turn.delivered.then(() => turn.sink(event));
    return true;
  }

  private retireParent(turn: RunningTurn, turnRunId: string): void {
    if (turn.parentTools.signal.aborted) return;
    turn.parentTools.abort();
    this.options.delegationParents?.close(turnRunId);
  }

  /**
   * CAN-9909 B5a: answers a parent's tool request for a run this daemon
   * posted to this host, consumed and not ended; false (refused) for any
   * other. The parent's identity is the run's own params, never the post.
   */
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
    // A request already in transit at Stop gets a normal unavailable
    // response. It must neither reopen the parent nor fail the stopping run.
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
        // A run that ended meanwhile keeps no parent.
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

  /** The typed refusal of a post that answers no turn; it goes nowhere else. */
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

  private active(): boolean {
    return (
      this.running.size > 0 || this.subagents.size > 0 || this.helpers.size > 0
    );
  }

  private scheduleIdle(): void {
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

/**
 * The daemon's agent worker (CAN-6995 S5b, S5c-1): agent hosts the daemon
 * serves in process through its agent host port (CAN-9909 8a-H). At start a
 * reap host reaps, without blocking startup, the agent children a previous
 * start left running, then exits. Turn and subagent runs launch a serving host on
 * demand once that reap has settled; `agent-turn-runs.ts` registers them.
 */
export function createDaemonAgentWorker(
  options: DaemonAgentWorkerOptions,
): DaemonAgentWorker {
  let outcome: Outcome = { reason: 'reaping' };
  let reap: Promise<void> = Promise.resolve();
  let started = false;
  const lifetime = new AbortController();
  // The outcome is also the gate. Only a reaped reply confirms cleanup,
  // never an exit code, elapsed time or a previously successful reap.
  const confirmed = (): boolean =>
    !lifetime.signal.aborted && outcome.reason === 'providers_not_composed';
  const serving = new ServingAgentHost(options, {
    confirmed,
    async wait(): Promise<boolean> {
      await reap;
      return confirmed();
    },
    afterExit(exited): void {
      outcome = { reason: 'reaping' };
      reap = exited.then(async () => {
        const result = lifetime.signal.aborted
          ? undefined
          : await reapDaemonSlices(options, lifetime.signal);
        outcome =
          result?.reason === 'providers_not_composed' &&
          !lifetime.signal.aborted
            ? result
            : { reason: 'cleanup_unconfirmed' };
      });
    },
  });
  return {
    sessions: serving.running,
    turns: {
      run: (params, signal, sink) => serving.run(params, signal, sink),
      control: (params, signal, markDispatched) =>
        serving.control(params, signal, markDispatched),
      steer: (params, signal) =>
        signal.aborted
          ? Promise.reject(canopyCancelledError())
          : serving.steer(params),
    },
    bindTurn: (params, attempt, signal, sink) =>
      serving.bind(params, attempt, signal, sink),
    approvalMode: (turnRunId) => {
      const turn = serving.running.get(turnRunId);
      return turn?.accepted && !turn.revoked && !turn.terminal
        ? loosestApprovalMode(turn)
        : undefined;
    },
    subagents: {
      run: (params, signal) => serving.runSubagent(params, signal),
    },
    helpers: {
      run: (helperRunId, helper, signal, beforeDispatch) =>
        serving.runHelper(helperRunId, helper, signal, beforeDispatch),
    },
    refusedPosts: () => serving.refusedPosts(),
    serving: () => serving.serving(),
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
      reap = reapDaemonSlices(options, lifetime.signal).then((result) => {
        outcome = result;
      });
    },
    health: (): RuntimeHealthCheck => ({
      name: DAEMON_AGENT_WORKER_SERVICE,
      status: 'warn',
      message: MESSAGES[outcome.reason],
      reason: outcome.reason,
      ...(outcome.reaped && { details: { ...outcome.reaped } }),
    }),
    stop: {
      5: async (): Promise<void> => {
        lifetime.abort();
        serving.close();
        // Shutdown also completes a pending kill-to-exit wait.
        await options.hosts.shutdown();
        await reap;
        await options.shutdown();
      },
    },
  };
}
