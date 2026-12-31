import { HelperQuotaError } from '../../../lib/helper-error-usage';
import type { AcceptUserAnswer } from '../../canopy-tools/executor-ports';
import { randomUUID } from 'node:crypto';
import { reportsTurnFailure } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import { createTurnSessionEvents } from './session-events';
import { agentStartFailure } from './turn-start-failure';
import type { ConnectedExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import type { ClaudeTurnIsolation } from './plugin-capable-session';
import { pluginFreeSession } from './plugin-free-session';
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
  claudeTurnRoutingOf,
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
  type DaemonAgentCodexThreadFork,
  type DaemonAgentCodexThreadForkResult,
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
  WORKER_AGENT_TURN_HISTORY_UNAVAILABLE,
  WORKER_AGENT_TURN_SESSION_MISSING,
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
  | ({ readonly kind: 'steering' } & ChatSteeringCapabilities);

export interface DaemonAgentTurnSteering {
  setApprovalMode?(
    mode: WorkerAgentTurnLaunch['approval']['mode'],
  ): Promise<void>;
  steer(steer: {
    readonly text: string;
    readonly attemptId: string;
    readonly userMessageId: string;
    readonly target?: { readonly sessionId: string; readonly turnId?: string };
  }): Promise<WorkerAgentTurnSteerResult>;
  withdraw?(attemptId: string): Promise<ChatInputWithdrawal>;
  target():
    | { readonly sessionId: string; readonly turnId?: string }
    | undefined;
}

export type DaemonAgentQuestionResponse =
  | {
      readonly kind: 'answer';
      readonly answers: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: 'dismiss' };

type DaemonAgentWaitResponse =
  | DaemonAgentQuestionResponse
  | { readonly kind: 'decide'; readonly decision: 'allow' | 'deny' };

export { questionAnswers } from './turn-questions';

export interface DaemonAgentTurnWaits {
  openQuestion(
    question: {
      readonly questions: readonly unknown[];
      readonly toolUseId?: string;
    },
    signal?: AbortSignal,
    deadlineMs?: number,
    accept?: AcceptUserAnswer,
  ): Promise<DaemonAgentQuestionResponse>;
  openApproval?(
    approval: WorkerAgentTurnApproval,
    signal?: AbortSignal,
  ): Promise<'allow' | 'deny'>;
}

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
  const known =
    failure &&
    typeof failure.code === 'string' &&
    Object.prototype.hasOwnProperty.call(
      CHAT_INPUT_DELIVERY_FAILURES,
      failure.code,
    );
  return unconfirmed(attemptId, known ? failure.code : 'transport-error');
}

export class DaemonAgentTurnRefusedError extends Error {}

export const DAEMON_TURN_PAYER_LOST_MESSAGE =
  'The connection that pays for this message was lost before the agent started, so nothing was sent. Send your message again.';

export const TURN_START_GIVEN_UP = new Error(
  'The agent took too long to start this turn.',
);

export type DaemonAgentHarnessOutcome =
  | WorkerAgentTurnOutcome
  | typeof WORKER_AGENT_TURN_SESSION_MISSING
  | typeof WORKER_AGENT_TURN_HISTORY_UNAVAILABLE;

export interface DaemonAgentTurnHarness {
  refusal?(params: WorkerAgentTurnRunParams): string | null;
  prepare?(
    params: WorkerAgentTurnRunParams,
    signal: AbortSignal,
  ): Promise<string | null> | undefined;
  close?(): Promise<void>;
  run(input: {
    readonly params: WorkerAgentTurnRunParams;
    readonly session: DaemonAgentTurnSession;
    readonly claudeRouting?: ClaudeTurnRouting;
    readonly signal: AbortSignal;
    readonly continues?: true;
    readonly emit: (frame: DaemonAgentTurnFrame) => void;
    readonly accepted: () => void;
    readonly stopping?: (stopped: Promise<unknown>) => void;
    readonly sessionEvents?: ReturnType<typeof createTurnSessionEvents>;
    readonly waits?: DaemonAgentTurnWaits;
    readonly bindSteering?: (steering: DaemonAgentTurnSteering) => void;
    readonly delegation?: DaemonTurnDelegationPort;
  }): Promise<DaemonAgentHarnessOutcome>;
}

