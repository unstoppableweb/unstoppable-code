import { HelperQuotaError } from '../../../lib/helper-error-usage';
import { randomUUID } from 'node:crypto';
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
import {
  ASK_USER_TIMEOUT_ERROR,
  ASK_USER_TIMEOUT_MS,
} from '../../../lib/canopy-injected-tool-surfaces';
import { appServerReapIdentityOps } from './process-identity';
import {
  canServeLegacyDaemonTurn,
  fixedSteerRefusalReason,
  isDaemonAgentHostRequest,
  isDaemonAgentHostServeRequest,
  isPluginFreeClaudeTurn,
  parseDaemonAgentHostServingMessage,
  type DaemonAgentHelperInput,
  type DaemonAgentHelperResult,
  type DaemonAgentHelperUsage,
  type DaemonAgentHostReapRequest,
  type DaemonAgentHostTurnControlRequest,
  type DaemonAgentHostTurnSteerRequest,
  type DaemonAgentHostReply,
  type DaemonAgentHostServingReply,
  type DaemonAgentTurnSession,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  WORKER_AGENT_HELPER_CONNECTOR_READ_EVENT_BYTES_MAX,
  WORKER_AGENT_HELPER_CONNECTOR_READ_EVENTS_MAX,
  WORKER_AGENT_HELPER_CONNECTOR_READ_TOTAL_BYTES_MAX,
  WORKER_AGENT_SUBAGENT_FAILED_CODE,
  WORKER_AGENT_TURN_FAILED_CODE,
  WORKER_AGENT_TURN_PAYLOAD_FORMAT,
  WORKER_AGENT_TURN_QUESTION_LIMITS,
  WorkerAgentTurnApprovalSchema,
  WorkerAgentTurnQuestionSchema,
  type WorkerAgentHelperConnectorReadUnavailableStatus,
  type WorkerAgentSubagentRunParams,
  type WorkerAgentTurnApproval,
  type WorkerAgentTurnControlResult,
  type WorkerAgentTurnQuestion,
  type WorkerAgentTurnOutcome,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnLaunch,
  type WorkerAgentTurnSteerResult,
} from '@canopy/protocol/canopy-core';
import type { WorkerAgentSubagentOutput } from '@canopy/protocol/canopy-core/worker/agent-subagent-dispatch';
import {
  DaemonParentToolRequests,
  type DaemonTurnDelegationPort,
} from './parent-tools';
import {
  CHAT_INPUT_DELIVERY_FAILURES,
  CHAT_INPUT_REFUSALS,
  chatInputDeliveryFailure,
  chatInputRefusal,
  type ChatInputDeliveryFailureCode,
  type ChatInputRefusalCode,
  type ChatInputWithdrawal,
  type ChatSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell/input-delivery';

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
      readonly question?: WorkerAgentTurnQuestion;
      readonly approval?: WorkerAgentTurnApproval;
    }
  | {
      readonly kind: 'wait_resolved';
      readonly waitId: string;
      readonly resolution: 'answered' | 'cancelled' | 'expired';
    }
  /** What the live turn takes now; the host sends only a change. */
  | ({ readonly kind: 'steering' } & ChatSteeringCapabilities);

/** How a harness steers its live turn; only fixed text crosses (CAN-9909 S1). */
export interface DaemonAgentTurnSteering {
  /** Applies a mode to this provider session alone. */
  setApprovalMode?(
    mode: WorkerAgentTurnLaunch['approval']['mode'],
  ): Promise<void>;
  steer(steer: {
    readonly text: string;
    readonly attemptId: string;
    readonly userMessageId: string;
    readonly target?: { readonly sessionId: string; readonly turnId?: string };
  }): Promise<WorkerAgentTurnSteerResult>;
  /** Absent, a withdrawal answers `unsupported`. */
  withdraw?(attemptId: string): Promise<ChatInputWithdrawal>;
  /** Where a steer lands now; a `target` must match it, turn id included. */
  target():
    | { readonly sessionId: string; readonly turnId?: string }
    | undefined;
}

/** How the person settled a question wait (CAN-9909 S2). */
export type DaemonAgentQuestionResponse =
  | {
      readonly kind: 'answer';
      /** Keyed by each question's id, or its index when it has none. */
      readonly answers: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: 'dismiss' };

