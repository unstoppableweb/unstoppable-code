import { createTurnSessionEvents } from './session-events';
import type { ConnectedExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import {
  pluginFreeSession,
  type PluginFreeSessionIsolation,
} from './plugin-free-session';
import {
  killChildProcessGroup,
  killProcessGroupByPid,
} from '@canopy/execution-engine/node/lib/process-kill';
import {
  configureClaudeProcessRegistry,
  enableClaudeProcessPidPersistence,
  readObservedProcessIdentity,
  reapStaleClaudeProcesses,
} from '@canopy/execution-engine/node/agent-host/process/claude-process-registry';
import {
  configureCodexAppServerProcessRegistry,
  enableCodexAppServerPidPersistence,
  reapStaleCodexAppServerProcesses,
} from '@canopy/execution-engine/node/agent-host/process/codex-app-server-process-registry';
import {
  createClaudeTurnRouting,
  type ClaudeTurnRouting,
} from './claude-turn-routing';
import { getExecutionHarnessForModel } from '../../../model-catalog';
import { appServerReapIdentityOps } from './process-identity';
import {
  canServeLegacyDaemonTurn,
  isDaemonAgentHostRequest,
  isDaemonAgentHostServeRequest,
  isPluginFreeClaudeTurn,
  parseDaemonAgentHostServingMessage,
  type DaemonAgentHelperInput,
  type DaemonAgentHelperResult,
  type DaemonAgentHelperUsage,
  type DaemonAgentHostReapRequest,
  type DaemonAgentHostReply,
  type DaemonAgentHostServingReply,
  type DaemonAgentTurnSession,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  WORKER_AGENT_SUBAGENT_FAILED_CODE,
  WORKER_AGENT_TURN_FAILED_CODE,
  WORKER_AGENT_TURN_PAYLOAD_FORMAT,
  type WorkerAgentSubagentRunParams,
  type WorkerAgentTurnOutcome,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';

/**
 * A PID store over the daemon's slice in memory: the registries read the
 * previous records as their version 1 text, and the rewrite they make after
 * reaping stays here, since the daemon clears its slice itself.
 */
function slicePidStore(text: string): {
  read(): Promise<string>;
  write(text: string): Promise<void>;
} {
  let current = text;
  return {
    read: () => Promise.resolve(current),
    write: (next) => {
      current = next;
      return Promise.resolve();
    },
  };
}

/**
 * Reaps the children the daemon agent host's previous start recorded, from
 * the slice the daemon sent (CAN-9909). This host never opens the PID files
 * and never sees Electron main's records. The registries' module state is
 * per process, and a core daemon serves its hosts in process (8a-H), so
 * reaps in one process run one at a time, each on its own slice.
 */
let reaping: Promise<unknown> = Promise.resolve();
function reap(
  request: DaemonAgentHostReapRequest,
): Promise<DaemonAgentHostReply> {
  const next = reaping.then(() => reapSlice(request));
  reaping = next.catch(() => undefined);
  return next;
}

async function reapSlice(
  request: DaemonAgentHostReapRequest,
): Promise<DaemonAgentHostReply> {
  configureClaudeProcessRegistry({
    store: slicePidStore(
      JSON.stringify({ version: 1, processes: request.cliProcesses }),
    ),
  });
  configureCodexAppServerProcessRegistry({
    store: slicePidStore(
      JSON.stringify({ version: 1, pids: request.appServers.pids }),
    ),
    killChildProcessGroup,
  });
  enableClaudeProcessPidPersistence();
  enableCodexAppServerPidPersistence();
  const cliProcesses = await reapStaleClaudeProcesses();
  const appServers = await reapStaleCodexAppServerProcesses(
    appServerReapIdentityOps({
      recordedAtMs: request.appServers.recordedAtMs,
      readProcessIdentity: readObservedProcessIdentity,
      killProcessTree: (pid) =>
        killProcessGroupByPid(pid, 'SIGKILL', { timeoutMs: 5_000 }),
    }),
  );
  return {
    kind: 'reaped',
    cliProcesses: cliProcesses.length,
    appServers,
  };
}

/** One frame a harness hands the host for a running turn. */
export type DaemonAgentTurnFrame =
  | {
      readonly kind: 'transcript';
      readonly terminal: boolean;
      readonly payload: unknown;
    }
  | {
      readonly kind: 'wait_opened';
      readonly waitId: string;
      readonly waitKind:
        | 'approval'
        | 'question'
        | 'deferred_tools'
        | 'plan_review';
    }
  | {
      readonly kind: 'wait_resolved';
      readonly waitId: string;
      readonly resolution: 'answered' | 'cancelled' | 'expired';
    };

/**
 * What runs a turn inside a serving host (CAN-6995 S5c-1). It receives the
 * run's params and the provider session the launch resolved to, and hands
 * back frames; the host numbers them and adds the accepted and terminal
 * envelopes. No build composes one yet: the provider runtimes come with
 * S5c-2, so a production host fails every turn typed.
 */
export interface DaemonAgentTurnHarness {
  run(input: {
    readonly params: WorkerAgentTurnRunParams;
    readonly session: DaemonAgentTurnSession;
    readonly claudeRouting?: ClaudeTurnRouting;
    readonly signal: AbortSignal;
    readonly emit: (frame: DaemonAgentTurnFrame) => void;
    readonly sessionEvents?: ReturnType<typeof createTurnSessionEvents>;
  }): Promise<Exclude<WorkerAgentTurnOutcome, 'cancelled'>>;
}

/**
 * What runs a subagent inside a serving host (CAN-9909). It receives the
 * run's params, which always carry the portable launch, and settles with the
 * run's outcome; the host answers the daemon with the run's result. No build
 * composes one yet: the delegation runners come with the provider moves, so a
 * production host fails every subagent typed.
 */
export interface DaemonAgentSubagentHarness {
  run(input: {
    readonly params: WorkerAgentSubagentRunParams;
    readonly signal: AbortSignal;
  }): Promise<'completed' | 'failed'>;
}

/**
 * What runs a structured helper inside a serving host (CAN-9909 B2). It
 * settles with the JSON candidates the provider answered with and its usage.
 * Whatever it throws becomes a `provider_failed` reply with the usage the
 * error carries: no error text leaves the host, so nothing the provider or
 * its env (the route's credential) put in a message reaches the daemon.
 */
export interface DaemonAgentHelperHarness {
  run(input: {
    readonly helperRunId: string;
    readonly helper: DaemonAgentHelperInput;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly candidates: readonly unknown[];
    readonly usage: DaemonAgentHelperUsage;
  }>;
  /** The usage a thrown error carries, if any. */
  usageOf?(error: unknown): DaemonAgentHelperUsage;
}

export interface DaemonAgentHostServeOptions {
  /** A projected launch must never fall through to a generic harness. */
  readonly claudeHarness?: {
    run(
      input: Parameters<DaemonAgentTurnHarness['run']>[0] & {
        readonly isolation: PluginFreeSessionIsolation;
      },
    ): ReturnType<DaemonAgentTurnHarness['run']>;
  };
  /** The turn harness; absent, every turn fails typed. */
  readonly harness?: DaemonAgentTurnHarness;
  /** The subagent harness; absent, every subagent run fails typed. */
  readonly subagents?: DaemonAgentSubagentHarness;
  /** The helper harness; absent, every helper run fails as `no_runner`. */
  readonly helpers?: DaemonAgentHelperHarness;
  /**
   * The host's life (CAN-9909 8a-H): once it aborts, every running turn,
   * subagent and helper run is cancelled, as a host process's exit ends
   * them. A host served inside the core daemon aborts it as it stops.
   */
  readonly signal?: AbortSignal;
}

export const DAEMON_AGENT_HOST_NO_HARNESS_MESSAGE =
  'This build composes no provider runtime for the agent host.';

export const DAEMON_AGENT_HOST_NO_SUBAGENT_HARNESS_MESSAGE =
  'This build composes no subagent runtime for the agent host.';

/** One subagent run inside a serving host; its result is its only reply. */
function serveSubagent(
  post: (reply: DaemonAgentHostServingReply) => void,
  running: Map<string, AbortController>,
  subagentRunId: string,
  params: WorkerAgentSubagentRunParams,
  harness: DaemonAgentSubagentHarness | undefined,
): void {
  if (running.has(subagentRunId)) return;
  const controller = new AbortController();
  running.set(subagentRunId, controller);
  let open = true;
  const finish = (
    status: 'completed' | 'failed' | 'cancelled',
    message?: string,
  ): void => {
    if (!open) return;
    open = false;
    running.delete(subagentRunId);
    post({
      kind: 'subagent.result',
      subagentRunId,
      result:
        status === 'failed'
          ? {
              subagentRunId,
              status: 'failed',
              error: {
                code: WORKER_AGENT_SUBAGENT_FAILED_CODE,
                message: message ?? 'The subagent run ended with an error.',
              },
            }
          : { subagentRunId, status },
    });
  };
  if (!harness) {
    finish('failed', DAEMON_AGENT_HOST_NO_SUBAGENT_HARNESS_MESSAGE);
    return;
  }
  controller.signal.addEventListener('abort', () => finish('cancelled'), {
    once: true,
  });
  harness.run({ params, signal: controller.signal }).then(
    (outcome) => finish(outcome),
    () => finish('failed'),
  );
}

/** The run id of a `helper.run` message the host could not read, if any. */
function unreadableHelperRunId(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const kind: unknown = Reflect.get(data, 'kind');
  const id: unknown = Reflect.get(data, 'helperRunId');
  return kind === 'helper.run' &&
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 512
    ? id
    : null;
}

/** One helper run inside a serving host; its result is its only reply. */
function serveHelper(
  post: (reply: DaemonAgentHostServingReply) => void,
  running: Map<string, AbortController>,
  helperRunId: string,
  helper: DaemonAgentHelperInput,
  harness: DaemonAgentHelperHarness | undefined,
): void {
  if (running.has(helperRunId)) return;
  const controller = new AbortController();
  running.set(helperRunId, controller);
  let open = true;
  const finish = (result: DaemonAgentHelperResult): void => {
    if (!open) return;
    open = false;
    running.delete(helperRunId);
    post({ kind: 'helper.result', helperRunId, result });
  };
  if (!harness) {
    finish({ status: 'failed', reason: 'no_runner', usage: {} });
    return;
  }
  controller.signal.addEventListener(
    'abort',
    () => finish({ status: 'cancelled', usage: {} }),
    { once: true },
  );
  harness.run({ helperRunId, helper, signal: controller.signal }).then(
    ({ candidates, usage }) => {
      // Only JSON crosses back; a candidate that is not JSON is dropped.
      const json: unknown[] = [];
      for (const candidate of candidates.slice(0, 4)) {
        try {
          const text = JSON.stringify(candidate);
          if (text !== undefined) json.push(JSON.parse(text));
        } catch {
          // dropped
        }
      }
      finish({ status: 'completed', candidates: json, usage: { ...usage } });
    },
    (error: unknown) =>
      finish({
        status: 'failed',
        reason: 'provider_failed',
        usage: { ...(harness.usageOf?.(error) ?? {}) },
      }),
  );
}

function serveTurns(
  channel: ConnectedExecutionHostChannel,
  options: DaemonAgentHostServeOptions,
): void {
  const running = new Map<string, AbortController>();
  const subagents = new Map<string, AbortController>();
  const helpers = new Map<string, AbortController>();
  const post = (reply: DaemonAgentHostServingReply): void =>
    channel.postMessage(reply);
  options.signal?.addEventListener(
    'abort',
    () => {
      for (const runs of [running, subagents, helpers])
        for (const controller of [...runs.values()]) controller.abort();
    },
    { once: true },
  );
  post({ kind: 'serving' });
  channel.on('message', ({ data }) => {
    const message = parseDaemonAgentHostServingMessage(data);
    // A helper run this host cannot read starts nothing, but still answers
    // its run as failed, so the daemon never waits on it.
    if (!message) {
      const helperRunId = unreadableHelperRunId(data);
      if (helperRunId !== null && !helpers.has(helperRunId))
        post({
          kind: 'helper.result',
          helperRunId,
          result: { status: 'failed', reason: 'provider_failed', usage: {} },
        });
      return;
    }
    // The daemon's refusal of a post starts nothing.
    if (message.kind === 'refused') return;
    if (message.kind === 'turn.cancel') {
      running.get(message.turnRunId)?.abort();
      return;
    }
    if (message.kind === 'subagent.cancel') {
      subagents.get(message.subagentRunId)?.abort();
      return;
    }
    if (message.kind === 'helper.cancel') {
      helpers.get(message.helperRunId)?.abort();
      return;
    }
    if (message.kind === 'helper.run') {
      serveHelper(
        post,
        helpers,
        message.helperRunId,
        message.helper,
        options.helpers,
      );
      return;
    }
    if (message.kind === 'subagent.run') {
      serveSubagent(
        post,
        subagents,
        message.subagentRunId,
        message.params,
        options.subagents,
      );
      return;
    }
    const { turnRunId, params, session } = message;
    if (running.has(turnRunId)) return;
    const controller = new AbortController();
    running.set(turnRunId, controller);
    let sequence = 0;
    let open = true;
    // Opened only once a harness takes the turn, so a refused turn never
    // reports session effects.
    let effects: ReturnType<typeof createTurnSessionEvents> | undefined;
    const claude = params.launch?.claude !== undefined;
    const servable = claude
      ? options.claudeHarness !== undefined && isPluginFreeClaudeTurn(params)
      : canServeLegacyDaemonTurn(params, getExecutionHarnessForModel);
    const event = (
      body:
        | DaemonAgentTurnFrame
        | { kind: 'accepted' }
        | {
            kind: 'terminal';
            outcome: WorkerAgentTurnOutcome;
          },
    ): void => {
      if (!open) return;
      const base = { turnRunId, sequence: sequence++ };
      post({
        kind: 'turn.event',
        turnRunId,
        event:
          body.kind === 'transcript'
            ? {
                ...base,
                kind: 'transcript',
                format: WORKER_AGENT_TURN_PAYLOAD_FORMAT,
                terminal: body.terminal,
                // The daemon validates the payload against the event schema.
                payload: JSON.parse(JSON.stringify(body.payload ?? null)),
              }
            : { ...base, ...body },
      });
    };
    const finish = (
      outcome: WorkerAgentTurnOutcome,
      message?: string,
    ): void => {
      if (!open) return;
      effects?.finish(outcome);
      event({ kind: 'terminal', outcome });
      open = false;
      running.delete(turnRunId);
      const eventCount = sequence;
      post({
        kind: 'turn.result',
        turnRunId,
        result:
          outcome === 'failed'
            ? {
                turnRunId,
                eventCount,
                status: 'failed',
                error: {
                  code: WORKER_AGENT_TURN_FAILED_CODE,
                  message: message ?? 'The chat turn ended with an error.',
                },
              }
            : { turnRunId, eventCount, status: outcome },
      });
    };
    // A replay on the child channel must not manufacture acceptance. Core
    // writes the marker immediately, before it sees any later failure.
    if (!servable) {
      finish('failed');
      return;
    }
    event({ kind: 'accepted' });
    controller.signal.addEventListener('abort', () => finish('cancelled'), {
      once: true,
    });
    type TurnInput = Parameters<DaemonAgentTurnHarness['run']>[0];
    type TurnOutcome = ReturnType<DaemonAgentTurnHarness['run']>;
    const { claudeHarness, harness } = options;
    // A projected launch only ever runs on the plugin-free Claude harness. A
    // host bound to that harness never runs an unprojected Claude turn on
    // its generic harness.
    let dispatch: ((input: TurnInput) => TurnOutcome) | undefined;
    if (claude) {
      if (claudeHarness)
        dispatch = (input): TurnOutcome =>
          claudeHarness.run({ ...input, isolation: pluginFreeSession });
    } else if (
      harness &&
      !(
        claudeHarness &&
        (params.providerId === 'claude' ||
          params.launch?.executionHarness === 'claude')
      )
    )
      dispatch = (input): TurnOutcome => harness.run(input);
    if (!dispatch) {
      finish(
        'failed',
        claude ? undefined : DAEMON_AGENT_HOST_NO_HARNESS_MESSAGE,
      );
      return;
    }
    if (params.providerId === 'claude')
      effects = createTurnSessionEvents(
        { ...params.scope, turnRunId },
        params.turnId,
        (value) => {
          if (open) channel.postMessage(value);
        },
      );
    let outcome: TurnOutcome;
    try {
      const input: TurnInput = {
        params,
        session,
        ...(params.launch?.routing && {
          claudeRouting: createClaudeTurnRouting(params.launch.routing),
        }),
        signal: controller.signal,
        ...(effects && { sessionEvents: effects }),
        emit: (frame) => {
          if (open && frame.kind === 'transcript')
            effects?.observe(frame.payload);
          event(frame);
        },
      };
      outcome = dispatch(input);
    } catch {
      finish('failed');
      return;
    }
    outcome.then(
      (result) => finish(result),
      () => finish('failed'),
    );
  });
}

/**
 * Serves the daemon. A reap request is answered once, then the host exits;
 * a serve request keeps the host running turns, subagent runs and helper
 * runs until the daemon stops it.
 */
export function serveDaemonAgentHost(
  channel: ConnectedExecutionHostChannel,
  options: DaemonAgentHostServeOptions = {},
): void {
  channel.once('message', ({ data }) => {
    if (isDaemonAgentHostServeRequest(data)) {
      serveTurns(channel, options);
      return;
    }
    if (!isDaemonAgentHostRequest(data)) {
      const reply: DaemonAgentHostReply = {
        kind: 'failed',
        reason: 'invalid_request',
      };
      channel.postMessage(reply);
      channel.exit(2);
      return;
    }
    reap(data).then(
      (reply) => {
        channel.postMessage(reply);
        channel.exit(0);
      },
      () => {
        const reply: DaemonAgentHostReply = {
          kind: 'failed',
          reason: 'reap_failed',
        };
        channel.postMessage(reply);
        channel.exit(1);
      },
    );
  });
}
