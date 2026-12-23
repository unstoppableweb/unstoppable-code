import {
  createWorkerAgentHelperHandlers,
  type HelperExecutionWorker,
  type WorkerAgentHelperHandlers,
} from './helpers/worker-helpers';
import {
  createWorkerAgentSignInHandlers,
  type SignInExecutionWorker,
  type WorkerAgentSignInHandlers,
} from './sign-in/worker-sign-in';
import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';
import type { TurnEventSink } from './turns/core-chat-turn-runs';
import {
  createWorkerAgentRunHandlers,
  createWorkerAgentTurnControlHandlers,
  type SubagentExecutionWorker,
  type TurnControlWorker,
  type TurnExecutionWorker,
  type WorkerAgentRunHandlers,
  type WorkerAgentTurnControlHandlers,
} from './turns/worker-agent-runs';

export type { WorkerAgentRunHandlers };

export type WorkerAgentHandlers = {
  instructions: WorkerAgentHelperHandlers['instructions'] &
    WorkerAgentRunHandlers['instructions'] &
    WorkerAgentTurnControlHandlers['instructions'] &
    WorkerAgentSignInHandlers['instructions'];
};

/**
 * The turn and subagent run handlers for the daemon chat host's private
 * in-process local worker (CAN-6995 C1). The daemon host loads this via
 * the allowed handler-host import, keeping the low-level factory enclosed.
 */
export function createWorkerChatHandlers(options: {
  turns: TurnExecutionWorker;
  subagents: SubagentExecutionWorker;
  sinkFor: (turnRunId: string) => TurnEventSink | null;
}): WorkerAgentRunHandlers {
  return createWorkerAgentRunHandlers(options);
}

/**
 * The helper run alone, for a daemon's private in-process helper worker
 * (CAN-9909 B1).
 */
export function createWorkerHelperHandlers(
  worker: HelperExecutionWorker,
): WorkerAgentHelperHandlers {
  return createWorkerAgentHelperHandlers(worker);
}

/**
 * Turns another worker owns. Ownership is decided before any dispatch, from
 * the run itself: a run this process staged or serves is never forwarded,
 * and a forwarded run is never retried in process after a refusal.
 */
export interface WorkerAgentTurnForwarder {
  /** A run with a portable launch that this process neither staged nor serves. */
  ownsRun(params: WorkerAgentTurnRunParams): Promise<boolean>;
  /** A run this forwarder is carrying now; its steers and controls follow it. */
  ownsLiveRun(turnRunId: string): boolean;
  run: WorkerAgentRunHandlers['instructions']['worker.agent.turn.run'];
  steer: WorkerAgentTurnControlHandlers['instructions']['worker.agent.turn.steer'];
  control: WorkerAgentTurnControlHandlers['instructions']['worker.agent.turn.control'];
}

export function createWorkerAgentHandlers(options: {
  /** The turns a remote worker owns, including their live controls. */
  forwardTurns?: WorkerAgentTurnForwarder;
  loadHelpers: () => Promise<HelperExecutionWorker>;
  loadSignInWorker: () => Promise<SignInExecutionWorker>;
  loadRuns: () => Promise<{
    turns: TurnExecutionWorker;
    subagents: SubagentExecutionWorker;
    controls: TurnControlWorker;
  }>;
  sinkFor: (turnRunId: string) => TurnEventSink | null;
}): WorkerAgentHandlers {
  let loadingHelpers: Promise<WorkerAgentHelperHandlers> | undefined;
  let loadingSignIn: Promise<WorkerAgentSignInHandlers> | undefined;
  let loadingRuns:
    | Promise<WorkerAgentRunHandlers & WorkerAgentTurnControlHandlers>
    | undefined;
  const helpers = (): Promise<WorkerAgentHelperHandlers> =>
    (loadingHelpers ??= options
      .loadHelpers()
      .then(createWorkerAgentHelperHandlers));
  const signIn = (): Promise<WorkerAgentSignInHandlers> =>
    (loadingSignIn ??= options
      .loadSignInWorker()
      .then(createWorkerAgentSignInHandlers));
  const runs = (): Promise<
    WorkerAgentRunHandlers & WorkerAgentTurnControlHandlers
  > =>
    (loadingRuns ??= options
      .loadRuns()
      .then(({ turns, subagents, controls }) => ({
        instructions: {
          ...createWorkerAgentRunHandlers({
            turns,
            subagents,
            sinkFor: options.sinkFor,
          }).instructions,
          ...createWorkerAgentTurnControlHandlers({ controls }).instructions,
        },
      })));
  const forward = options.forwardTurns;
  return {
    instructions: {
      'worker.agent.helper.run': async (params, context) =>
        (await helpers()).instructions['worker.agent.helper.run'](
          params,
          context,
        ),
      'worker.agent.signIn.run': async (params, context) =>
        (await signIn()).instructions['worker.agent.signIn.run'](
          params,
          context,
        ),
      'worker.agent.turn.run': async (params, context) =>
        forward && (await forward.ownsRun(params))
          ? forward.run(params, context)
          : (await runs()).instructions['worker.agent.turn.run'](
              params,
              context,
            ),
      'worker.agent.subagent.run': async (params, context) =>
        (await runs()).instructions['worker.agent.subagent.run'](
          params,
          context,
        ),
      'worker.agent.turn.steer': async (params, context) =>
        forward?.ownsLiveRun(params.turnRunId)
          ? forward.steer(params, context)
          : (await runs()).instructions['worker.agent.turn.steer'](
              params,
              context,
            ),
      'worker.agent.turn.control': async (params, context) =>
        forward?.ownsLiveRun(params.turnRunId)
          ? forward.control(params, context)
          : (await runs()).instructions['worker.agent.turn.control'](
              params,
              context,
            ),
    },
  };
}
