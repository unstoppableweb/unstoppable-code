import {
  type HelperExecutionWorker,
  type WorkerAgentHelperHandlers,
} from '@canopy/core-runtime/node/agent/helpers';
import {
  type SignInExecutionWorker,
  type WorkerAgentSignInHandlers,
} from '@canopy/core-runtime/node/agent/sign-in';
import {
  createWorkerAgentProviderHandlers,
  type WorkerAgentProviderHandlers,
  type WorkerAgentProviderHost,
} from '@canopy/core-runtime/node/agent/providers/worker-agent-providers';
import {
  createWorkerAgentUsageLimitsHandlers,
  type WorkerAgentUsageLimitsHandlers,
  type WorkerAgentUsageLimitsHost,
} from '@canopy/core-runtime/node/agent/providers/worker-agent-usage-limits';
import {
  type SubagentExecutionWorker,
  type TurnControlWorker,
  type TurnEventSink,
  type TurnExecutionWorker,
  type WorkerAgentRunHandlers,
  type WorkerAgentTurnControlHandlers,
} from '@canopy/core-runtime/node/agent/turns';
import { createWorkerAgentHandlers } from '@canopy/core-runtime/node/agent/worker-handlers';
import { createDesktopProviderHost } from '../agent-providers/desktop-provider-host';
import { createDesktopUsageLimitsHost } from '../agent-providers/desktop-usage-limits-host';

export type WorkerAgentAdapter = {
  queries: WorkerAgentProviderHandlers['queries'] &
    WorkerAgentUsageLimitsHandlers['queries'];
  instructions: WorkerAgentHelperHandlers['instructions'] &
    WorkerAgentRunHandlers['instructions'] &
    WorkerAgentTurnControlHandlers['instructions'] &
    WorkerAgentSignInHandlers['instructions'];
};

// The helper and agent-run hosts import back into this runtime, so load them
// at dispatch.
export function createWorkerAgentAdapter(options: {
  loadHelpers?: () => Promise<HelperExecutionWorker>;
  loadSignInWorker?: () => Promise<SignInExecutionWorker>;
  loadRuns?: () => Promise<{
    turns: TurnExecutionWorker;
    subagents: SubagentExecutionWorker;
    controls: TurnControlWorker;
  }>;
  sinkFor: (turnRunId: string) => TurnEventSink | null;
  /** The provider list host (CAN-4121); defaults to the desktop host. */
  providerHost?: WorkerAgentProviderHost;
  /** Cached passive usage source; defaults to the current desktop worker host. */
  usageHost?: WorkerAgentUsageLimitsHost;
}): WorkerAgentAdapter {
  const loadHelpers =
    options.loadHelpers ??
    (async (): Promise<HelperExecutionWorker> =>
      (await import('../helper-runs/helper-worker-host')).desktopHelperWorker);
  const loadSignInWorker =
    options.loadSignInWorker ??
    (async (): Promise<SignInExecutionWorker> =>
      (await import('../sign-in-runs/sign-in-worker-host'))
        .desktopSignInWorker);
  const loadRuns =
    options.loadRuns ??
    (async (): Promise<{
      turns: TurnExecutionWorker;
      subagents: SubagentExecutionWorker;
      controls: TurnControlWorker;
    }> => {
      const [host, control] = await Promise.all([
        import('../agent-runs/turn-worker-host'),
        import('../agent-runs/turn-control-worker'),
      ]);
      return {
        turns: host.desktopTurnWorker,
        subagents: host.desktopSubagentWorker,
        controls: control.desktopTurnControlWorker,
      };
    });
  const providers = createWorkerAgentProviderHandlers(
    options.providerHost ?? createDesktopProviderHost(),
  ).queries;
  const listInProcess = providers['worker.agent.provider.list'];
  return {
    queries: {
      ...providers,
      // The desktop host's facts reach core-daemon's provider registry on
      // selected platforms (CAN-9909); an injected host answers in process.
      'worker.agent.provider.list': options.providerHost
        ? listInProcess
        : async (params, context) =>
            (
              await import('../agent-providers/daemon-provider-list-route')
            ).listProvidersInDaemon(params, () =>
              Promise.resolve(listInProcess(params, context)),
            ),
      ...createWorkerAgentUsageLimitsHandlers(
        options.usageHost ?? createDesktopUsageLimitsHost(),
      ).queries,
    },
    instructions: createWorkerAgentHandlers({
      loadHelpers,
      loadSignInWorker,
      loadRuns,
      sinkFor: options.sinkFor,
    }).instructions,
  };
}
