import {
  canopyCapabilityUnavailableError,
  createCanopyDispatcher,
  createDirectLocalWorkerTransport,
  createWorkerExecutorReceipts,
} from '@canopy/core-runtime';
import {
  agentRunLaunchUnavailableError,
  createWorkerAgentTurnControlHandlers,
  type ChatTurnRunRef,
  type SubagentExecutionWorker,
  type TurnControlWorker,
  type TurnEventSink,
  type TurnExecutionWorker,
} from '@canopy/core-runtime/node/agent/turns';
import { createWorkerChatHandlers } from '@canopy/core-runtime/node/agent/worker-handlers';
import type { ChatTurnFrameSink } from '@canopy/core-runtime/node/chat/host/turn-frames';
import {
  LocalWorkerExecution,
  type OperationServicePort,
} from '@canopy/core-runtime/node/operations';
import {
  WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';

import type { DaemonAgentHostOptions } from './agent-host';

/**
 * The provider workers a daemon chat host runs its turns and subagents on
 * (CAN-6995 C1). They come from the agent host child; this is the one
 * injection point that composes them.
 */
export interface DaemonAgentRunWorkers {
  /** With `control`, the chat host can answer its runs' waits (CAN-9909 S2). */
  readonly turns: TurnExecutionWorker & Partial<TurnControlWorker>;
  readonly subagents: SubagentExecutionWorker;
  /**
   * Stops a live run without settling its chat turn, as a crash would. A
   * quit whose interruption record fails or times out stops each run this
   * way, so its durable running marker stays for the next start.
   */
  abandon(ref: ChatTurnRunRef): Promise<void>;
}

/** What the chat host hands the agent host along with its own options. */
export interface DaemonAgentRunContext {
  /**
   * Where the agent host sends each running turn's provider frames, in
   * order; it answers each with a typed result and never drops one silently.
   */
  readonly frames: ChatTurnFrameSink;
}

/** Called once, from the chat host service's start; construction does no I/O. */
export type CreateDaemonAgentRunWorkers = (
  options: DaemonAgentHostOptions,
  context: DaemonAgentRunContext,
) => DaemonAgentRunWorkers;

/**
 * The workers of a daemon whose agent host child runs no provider yet: every
 * run fails with the typed `worker.agent.runLaunchUnavailable`, and nothing
 * runs, so nothing is left to abandon.
 */
export const createRefusingDaemonAgentRunWorkers: CreateDaemonAgentRunWorkers =
  () => ({
    turns: { run: () => Promise.reject(agentRunLaunchUnavailableError()) },
    subagents: { run: () => Promise.reject(agentRunLaunchUnavailableError()) },
    abandon: () => Promise.resolve(),
  });

/** The trusted owning core, as the in-process worker sees it. */
const CHAT_HOST_CORE_CALLER: CanopyCallerDescriptor = {
  principalId: 'core',
  clientInstanceId: 'daemon-chat-host',
  authorityId: 'core.daemon.chat-host',
  interfaceKind: 'daemon',
  grants: Array.from(
    new Set(
      Object.values(WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS).flatMap(
        ({ requiredGrants }) => requiredGrants,
      ),
    ),
  ),
};

export interface DaemonChatLocalWorker {
  readonly execution: LocalWorkerExecution;
  /** Stops the in-process worker dispatcher; in-flight runs are aborted. */
  close(): Promise<void>;
}

/** The runs, and their controls for the core's `answerWait` (CAN-9909 S2). */
const CHAT_HOST_WORKER_INSTRUCTIONS = {
  ...WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  'worker.agent.turn.control':
    WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS[
      'worker.agent.turn.control'
    ],
};

/**
 * The chat host's builtin local worker: `worker.agent.turn.run`,
 * `worker.agent.subagent.run` and `worker.agent.turn.control` on a private
 * in-process dispatcher, wrapped in executor receipts so a reply the
 * core never received resolves by key and keyed retries replay. Its
 * `LocalWorkerExecution` registers the `core.delegation` domain for those two
 * kinds on construction, so build it once per operation service.
 */
export function createDaemonChatLocalWorker(options: {
  operations: OperationServicePort;
  workers: Pick<DaemonAgentRunWorkers, 'turns' | 'subagents'>;
  sinkFor: (turnRunId: string) => TurnEventSink | null;
}): DaemonChatLocalWorker {
  const instructions = CHAT_HOST_WORKER_INSTRUCTIONS;
  const receipts = createWorkerExecutorReceipts(instructions);
  const { turns } = options.workers;
  const handlers = createWorkerChatHandlers({
    turns,
    subagents: options.workers.subagents,
    sinkFor: options.sinkFor,
  });
  // A worker without controls refuses them as unavailable.
  const controls = createWorkerAgentTurnControlHandlers({
    controls: {
      control: (params, signal) =>
        turns.control?.(params, signal) ??
        Promise.reject(canopyCapabilityUnavailableError()),
    },
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core+worker',
    // Closed only after the quit order stopped or abandoned every run, so
    // whatever is still in flight is aborted at once, inside the phase.
    shutdownTimeoutMs: 0,
    definitions: { queries: {}, instructions, streams: {} },
    handlers: {
      queries: {},
      instructions: receipts.wrap({
        ...handlers.instructions,
        'worker.agent.turn.control':
          controls.instructions['worker.agent.turn.control'],
      }),
      streams: {},
    },
  });
  const execution = new LocalWorkerExecution({
    operations: options.operations,
    transport: createDirectLocalWorkerTransport({
      dispatcher,
      instructions,
      caller: CHAT_HOST_CORE_CALLER,
      receipts,
    }),
  });
  return { execution, close: () => dispatcher.shutdown() };
}