export interface DaemonAgentSubagentHarness {
  run(input: {
    readonly params: WorkerAgentSubagentRunParams;
    readonly signal: AbortSignal;
  }): Promise<DaemonAgentSubagentOutcome>;
}

export type DaemonAgentSubagentOutcome =
  | 'completed'
  | 'failed'
  | {
      readonly status: 'completed' | 'failed';
      readonly output: WorkerAgentSubagentOutput;
    };

export interface DaemonAgentHelperHarness {
  run(input: {
    readonly helperRunId: string;
    readonly helper: DaemonAgentHelperInput;
    readonly signal: AbortSignal;
    readonly onEvent?: (event: unknown) => void;
  }): Promise<{
    readonly candidates: readonly unknown[];
    readonly usage: DaemonAgentHelperUsage;
  }>;
  usageOf?(error: unknown): DaemonAgentHelperUsage;
  connectorReadUnavailableOf?(
    error: unknown,
  ): WorkerAgentHelperConnectorReadUnavailableStatus | undefined;
}

export interface DaemonAgentHostServeOptions {
  readonly claudeHarness?: {
    prepare?(
      params: WorkerAgentTurnRunParams,
      signal: AbortSignal,
    ): Promise<string | null>;
    run(
      input: Parameters<DaemonAgentTurnHarness['run']>[0] & {
        readonly isolation: ClaudeTurnIsolation;
      },
    ): ReturnType<DaemonAgentTurnHarness['run']>;
  };
  readonly harness?: DaemonAgentTurnHarness;
  readonly executionHarness?: Parameters<typeof canServeLegacyDaemonTurn>[1];
  readonly subagents?: DaemonAgentSubagentHarness;
  readonly helpers?: DaemonAgentHelperHarness;
  readonly forkCodexThread?: (
    fork: DaemonAgentCodexThreadFork,
  ) => Promise<string>;
  readonly signal?: AbortSignal;
}

export const DAEMON_AGENT_HOST_NO_HARNESS_MESSAGE =
  'This build composes no provider runtime for the agent host.';

export const DAEMON_AGENT_HOST_NO_SUBAGENT_HARNESS_MESSAGE =
  'This build composes no subagent runtime for the agent host.';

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