/** How the person settled a wait: a question's answer, or an approval's decision. */
type DaemonAgentWaitResponse =
  | DaemonAgentQuestionResponse
  | { readonly kind: 'decide'; readonly decision: 'allow' | 'deny' };

/**
 * A running turn's waits (CAN-9909 S2, S3-i): `openQuestion` opens a
 * `question` wait and settles with the daemon's `turn.control{answerWait}`.
 * It rejects with no wait when the question cannot cross, and with the wait
 * `cancelled` when `signal` aborts or the turn ends first.
 */
export interface DaemonAgentTurnWaits {
  openQuestion(
    question: {
      readonly questions: readonly unknown[];
      readonly toolUseId?: string;
    },
    signal?: AbortSignal,
    /**
     * Unanswered this long (default ASK_USER_TIMEOUT_MS), the wait resolves
     * `expired` and the call rejects with ASK_USER_TIMEOUT_ERROR (S2b-ii).
     */
    deadlineMs?: number,
  ): Promise<DaemonAgentQuestionResponse>;
  /**
   * Opens an `approval` wait (CAN-9909 S3-i): `allow` only on an explicit
   * allow answered on it; a deny, dismissal, cancel or the turn's end is
   * `deny`. It rejects with no wait when the approval cannot cross.
   */
  openApproval?(
    approval: WorkerAgentTurnApproval,
    signal?: AbortSignal,
  ): Promise<'allow' | 'deny'>;
}

/** Whether answers name exactly the open questions, each in the answer shape. */
function answersFit(
  keys: readonly string[],
  answers: Readonly<Record<string, unknown>>,
): boolean {
  if (Object.keys(answers).length !== keys.length) return false;
  return keys.every((key) => {
    const value: unknown = Object.prototype.hasOwnProperty.call(answers, key)
      ? answers[key]
      : undefined;
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      return false;
    const selectedOptions: unknown = Reflect.get(value, 'selectedOptions');
    const freeformText: unknown = Reflect.get(value, 'freeformText');
    return (
      Object.keys(value).every((name) =>
        ['selectedOptions', 'freeformText'].includes(name),
      ) &&
      Array.isArray(selectedOptions) &&
      selectedOptions.every((option) => typeof option === 'string') &&
      (freeformText === undefined || typeof freeformText === 'string')
    );
  });
}

/** A JSON copy of a value within `maxBytes`, else undefined (never parsed). */
function jsonCopy(value: unknown, maxBytes: number): unknown {
  try {
    const text = JSON.stringify(value);
    return text === undefined || Buffer.byteLength(text) > maxBytes
      ? undefined
      : JSON.parse(text);
  } catch {
    return undefined;
  }
}

type TurnControlReply =
  | { readonly result: WorkerAgentTurnControlResult }
  | { readonly error: 'unavailable' | 'invalid_answers' };
type TurnSteerReply =
  | { readonly result: WorkerAgentTurnSteerResult }
  | { readonly error: 'unavailable' | 'generation_stale' };

const refused = (
  attemptId: string,
  code: ChatInputRefusalCode,
  fallback?: 'ordinary',
  reason?: string,
): TurnSteerReply => {
  const refusal = chatInputRefusal(code);
  const result = {
    kind: 'rejected',
    attemptId,
    reason: fixedSteerRefusalReason(refusal, reason, fallback),
  } as const;
  return { result: { ...result, refusal, ...(fallback && { fallback }) } };
};
const unconfirmed = (
  attemptId: string,
  code: ChatInputDeliveryFailureCode,
): TurnSteerReply => {
  const failure = chatInputDeliveryFailure(code);
  return {
    result: { kind: 'unknown', attemptId, reason: failure.summary, failure },
  };
};

/** The provider's answer with only fixed text crossing. */
function steerReply(
  attemptId: string,
  result: WorkerAgentTurnSteerResult,
): TurnSteerReply {
  if (result.attemptId !== attemptId)
    return unconfirmed(attemptId, 'transport-error');
  if (result.kind === 'accepted') {
    const { providerTurnId } = result;
    const accepted = { kind: 'accepted', attemptId } as const;
    return {
      result: { ...accepted, ...(providerTurnId && { providerTurnId }) },
    };
  }
  // Only a known refusal with no failure is a rejection; a rejection that
  // also claims a failure fails closed, with no ordinary fallback.
  if (result.kind === 'pending')
    return unconfirmed(attemptId, 'delivery-deadline');
  const { refusal, failure } = result;
  if (
    result.kind === 'rejected' &&
    refusal &&
    !failure &&
    typeof refusal.code === 'string' &&
    Object.prototype.hasOwnProperty.call(CHAT_INPUT_REFUSALS, refusal.code)
  )
    return refused(attemptId, refusal.code, result.fallback, result.reason);
  // No known refusal: the provider may still have taken it.
  const known =
    failure &&
    typeof failure.code === 'string' &&
    Object.prototype.hasOwnProperty.call(
      CHAT_INPUT_DELIVERY_FAILURES,
      failure.code,
    );
  return unconfirmed(attemptId, known ? failure.code : 'transport-error');
}

