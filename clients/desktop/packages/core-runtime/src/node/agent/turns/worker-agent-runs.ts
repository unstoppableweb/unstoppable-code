import type {
  WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
  WorkerAgentSubagentRunParams,
  WorkerAgentSubagentRunResult,
  WorkerAgentTurnControlParams,
  WorkerAgentTurnControlResult,
  WorkerAgentTurnRunParams,
  WorkerAgentTurnRunResult,
  WorkerAgentTurnSteerParams,
  WorkerAgentTurnSteerResult,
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
  /** `markDispatched` once the control has left this process (CAN-9909 S2b-ii). */
  control(
    params: WorkerAgentTurnControlParams,
    signal: AbortSignal,
    markDispatched?: () => void,
  ): Promise<WorkerAgentTurnControlResult>;
  /** Absent, every steer is refused as unavailable (CAN-9909 S1). */
  steer?(
    params: WorkerAgentTurnSteerParams,
    signal: AbortSignal,
  ): Promise<WorkerAgentTurnSteerResult>;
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

export function steeringGenerationStaleError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'worker.agent.steeringGenerationStale',
    message: 'The chat turn changed after this steer was decided.',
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
 * `worker.agent.turn.control` and `worker.agent.turn.steer` for the runs this
 * worker serves. Without `steer` a steer is refused as unavailable, so core
 * delivers the input as an ordinary queued message.
 */
export function createWorkerAgentTurnControlHandlers(options: {
  controls: TurnControlWorker;
}): WorkerAgentTurnControlHandlers {
  const controls = new KeyedOutcomes<WorkerAgentTurnControlResult>({
    reusedError: helperIdempotencyKeyReusedError,
  });
  const steers = new KeyedOutcomes<WorkerAgentTurnSteerResult>({
    reusedError: helperIdempotencyKeyReusedError,
  });
  const steer = options.controls.steer?.bind(options.controls);
  return {
    instructions: {
      'worker.agent.turn.steer': (params, context) =>
        steer
          ? // Keyed by the attempt: one attempt reaches the provider once.
            steers.run(
              {
                ...context,
                metadata: {
                  ...context.metadata,
                  idempotencyKey: params.attemptId,
                },
              },
              params,
              () => steer(params, context.signal),
            )
          : Promise.reject(steeringUnavailableError()),
      'worker.agent.turn.control': (params, context) =>
        controls.run(context, params, () =>
          options.controls.control(
            params,
            context.signal,
            context.markDispatched,
          ),
        ),
    },
  };
}
