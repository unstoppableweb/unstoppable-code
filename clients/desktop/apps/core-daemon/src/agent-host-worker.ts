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
  canopyCapabilityUnavailableError,
  CanopyOperationError,
  type PlatformOperatingSystem,
  type RuntimeHealthCheck,
  type RuntimeService,
} from '@canopy/core-runtime';
import {
  DAEMON_AGENT_HOST_PROTOCOL,
  canServeLegacyDaemonTurn,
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
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  createProcessPidFiles,
  type ProcessPidFiles,
} from '@canopy/core-runtime/node/agent/process-pid-files';
import {
  agentRunLaunchUnavailableError,
  claudeWorkerAccountProxyRoute,
  NO_TURN_LAUNCH_REFERENCES,
  resolveSubagentLaunchReferences,
  resolveTurnLaunchReferences,
  type SubagentExecutionWorker,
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
  WORKER_AGENT_SUBAGENT_FAILED_CODE,
  WORKER_AGENT_TURN_FAILED_CODE,
  type WorkerAgentSubagentRunParams,
  type WorkerAgentSubagentRunResult,
  type WorkerAgentTurnEvent,
  type WorkerAgentTurnLaunch,
  WorkerAgentTurnRunParamsSchema,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnRunResult,
} from '@canopy/protocol/canopy-core';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';
import { DAEMON_PREFERENCE_MODEL_PINS } from './preference-model-pins.generated';