/**
 * What runs a turn inside a serving host (CAN-6995 S5c-1). It receives the
 * run's params and the provider session the launch resolved to, and hands
 * back frames; the host numbers them and adds the accepted and terminal
 * envelopes. It runs only once the daemon spent the run's enqueue
 * permission (AQ-5b1), and calls `accepted` when the provider took the
 * prompt: the host's only source of acceptance. Frames before it are
 * dropped. The in-process host composes the Codex one (CAN-9909 G0-3a);
 * a turn no composed harness serves fails typed.
 */
export interface DaemonAgentTurnHarness {
  /**
   * Why this harness refuses the turn, if it does. Checked before the host
   * posts ready, so a refused turn spends no permission and starts nothing.
   */
  refusal?(params: WorkerAgentTurnRunParams): string | null;
  run(input: {
    readonly params: WorkerAgentTurnRunParams;
    readonly session: DaemonAgentTurnSession;
    readonly claudeRouting?: ClaudeTurnRouting;
    readonly signal: AbortSignal;
    readonly emit: (frame: DaemonAgentTurnFrame) => void;
    readonly accepted: () => void;
    readonly sessionEvents?: ReturnType<typeof createTurnSessionEvents>;
    /** The turn's question waits; the host always supplies them. */
    readonly waits?: DaemonAgentTurnWaits;
    /** Binds the live turn's steering (CAN-9909 S1); the host supplies it. */
    readonly bindSteering?: (steering: DaemonAgentTurnSteering) => void;
    /**
     * CAN-9909 B5a: the run's delegation parent in the daemon; the host
     * always supplies it, and the daemon decides whether it offers tools.
     */
    readonly delegation?: DaemonTurnDelegationPort;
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
  }): Promise<DaemonAgentSubagentOutcome>;
}

/** A child's outcome, with what it answered when the harness collected it (CAN-9909). */
export type DaemonAgentSubagentOutcome =
  | 'completed'
  | 'failed'
  | {
      readonly status: 'completed' | 'failed';
      readonly output: WorkerAgentSubagentOutput;
    };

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
    /** Captures raw SDK events in order for a connector-read helper. */
    readonly onEvent?: (event: unknown) => void;
  }): Promise<{
    readonly candidates: readonly unknown[];
    readonly usage: DaemonAgentHelperUsage;
  }>;
  /** The usage a thrown error carries, if any. */
  usageOf?(error: unknown): DaemonAgentHelperUsage;
  /** The connector-read init status of a thrown unavailability error, if any. */
  connectorReadUnavailableOf?(
    error: unknown,
  ): WorkerAgentHelperConnectorReadUnavailableStatus | undefined;
}

