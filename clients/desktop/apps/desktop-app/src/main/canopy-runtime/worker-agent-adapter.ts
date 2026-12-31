import type { HelperExecutionWorker } from '@canopy/core-runtime/node/agent/helpers';
import type { SignInExecutionWorker } from '@canopy/core-runtime/node/agent/sign-in';
import {
  createWorkerAgentProviderHandlers,
  type WorkerAgentProviderHandlers,
  type WorkerAgentProviderHost,
} from '@canopy/core-runtime/node/agent/providers/worker-agent-providers';
import {
  createWorkerAgentUsageLimitsHandlers,
  type WorkerAgentUsageLimitsHandlers,
} from '@canopy/core-runtime/node/agent/providers/worker-agent-usage-limits';
import type { SubagentExecutionWorker } from '@canopy/core-runtime/node/agent/turns';
import {
  createWorkerAgentHandlersWithoutTurns,
  type WorkerAgentHandlersWithoutTurns,
} from '@canopy/core-runtime/node/agent/worker-handlers';
import { createDesktopProviderHost } from '../agent-providers/desktop-provider-host';

export type WorkerAgentAdapter = {
  queries: WorkerAgentProviderHandlers['queries'] &
    WorkerAgentUsageLimitsHandlers['queries'];
  instructions: WorkerAgentHandlersWithoutTurns['instructions'];
};

export function createWorkerAgentAdapter(options: {
  loadHelpers?: () => Promise<HelperExecutionWorker>;
  loadSignInWorker?: () => Promise<SignInExecutionWorker>;
  loadSubagents?: () => Promise<SubagentExecutionWorker>;
  providerHost?: WorkerAgentProviderHost;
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
  const loadSubagents =
    options.loadSubagents ??
    (async (): Promise<SubagentExecutionWorker> =>
      (await import('../agent-runs/turn-worker-host')).desktopSubagentWorker);
  const providers = createWorkerAgentProviderHandlers(
    options.providerHost ?? createDesktopProviderHost(),
  ).queries;
  const listInProcess = providers['worker.agent.provider.list'];
  const { instructions } = createWorkerAgentHandlersWithoutTurns({
    loadHelpers,
    loadSignInWorker,
    loadSubagents,
  });
  return {
    queries: {
      ...providers,
      'worker.agent.provider.list': options.providerHost
        ? listInProcess
        : async (params, context) =>
            (
              await import('../agent-providers/daemon-provider-list-route')
            ).listProvidersInDaemon(params, () =>
              Promise.resolve(listInProcess(params, context)),
            ),
      ...createWorkerAgentUsageLimitsHandlers().queries,
    },
    instructions,
  };
}