// Only bundled native IDs and their aliases qualify. Dynamic gateway-only
// IDs need not contain an organization suffix. The session still has to
// establish that the work owner may use the selected model.
function isNativeClaudeModel(model: string): boolean {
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
  readonly claudeFacts?: HostedClaudeFacts;
  readonly serveTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly helperCancelGraceMs?: number;
  /**
   * The owner channel the host's owner requests will travel on. This slice
   * holds it closed: a host post that answers no turn is refused typed and
   * never reaches it. The slice that admits owner requests opens it.
   */
  readonly owner?: DaemonAgentOwnerPort;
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
  ): Promise<DaemonAgentHelperResult>;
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
  readonly turns: TurnExecutionWorker;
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
  /** The host the turn was posted to; only its replies and exit settle it. */
  readonly host: ExecutionHostProcess;
  readonly sink: TurnEventSink;
  readonly effects?: SessionEventTurn;
  readonly resolve: (result: WorkerAgentTurnRunResult) => void;
  next: number;
  terminal: boolean;
  /** The sink's queue: envelopes reach it in order. */
  delivered: Promise<void>;
}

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
  private readonly running = new Map<string, RunningTurn>();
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
   * references resolve meets the hosted gate, which refuses every hosted
   * Claude turn and keeps the reason inside the worker (8a-2 R3-Val).
   */
  private admit(
    params: WorkerAgentTurnRunParams,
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
        this.options.claudeFacts,
      );
      // Keep prerequisite details inside the worker. All reasons use the same
      // non-retryable wire error.
      throw new CanopyOperationError(
        agentRunLaunchUnavailableError().payload,
        refusal,
      );
    }
    return resolution;
  }

  async run(
    input: WorkerAgentTurnRunParams,
    signal: AbortSignal,
    sink: TurnEventSink,
  ): Promise<WorkerAgentTurnRunResult> {
    // The local host can call the worker without going through the dispatcher.
    // Keep the parsed copy through the awaits so the selection cannot change.
    const parsed = WorkerAgentTurnRunParamsSchema.safeParse(input);
    if (!parsed.success) throw agentRunLaunchUnavailableError();
    const params = parsed.data;
    const resolution = this.admit(params);
    if (!canServeLegacyDaemonTurn(params, executionHarness))
      throw agentRunLaunchUnavailableError();
    if (this.closed || !(await this.cleanup.wait()))
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    if (
      !canServeLegacyDaemonTurn(params, executionHarness) ||
      this.running.has(params.turnRunId)
    )
      throw agentRunLaunchUnavailableError();
    this.cancelIdle();
    const host = await this.servingHost();
    if (this.closed || host !== this.host)
      throw canopyCapabilityUnavailableError('The agent host is unavailable.');
    // A run with the same id may have registered while this one awaited the
    // host; check again now that registration below is synchronous.
    if (
      !canServeLegacyDaemonTurn(params, executionHarness) ||
      this.running.has(params.turnRunId)
    ) {
      this.scheduleIdle();
      throw agentRunLaunchUnavailableError();
    }
    if (signal.aborted) {
      this.scheduleIdle();
      return {
        turnRunId: params.turnRunId,
        eventCount: 0,
        status: 'cancelled',
      };
    }
    let effects: RunningTurn['effects'];
    try {
      // Acquiring even a reused host yields, so the references and the
      // capabilities a projected launch names may have changed. Admit again
      // after the last await, before the session-events slot, registration
      // and the synchronous turn.run post.
      this.admit(params);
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
    return new Promise<WorkerAgentTurnRunResult>((resolve) => {
      const turn: RunningTurn = {
        ...(effects && { effects }),
        host,
        sink,
        resolve: (result) => {
          signal.removeEventListener('abort', onAbort);
          this.running.delete(params.turnRunId);
          effects?.release();
          // The result waits for every envelope to reach the sink.
          void turn.delivered.then(
            () => resolve(result),
            () => resolve(result),
          );
          this.scheduleIdle();
        },
        next: 0,
        terminal: false,
        delivered: Promise.resolve(),
      };
      const onAbort = (): void => {
        const cancel: DaemonAgentHostTurnCancelRequest = {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.cancel',
          turnRunId: params.turnRunId,
        };
        this.post(host, cancel);
      };
      this.running.set(params.turnRunId, turn);
      signal.addEventListener('abort', onAbort, { once: true });
      const request: DaemonAgentHostTurnRunRequest = {
        protocol: DAEMON_AGENT_HOST_PROTOCOL,
        kind: 'turn.run',
        turnRunId: params.turnRunId,
        params,
        session: resolution.session,
      };
      if (!this.post(host, request))
        turn.resolve(lostResult(turn, params.turnRunId));
    });
  }

  /**
   * A subagent run (CAN-9909), served only from its launch, resolved through
   * the shared resolver as a turn is: the worker root, the core's admitted
   * approval for this subagent run at its revision, and every billing route.
   * Anything unresolved is refused before a host launches. A reference port
   * with no subagent admission lookup (every build today) refuses every run.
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
    // As for turns: a same-id run may have registered across the await.
    if (this.subagents.has(subagentRunId)) {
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
      return await this.runHelperInSlot(helperRunId, request, signal);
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
    return new Promise<DaemonAgentHelperResult>((resolve) => {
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
      this.helpers.set(helperRunId, {
        host,
        settle: (result) => {
          signal.removeEventListener('abort', onAbort);
          if (grace !== null) clearTimeout(grace);
          grace = null;
          this.helpers.delete(helperRunId);
          resolve(result);
          this.scheduleIdle();
        },
      });
      signal.addEventListener('abort', onAbort, { once: true });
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
        for (const [turnRunId, turn] of [...this.running]) {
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
    const turn = this.running.get(reply.turnRunId);
    if (turn?.host !== host) return false;
    if (reply.kind === 'turn.result') {
      if (!turn.terminal || reply.result.eventCount !== turn.next) return false;
      turn.resolve(reply.result);
      return true;
    }
    const { event } = reply;
    if (turn.terminal || event.sequence !== turn.next) return false;
    turn.next += 1;
    if (event.kind === 'terminal') turn.terminal = true;
    turn.delivered = turn.delivered.then(() => turn.sink(event));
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
    turns: { run: (params, signal, sink) => serving.run(params, signal, sink) },
    subagents: {
      run: (params, signal) => serving.runSubagent(params, signal),
    },
    helpers: {
      run: (helperRunId, helper, signal) =>
        serving.runHelper(helperRunId, helper, signal),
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