export interface DaemonAgentHostServeOptions {
  /** A projected launch must never fall through to a generic harness. */
  readonly claudeHarness?: {
    /**
     * Awaited before the host posts ready (G0-3b-2b): null, or why the
     * harness refuses the turn. Its wait spends no permission, so the
     * daemon's acceptance clock starts only once the turn can start.
     */
    prepare?(
      params: WorkerAgentTurnRunParams,
      signal: AbortSignal,
    ): Promise<string | null>;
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
    output?: WorkerAgentSubagentOutput,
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
              ...(output && { output }),
            }
          : status === 'completed'
            ? { subagentRunId, status, ...(output && { output }) }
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
    (outcome) =>
      typeof outcome === 'string'
        ? finish(outcome)
        : finish(outcome.status, undefined, outcome.output),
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
  const isConnectorRead = helper.connectorRead !== undefined;
  const events: unknown[] = [];
  let eventBytes = 0;
  let eventsOverflowed = false;
  controller.signal.addEventListener(
    'abort',
    () =>
      finish({
        status: 'cancelled',
        usage: {},
        ...(isConnectorRead && { events }),
      }),
    { once: true },
  );
  // SDK user tool-result events carry a duplicate top-level `tool_use_result`
  // copy alongside `message.content`. Drop the duplicate copy so large Gmail
  // search pages stay well within wire bounds without losing any reader field.
  const trimConnectorReadEvent = (event: unknown): unknown => {
    if (
      typeof event !== 'object' ||
      event === null ||
      Array.isArray(event) ||
      !('tool_use_result' in event)
    )
      return event;
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(event)) {
      if (key !== 'tool_use_result') copy[key] = value;
    }
    return copy;
  };
  const onEvent = (event: unknown): void => {
    if (events.length >= WORKER_AGENT_HELPER_CONNECTOR_READ_EVENTS_MAX) {
      eventsOverflowed = true;
      return;
    }
    let text: string | undefined;
    try {
      text = JSON.stringify(trimConnectorReadEvent(event));
    } catch {
      eventsOverflowed = true;
      return;
    }
    if (text === undefined) return;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (
      bytes > WORKER_AGENT_HELPER_CONNECTOR_READ_EVENT_BYTES_MAX ||
      eventBytes + bytes > WORKER_AGENT_HELPER_CONNECTOR_READ_TOTAL_BYTES_MAX
    ) {
      eventsOverflowed = true;
      return;
    }
    eventBytes += bytes;
    events.push(JSON.parse(text));
  };
  harness
    .run({
      helperRunId,
      helper,
      signal: controller.signal,
      ...(isConnectorRead && { onEvent }),
    })
    .then(
      ({ candidates, usage }) => {
        if (isConnectorRead && eventsOverflowed) {
          finish({
            status: 'failed',
            reason: 'connector_read_events_overflow',
            usage: { ...usage },
            events,
          });
          return;
        }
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
        finish({
          status: 'completed',
          candidates: json,
          usage: { ...usage },
          ...(isConnectorRead && { events }),
        });
      },
      (error: unknown) => {
        const usage = { ...(harness.usageOf?.(error) ?? {}) };
        const unavailableStatus = isConnectorRead
          ? harness.connectorReadUnavailableOf?.(error)
          : undefined;
        if (unavailableStatus !== undefined) {
          finish({
            status: 'failed',
            reason: 'connector_read_unavailable',
            unavailableStatus,
            usage,
            events,
          });
          return;
        }
        finish({
          status: 'failed',
          reason:
            isConnectorRead && eventsOverflowed
              ? 'connector_read_events_overflow'
              : error instanceof HelperQuotaError
                ? 'provider_usage_limit'
                : 'provider_failed',
          usage,
          ...(isConnectorRead && { events }),
        });
      },
    );
}

