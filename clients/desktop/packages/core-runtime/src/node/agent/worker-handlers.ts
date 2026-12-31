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
import type { TurnEventSink } from './turns/core-chat-turn-runs';
import {
  agentRunLaunchUnavailableError,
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

export function createWorkerChatHandlers(options: {
  turns: TurnExecutionWorker;
  subagents: SubagentExecutionWorker;
  sinkFor: (turnRunId: string) => TurnEventSink | null;
}): WorkerAgentRunHandlers {
  return createWorkerAgentRunHandlers(options);
}

export function createWorkerHelperHandlers(
  worker: HelperExecutionWorker,
): WorkerAgentHelperHandlers {
  return createWorkerAgentHelperHandlers(worker);
}

export function createWorkerAgentHandlers(options: {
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
        (await runs()).instructions['worker.agent.turn.run'](params, context),
      'worker.agent.subagent.run': async (params, context) =>
        (await runs()).instructions['worker.agent.subagent.run'](
          params,
          context,
        ),
      'worker.agent.turn.steer': async (params, context) =>
        (await runs()).instructions['worker.agent.turn.steer'](params, context),
      'worker.agent.turn.control': async (params, context) =>
        (await runs()).instructions['worker.agent.turn.control'](
          params,
          context,
        ),
    },
  };
}

export type WorkerAgentHandlersWithoutTurns = {
  instructions: WorkerAgentHelperHandlers['instructions'] &
    Pick<WorkerAgentRunHandlers['instructions'], 'worker.agent.subagent.run'> &
    WorkerAgentSignInHandlers['instructions'];
};

export function createWorkerAgentHandlersWithoutTurns(options: {
  loadHelpers: () => Promise<HelperExecutionWorker>;
  loadSignInWorker: () => Promise<SignInExecutionWorker>;
  loadSubagents: () => Promise<SubagentExecutionWorker>;
}): WorkerAgentHandlersWithoutTurns {
  const runsNoTurn = (): Promise<never> =>
    Promise.reject(agentRunLaunchUnavailableError());
  const { instructions } = createWorkerAgentHandlers({
    loadHelpers: options.loadHelpers,
    loadSignInWorker: options.loadSignInWorker,
    loadRuns: async () => ({
      turns: { run: runsNoTurn },
      subagents: await options.loadSubagents(),
      controls: { control: runsNoTurn },
    }),
    sinkFor: () => null,
  });
  return {
    instructions: {
      'worker.agent.helper.run': instructions['worker.agent.helper.run'],
      'worker.agent.signIn.run': instructions['worker.agent.signIn.run'],
      'worker.agent.subagent.run': instructions['worker.agent.subagent.run'],
    },
  };
}
