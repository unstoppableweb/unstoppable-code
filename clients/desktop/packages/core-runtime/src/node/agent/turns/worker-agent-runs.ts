import type {
  WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
  WorkerAgentSubagentRunParams,
  WorkerAgentSubagentRunResult,
  WorkerAgentTurnControlParams,
  WorkerAgentTurnControlResult,
  WorkerAgentTurnRunParams,
  WorkerAgentTurnRunResult,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyDispatcherInstructionHandlerMap } from '../../../runtime/types';
import { KeyedOutcomes } from '../../operations/keyed-outcomes';
import { helperIdempotencyKeyReusedError } from '../helpers';
import type { TurnEventSink } from './core-chat-turn-runs';

export interface TurnExecutionWorker {
  run(
    params: WorkerAgentTurnRunParams,
    signal: AbortSignal,
    sink: TurnEventSink,
  ): Promise<WorkerAgentTurnRunResult>;
}

export interface SubagentExecutionWorker {
  run(
    params: WorkerAgentSubagentRunParams,
    signal: AbortSignal,
  ): Promise<WorkerAgentSubagentRunResult>;
}

export interface WorkerAgentRunHandlers {
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS
  >;
}

export function agentRunLaunchUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.agent.runLaunchUnavailable',
    message: 'Core has not prepared this agent run.',
    retry: { kind: 'never' },
  });
}

export function createWorkerAgentRunHandlers(options: {
  turns: TurnExecutionWorker;
  subagents: SubagentExecutionWorker;
  sinkFor: (turnRunId: string) => TurnEventSink | null;
}): WorkerAgentRunHandlers {
  const turns = new KeyedOutcomes<WorkerAgentTurnRunResult>({
    reusedError: helperIdempotencyKeyReusedError,
  });
  const subagents = new KeyedOutcomes<WorkerAgentSubagentRunResult>({
    reusedError: helperIdempotencyKeyReusedError,
  });
  return {
    instructions: {
      'worker.agent.turn.run': (params, context) =>
        turns.run(context, params, () => {
          const sink = options.sinkFor(params.turnRunId);
          if (!sink) return Promise.reject(agentRunLaunchUnavailableError());
          return options.turns.run(params, context.signal, sink);
        }),
      'worker.agent.subagent.run': (params, context) =>
        subagents.run(context, params, () =>
          options.subagents.run(params, context.signal),
        ),
    },
  };
}

/** Applies one control to a turn run this worker serves (CAN-9115). */
export interface TurnControlWorker {
  control(
    params: WorkerAgentTurnControlParams,
    signal: AbortSignal,
  ): Promise<WorkerAgentTurnControlResult>;
}

export interface WorkerAgentTurnControlHandlers {
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS
  >;
}

export function turnRunNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'worker.agent.runNotFound',
    message: 'This agent run is not live on this worker.',
    retry: { kind: 'never' },
  });
}

export function controlRevisionStaleError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'worker.agent.controlRevisionStale',
    message:
      'The approval settings changed after this chat turn control was decided.',
    retry: { kind: 'never' },
  });
}

export function steeringUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.agent.steeringUnavailable',
    message: 'Steering is unavailable for the current session.',
    retry: { kind: 'never' },
  });
}

/**
 * `worker.agent.turn.control` for the runs this worker serves. A steer is
 * refused as unavailable here, so core delivers the input as an ordinary
 * queued message; steering moves onto `turn.steer` separately.
 */
export function createWorkerAgentTurnControlHandlers(options: {
  controls: TurnControlWorker;
}): WorkerAgentTurnControlHandlers {
  const controls = new KeyedOutcomes<WorkerAgentTurnControlResult>({
    reusedError: helperIdempotencyKeyReusedError,
  });
  return {
    instructions: {
      'worker.agent.turn.steer': () =>
        Promise.reject(steeringUnavailableError()),
      'worker.agent.turn.control': (params, context) =>
        controls.run(context, params, () =>
          options.controls.control(params, context.signal),
        ),
    },
  };
}