function serveTurns(
  channel: ConnectedExecutionHostChannel,
  options: DaemonAgentHostServeOptions,
): void {
  const running = new Map<string, AbortController>();
  // The R4 binding of each running turn (AQ-5b1).
  const gates = new Map<
    string,
    { consume(generation: number): void; revoke(): void }
  >();
  const subagents = new Map<string, AbortController>();
  const helpers = new Map<string, AbortController>();
  // The controls of each started turn (CAN-9909 S2).
  const controls = new Map<
    string,
    (
      control: DaemonAgentHostTurnControlRequest['control'],
    ) => TurnControlReply | Promise<TurnControlReply>
  >();
  // The steers of each started turn (CAN-9909 S1).
  const steers = new Map<
    string,
    (steer: DaemonAgentHostTurnSteerRequest['steer']) => Promise<TurnSteerReply>
  >();
  const post = (reply: DaemonAgentHostServingReply): void =>
    channel.postMessage(reply);
  // CAN-9909 B5a: the parent turns' delegation tool requests to the daemon.
  const parentTools = new DaemonParentToolRequests(post);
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
    if (message.kind === 'turn.tools' || message.kind === 'turn.tool.result') {
      parentTools.settle(message);
      return;
    }
    if (message.kind === 'turn.cancel') {
      running.get(message.turnRunId)?.abort();
      return;
    }
    if (message.kind === 'turn.control') {
      const { turnRunId, requestId } = message;
      const base = {
        kind: 'turn.control.result',
        turnRunId,
        requestId,
      } as const;
      void Promise.resolve(controls.get(turnRunId)?.(message.control)).then(
        (reply) => {
          if (!reply) post({ ...base, error: 'run_not_found' });
          else if ('error' in reply) post({ ...base, error: reply.error });
          else post({ ...base, result: reply.result });
        },
      );
      return;
    }
    if (message.kind === 'turn.steer') {
      const { turnRunId, requestId } = message;
      const base = { kind: 'turn.steer.result', turnRunId, requestId } as const;
      const steer = steers.get(turnRunId);
      if (!steer) post({ ...base, error: 'run_not_found' });
      else
        void steer(message.steer).then((reply) => post({ ...base, ...reply }));
      return;
    }
    if (message.kind === 'turn.consume') {
      gates.get(message.turnRunId)?.consume(message.generation);
      return;
    }
    if (message.kind === 'turn.revoke') {
      gates.get(message.turnRunId)?.revoke();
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
    const { turnRunId, params, session, attempt } = message;
    if (running.has(turnRunId)) return;
    const controller = new AbortController();
    running.set(turnRunId, controller);
    let sequence = 0;
    let open = true;
    // Opened only once a harness takes the turn, so a refused turn never
    // reports session effects.
    let effects: ReturnType<typeof createTurnSessionEvents> | undefined;
    // Open waits, each settled once (CAN-9909 S2, S3-i); a question's
    // answer keys, none on an approval.
    const waits = new Map<
      string,
      {
        readonly keys?: readonly string[];
        /**
         * A question's deadline on the monotonic clock (`performance.now()`,
         * S2b-ii), like its timer; an answer at or after it is late.
         */
        readonly expiresAt?: number;
        settle(
          response: DaemonAgentWaitResponse | null,
          expired?: boolean,
        ): void;
      }
    >();
    // The bound steering and what it last said the turn takes (CAN-9909 S1).
    let steering: DaemonAgentTurnSteering | undefined;
    let capabilities: ChatSteeringCapabilities | undefined;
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
      // An open wait ends before the terminal envelope.
      for (const wait of [...waits.values()]) wait.settle(null);
      controls.delete(turnRunId);
      steers.delete(turnRunId);
      effects?.finish(outcome);
      event({ kind: 'terminal', outcome });
      open = false;
      running.delete(turnRunId);
      gates.delete(turnRunId);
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
    // A refused turn never posts ready: the daemon spends no permission on it.
    if (!servable) {
      finish('failed');
      return;
    }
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
    const refusal = dispatch && !claude ? harness?.refusal?.(params) : null;
    if (!dispatch || refusal) {
      finish(
        'failed',
        refusal || (claude ? undefined : DAEMON_AGENT_HOST_NO_HARNESS_MESSAGE),
      );
      return;
    }
    const run = dispatch;
    // Prepared: abort (cancel, revoke or the host's end) before consume
    // starts nothing; only a matching consume hands the prompt over, once.
    let consumed = false;
    let accepted = false;
    controller.signal.addEventListener('abort', () => finish('cancelled'), {
      once: true,
    });
    const openQuestion: DaemonAgentTurnWaits['openQuestion'] = (
      question,
      signal,
      deadlineMs,
    ) => {
      const body = WorkerAgentTurnQuestionSchema.safeParse(
        jsonCopy(
          {
            questions: question.questions,
            ...(question.toolUseId !== undefined && {
              toolUseId: question.toolUseId,
            }),
          },
          WORKER_AGENT_TURN_QUESTION_LIMITS.bytes,
        ),
      );
      const keys = (body.data?.questions ?? []).map((entry, index) => {
        const key: unknown = Reflect.get(Object(entry), 'id');
        return typeof key === 'string' && key.length > 0 ? key : String(index);
      });
      // A question that cannot cross, or whose answers could not name each
      // question once, opens no wait: the tool fails closed.
      if (
        !open ||
        !accepted ||
        !body.success ||
        signal?.aborted ||
        new Set(keys).size !== keys.length ||
        keys.some((key) => key.length > 512)
      )
        return Promise.reject(new Error('The question cannot be asked.'));
      const waitId = randomUUID();
      return new Promise((resolve, reject) => {
        const settled = new AbortController();
        const timeoutMs = deadlineMs ?? ASK_USER_TIMEOUT_MS;
        const wait = {
          keys,
          expiresAt: performance.now() + timeoutMs,
          settle: (
            response: DaemonAgentWaitResponse | null,
            expired = false,
          ): void => {
            if (!waits.delete(waitId)) return;
            settled.abort();
            event({
              kind: 'wait_resolved',
              waitId,
              resolution:
                response?.kind === 'answer'
                  ? 'answered'
                  : expired
                    ? 'expired'
                    : 'cancelled',
            });
            // Routing gives a question wait no decision.
            if (response && response.kind !== 'decide') resolve(response);
            else
              reject(
                new Error(
                  expired ? ASK_USER_TIMEOUT_ERROR : 'The question wait ended.',
                ),
              );
          },
        };
        waits.set(waitId, wait);
        // An answer after expiry finds the wait gone: `not_open`.
        const timer = setTimeout(() => wait.settle(null, true), timeoutMs);
        timer.unref?.();
        settled.signal.addEventListener('abort', () => clearTimeout(timer), {
          once: true,
        });
        signal?.addEventListener('abort', () => wait.settle(null), {
          once: true,
          signal: settled.signal,
        });
        event({
          kind: 'wait_opened',
          waitId,
          waitKind: 'question',
          question: body.data,
        });
      });
    };
    const openApproval: NonNullable<DaemonAgentTurnWaits['openApproval']> = (
      approval,
      signal,
    ) => {
      const body = WorkerAgentTurnApprovalSchema.safeParse(
        jsonCopy(approval, WORKER_AGENT_TURN_QUESTION_LIMITS.bytes),
      );
      if (!open || !accepted || !body.success || signal?.aborted)
        return Promise.reject(new Error('The approval cannot be asked.'));
      const waitId = randomUUID();
      // Only an explicit allow answered on the wait allows; any other
      // ending, a cancel or the turn's end included, denies.
      return new Promise((resolve) => {
        const settled = new AbortController();
        const wait = {
          settle: (response: DaemonAgentWaitResponse | null): void => {
            if (!waits.delete(waitId)) return;
            settled.abort();
            const decided = response?.kind === 'decide';
            event({
              kind: 'wait_resolved',
              waitId,
              resolution: decided ? 'answered' : 'cancelled',
            });
            resolve(
              decided && response.decision === 'allow' ? 'allow' : 'deny',
            );
          },
        };
        waits.set(waitId, wait);
        signal?.addEventListener('abort', () => wait.settle(null), {
          once: true,
          signal: settled.signal,
        });
        event({
          kind: 'wait_opened',
          waitId,
          waitKind: 'approval',
          approval: body.data,
        });
      });
    };
    const withdraw = async (attemptId: string): Promise<TurnControlReply> => {
      if (!steering) return { error: 'unavailable' };
      const reason = 'The provider could not confirm the withdrawal.';
      const answer = steering.withdraw
        ? await Promise.resolve(attemptId)
            .then(steering.withdraw.bind(steering))
            .catch(() => null)
        : ({ kind: 'unsupported', attemptId } as const);
      // Rebuilt by kind for this attempt only: no other field or text crosses.
      const own = answer?.attemptId === attemptId ? answer : null;
      const withdrawal: ChatInputWithdrawal =
        own?.kind === 'withdrawn'
          ? { kind: 'withdrawn', attemptId, evidenceId: own.evidenceId }
          : own?.kind === 'picked-up' || own?.kind === 'unsupported'
            ? { kind: own.kind, attemptId }
            : { kind: 'unconfirmed', attemptId, reason };
      return { result: { kind: 'withdraw', withdrawal } };
    };
    const start = (): void => {
      steers.set(turnRunId, async (request) => {
        const { attemptId, expected } = request;
        if (!steering || !capabilities) return { error: 'unavailable' };
        if (expected.generation !== capabilities.generation)
          return { error: 'generation_stale' };
        // The host cannot redeem a handoff fence across the process.
        if (request.handoff) return refused(attemptId, 'steering-unavailable');
        if (!capabilities.steer) return refused(attemptId, 'not-steerable');
        const want = expected.target;
        const live = want && steering.target();
        if (
          want &&
          (want.sessionId !== live?.sessionId ||
            (want.turnId !== undefined && want.turnId !== live.turnId))
        )
          return refused(attemptId, 'turn-id-mismatch');
        const steer = steering.steer.bind(steering, {
          text: request.text,
          attemptId,
          userMessageId: request.userMessageId,
          ...(expected.target && { target: expected.target }),
        });
        return Promise.resolve()
          .then(() => steer())
          .then(
            (result) => steerReply(attemptId, result),
            () => unconfirmed(attemptId, 'transport-error'),
          );
      });
      // Serialize at the actual provider, even if an earlier RPC timed out.
      let modeTail = Promise.resolve();
      controls.set(turnRunId, (control) => {
        if (control.kind === 'approvalMode') {
          const apply = modeTail
            .then(async (): Promise<TurnControlReply> => {
              if (
                !open ||
                !accepted ||
                controller.signal.aborted ||
                !steering?.setApprovalMode
              )
                return { error: 'unavailable' };
              await steering.setApprovalMode(control.mode);
              return { result: { kind: 'approvalMode', mode: control.mode } };
            })
            .catch((): TurnControlReply => ({ error: 'unavailable' }));
          modeTail = apply.then(() => undefined);
          return apply;
        }
        if (control.kind === 'withdraw') return withdraw(control.attemptId);
        if (control.kind !== 'answerWait') return { error: 'unavailable' };
        const wait = waits.get(control.waitId);
        if (!wait)
          return { result: { kind: 'answerWait', outcome: 'not_open' } };
        // Past its deadline the wait expires first, even if the timer has
        // not run yet: a late answer never settles it.
        if (
          wait.expiresAt !== undefined &&
          wait.expiresAt <= performance.now()
        ) {
          wait.settle(null, true);
          return { result: { kind: 'answerWait', outcome: 'not_open' } };
        }
        // A question takes answers, an approval a decision; both a dismissal.
        if (
          control.response.kind === (wait.keys ? 'decide' : 'answer') ||
          (control.response.kind === 'answer' &&
            !answersFit(wait.keys ?? [], control.response.answers))
        )
          return { error: 'invalid_answers' };
        wait.settle(control.response);
        return { result: { kind: 'answerWait', outcome: 'settled' } };
      });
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
          delegation: parentTools.port(turnRunId, controller.signal),
          ...(effects && { sessionEvents: effects }),
          waits: { openQuestion, openApproval },
          bindSteering: (bound) => {
            steering ??= bound;
          },
          // Acceptance only when the provider took the prompt (R4:75).
          accepted: () => {
            if (open && !accepted) {
              accepted = true;
              event({ kind: 'accepted' });
            }
          },
          emit: (frame) => {
            if (!accepted) return;
            if (open && frame.kind === 'transcript')
              effects?.observe(frame.payload);
            if (frame.kind !== 'steering') return event(frame);
            // Advertise cancellation for turns bound to a durable attempt.
            // Legacy unbound calls have no desktop session to target.
            const next: ChatSteeringCapabilities = {
              provider: frame.provider,
              generation: frame.generation,
              steer: frame.steer,
              withdraw: frame.withdraw && steering?.withdraw !== undefined,
              interrupt: attempt !== undefined,
              ...(frame.steerBlockedReason && {
                steerBlockedReason: frame.steerBlockedReason,
              }),
            };
            // Only a change crosses; the daemon validates the envelope.
            if (!open || JSON.stringify(next) === JSON.stringify(capabilities))
              return;
            capabilities = next;
            event({ kind: 'steering', ...next });
          },
        };
        outcome = run(input);
      } catch {
        finish('failed');
        return;
      }
      outcome.then(
        (result) => finish(result),
        () => finish('failed'),
      );
    };
    gates.set(turnRunId, {
      consume: (generation) => {
        if (!open || consumed) return;
        // Fail closed and say so: a stale permission starts nothing.
        if (generation !== (attempt?.generation ?? 0)) {
          post({
            kind: 'turn.consume.refused',
            turnRunId,
            reason: 'generation_mismatch',
          });
          return;
        }
        consumed = true;
        start();
      },
      revoke: () => {
        if (!open) return;
        post({ kind: 'turn.revoked', turnRunId, consumed });
        controller.abort();
      },
    });
    const prepared = claude
      ? claudeHarness?.prepare?.(params, controller.signal)
      : undefined;
    if (!prepared) {
      post({ kind: 'turn.ready', turnRunId });
      return;
    }
    // A refusal says why and spends nothing; a cancel meanwhile ended it.
    prepared.then(
      (refusal) => {
        if (!open) return;
        if (refusal) finish('failed', refusal);
        else post({ kind: 'turn.ready', turnRunId });
      },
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