function serveCodexThreadFork(
  post: (reply: DaemonAgentHostServingReply) => void,
  forkId: string,
  fork: DaemonAgentCodexThreadFork,
  run: DaemonAgentHostServeOptions['forkCodexThread'],
): void {
  const finish = (result: DaemonAgentCodexThreadForkResult): void =>
    post({ kind: 'codexThread.fork.result', forkId, result });
  if (!run) {
    finish({ status: 'failed', errorName: 'NoRunner' });
    return;
  }
  run(fork).then(
    (threadId) => finish({ status: 'completed', threadId }),
    (error: unknown) =>
      finish({
        status: 'failed',
        errorName: error instanceof Error && error.name ? error.name : 'Error',
      }),
  );
}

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
        const json: unknown[] = [];
        for (const candidate of candidates.slice(0, 4)) {
          try {
            const text = JSON.stringify(candidate);
            if (text !== undefined) json.push(JSON.parse(text));
          } catch {}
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
  const gates = new Map<
    string,
    { consume(generation: number): void; revoke(): void }
  >();
  const subagents = new Map<string, AbortController>();
  const helpers = new Map<string, AbortController>();
  const controls = new Map<
    string,
    (
      control: DaemonAgentHostTurnControlRequest['control'],
    ) => TurnControlReply | Promise<TurnControlReply>
  >();
  const steers = new Map<
    string,
    (steer: DaemonAgentHostTurnSteerRequest['steer']) => Promise<TurnSteerReply>
  >();
  const post = (reply: DaemonAgentHostServingReply): void =>
    channel.postMessage(reply);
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
    if (message.kind === 'refused') return;
    if (message.kind === 'turn.tools' || message.kind === 'turn.tool.result') {
      parentTools.settle(message);
      return;
    }
    if (message.kind === 'turn.cancel') {
      running
        .get(message.turnRunId)
        ?.abort(message.whenStopped ? TURN_START_GIVEN_UP : undefined);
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
    if (message.kind === 'codexThread.fork') {
      serveCodexThreadFork(
        post,
        message.forkId,
        message.fork,
        options.forkCodexThread,
      );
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
    const { turnRunId, params, session, attempt, confirmsConsume } = message;
    if (running.has(turnRunId)) return;
    const controller = new AbortController();
    running.set(turnRunId, controller);
    let sequence = 0;
    let open = true;
    let effects: ReturnType<typeof createTurnSessionEvents> | undefined;
    const waits = new Map<
      string,
      {
        readonly keys?: readonly string[];
        readonly expiresAt?: number;
        readonly accept?: AcceptUserAnswer;
        settle(
          response: DaemonAgentWaitResponse | null,
          expired?: boolean,
        ): void;
      }
    >();
    let steering: DaemonAgentTurnSteering | undefined;
    let capabilities: ChatSteeringCapabilities | undefined;
    const claude = params.launch?.claude !== undefined;
    const servable = claude
      ? options.claudeHarness !== undefined && isPluginFreeClaudeTurn(params)
      : canServeLegacyDaemonTurn(
          params,
          options.executionHarness ?? getExecutionHarnessForModel,
        );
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
                payload: JSON.parse(JSON.stringify(body.payload ?? null)),
              }
            : { ...base, ...body },
      });
    };
    const finish = (
      outcome: WorkerAgentTurnOutcome,
      message?: string,
      reason?: Exclude<DaemonAgentHarnessOutcome, WorkerAgentTurnOutcome>,
    ): void => {
      if (!open) return;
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
                  ...(reason && { reason }),
                },
              }
            : { turnRunId, eventCount, status: outcome },
      });
    };
    if (!servable) {
      finish('failed');
      return;
    }
    type TurnInput = Parameters<DaemonAgentTurnHarness['run']>[0];
    type TurnOutcome = ReturnType<DaemonAgentTurnHarness['run']>;
    const { claudeHarness, harness } = options;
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
    let consumed = false;
    let begun = false;
    let accepted = false;
    const stops: Promise<unknown>[] = [];
    const givenUp = (): boolean =>
      begun && controller.signal.reason === TURN_START_GIVEN_UP;
    controller.signal.addEventListener(
      'abort',
      () => {
        if (!givenUp()) finish('cancelled');
      },
      { once: true },
    );
    const openQuestion: DaemonAgentTurnWaits['openQuestion'] = (
      question,
      signal,
      deadlineMs,
      accept,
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
      if (!open || signal?.aborted)
        return Promise.reject(new Error('The question wait ended.'));
      if (
        !accepted ||
        !body.success ||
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
          ...(accept && { accept }),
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
    const accepting = new Set<string>();
    const acceptAnswer = async (
      waitId: string,
      accept: AcceptUserAnswer,
      settle: (response: DaemonAgentQuestionResponse | null) => void,
      response: DaemonAgentQuestionResponse,
    ): Promise<TurnControlReply> => {
      if (accepting.has(waitId)) return { error: 'unavailable' };
      accepting.add(waitId);
      try {
        const undo = await accept();
        const waiting = waits.has(waitId);
        if (undo && !waiting) await undo();
        const settled = undo !== null && waiting;
        settle(settled ? response : null);
        return {
          result: {
            kind: 'answerWait',
            outcome: settled ? 'settled' : 'not_open',
          },
        };
      } catch {
        return { error: 'unavailable' };
      } finally {
        accepting.delete(waitId);
      }
    };
    const withdraw = async (attemptId: string): Promise<TurnControlReply> => {
      if (!steering) return { error: 'unavailable' };
      const reason = 'The provider could not confirm the withdrawal.';
      const answer = steering.withdraw
        ? await Promise.resolve(attemptId)
            .then(steering.withdraw.bind(steering))
            .catch(() => null)
        : ({ kind: 'unsupported', attemptId } as const);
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
        if (
          wait.expiresAt !== undefined &&
          wait.expiresAt <= performance.now()
        ) {
          wait.settle(null, true);
          return { result: { kind: 'answerWait', outcome: 'not_open' } };
        }
        if (
          control.response.kind === (wait.keys ? 'decide' : 'answer') ||
          (control.response.kind === 'answer' &&
            !answersFit(wait.keys ?? [], control.response.answers))
        )
          return { error: 'invalid_answers' };
        if (wait.accept && control.response.kind === 'answer')
          return acceptAnswer(
            control.waitId,
            wait.accept,
            (response) => wait.settle(response),
            control.response,
          );
        wait.settle(control.response);
        return { result: { kind: 'answerWait', outcome: 'settled' } };
      });
      if (reportsTurnFailure(params.providerId, params.scope))
        effects = createTurnSessionEvents(
          { ...params.scope, turnRunId },
          params.turnId,
          (value) => {
            if (open) channel.postMessage(value);
          },
          params.providerId === 'codex' ? 'codex' : 'claude',
        );
      const claudeRouting = claudeTurnRoutingOf(params);
      let outcome: TurnOutcome;
      try {
        const input: TurnInput = {
          params,
          session,
          ...(claudeRouting && { claudeRouting }),
          signal: controller.signal,
          delegation: parentTools.port(turnRunId, controller.signal),
          ...(effects && { sessionEvents: effects }),
          waits: { openQuestion, openApproval },
          bindSteering: (bound) => {
            steering ??= bound;
          },
          stopping: (stopped) => {
            stops.push(stopped);
          },
          accepted: () => {
            if (open && !accepted && !givenUp()) {
              accepted = true;
              event({ kind: 'accepted' });
            }
          },
          emit: (frame) => {
            if (!accepted || givenUp()) return;
            if (open && frame.kind === 'transcript')
              effects?.observe(frame.payload);
            if (frame.kind !== 'steering') return event(frame);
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
      const finishOnceStopped = (): void => {
        void Promise.allSettled(stops).then(() => finish('cancelled'));
      };
      outcome.then(
        (result) => {
          if (givenUp()) finishOnceStopped();
          else if (
            result === WORKER_AGENT_TURN_SESSION_MISSING ||
            result === WORKER_AGENT_TURN_HISTORY_UNAVAILABLE
          )
            finish('failed', undefined, result);
          else
            finish(
              result,
              result === 'failed' && !accepted
                ? agentStartFailure(params)
                : undefined,
            );
        },
        (error: unknown) => {
          if (givenUp()) return finishOnceStopped();
          effects?.broken(error);
          finish(
            'failed',
            error instanceof DaemonAgentTurnRefusedError
              ? error.message
              : accepted
                ? undefined
                : agentStartFailure(params, error),
          );
        },
      );
    };
    gates.set(turnRunId, {
      consume: (generation) => {
        if (!open || consumed) return;
        if (generation !== (attempt?.generation ?? 0)) {
          post({
            kind: 'turn.consume.refused',
            turnRunId,
            reason: 'generation_mismatch',
          });
          return;
        }
        consumed = true;
        const begin = (): void => {
          if (!open) return;
          begun = true;
          start();
        };
        if (!confirmsConsume) return begin();
        post({ kind: 'turn.starting', turnRunId });
        setImmediate(begin);
      },
      revoke: () => {
        if (!open) return;
        post({ kind: 'turn.revoked', turnRunId, consumed });
        controller.abort();
      },
    });
    const prepared = claude
      ? claudeHarness?.prepare?.(params, controller.signal)
      : harness?.prepare?.(params, controller.signal);
    if (!prepared) {
      post({ kind: 'turn.ready', turnRunId });
      return;
    }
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
