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
  type OperationDomain,
  type OperationServicePort,
} from '@canopy/core-runtime/node/operations';
import {
  WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';

import type { DaemonAgentHostOptions } from './agent-host';

export interface DaemonAgentRunWorkers {
  readonly turns: TurnExecutionWorker & Partial<TurnControlWorker>;
  readonly subagents: SubagentExecutionWorker;
  abandon(ref: ChatTurnRunRef): Promise<void>;
}

export interface DaemonAgentRunContext {
  readonly frames: ChatTurnFrameSink;
}

export type CreateDaemonAgentRunWorkers = (
  options: DaemonAgentHostOptions,
  context: DaemonAgentRunContext,
) => DaemonAgentRunWorkers;

export const createRefusingDaemonAgentRunWorkers: CreateDaemonAgentRunWorkers =
  () => ({
    turns: { run: () => Promise.reject(agentRunLaunchUnavailableError()) },
    subagents: { run: () => Promise.reject(agentRunLaunchUnavailableError()) },
    abandon: () => Promise.resolve(),
  });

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
  close(): Promise<void>;
}

const CHAT_HOST_WORKER_INSTRUCTIONS = {
  ...WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  ...WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
};

export function recordRegisteredDomains(
  operations: OperationServicePort,
  registered: OperationDomain[],
): OperationServicePort {
  return new Proxy(operations, {
    get(target, property): unknown {
      if (property === 'registerDomain')
        return (domain: OperationDomain): void => {
          target.registerDomain(domain);
          registered.push(domain);
        };
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      const bound: unknown = value.bind(target);
      return bound;
    },
  });
}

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
  const controls = createWorkerAgentTurnControlHandlers({
    controls: {
      control: (params, signal, markDispatched) =>
        turns.control?.(params, signal, markDispatched) ??
        Promise.reject(canopyCapabilityUnavailableError()),
      ...(turns.steer && { steer: turns.steer.bind(turns) }),
    },
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core+worker',
    shutdownTimeoutMs: 0,
    definitions: { queries: {}, instructions, streams: {} },
    handlers: {
      queries: {},
      instructions: receipts.wrap({
        ...handlers.instructions,
        ...controls.instructions,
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
