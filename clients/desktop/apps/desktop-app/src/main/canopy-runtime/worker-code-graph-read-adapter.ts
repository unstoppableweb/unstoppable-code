import {
  createWorkerCodeGraphReadHandlers,
  type CodeGraphReadWorker,
  type WorkerCodeGraphReadHandlers,
} from '@canopy/core-runtime/node/code-graph';
import type { WorkerCodeGraphQueryResult } from '@canopy/protocol/canopy-core';
import { onDaemonCodeGraphRoute } from '../code-graph/daemon-code-graph-route-context';
import { guardBotEntry } from '../bots/bot-entry-guard';

async function guardCodeGraphScope(scope: {
  workspaceId: string;
}): Promise<void> {
  await guardBotEntry(scope.workspaceId);
}

export interface DesktopCodeGraphReadHandlers {
  queries: WorkerCodeGraphReadHandlers['queries'];
  instructions: Record<never, never>;
}

export function createWorkerCodeGraphReadAdapter(
  load: () => Promise<CodeGraphReadWorker> = async () =>
    (await import('../code-graph/read-service-host'))
      .desktopCodeGraphReadWorker,
): DesktopCodeGraphReadHandlers {
  let loading: Promise<CodeGraphReadWorker> | undefined;
  const loaded = (): Promise<CodeGraphReadWorker> => (loading ??= load());
  const handlers = createWorkerCodeGraphReadHandlers({
    status: async (scope) => (await loaded()).status(scope),
    query: async (params, signal) => (await loaded()).query(params, signal),
    validateLanguages: async (params, signal) =>
      (await loaded()).validateLanguages(params, signal),
  });
  return {
    queries: {
      'worker.codeGraph.status.get': async (params, context) => {
        await guardCodeGraphScope(params.scope);
        return onDaemonCodeGraphRoute(
          (daemon) =>
            daemon.readCodeGraphScopeInDaemon(
              'worker.codeGraph.status.get',
              params,
            ),
          async () =>
            handlers.queries['worker.codeGraph.status.get'](params, context),
        );
      },
      'worker.codeGraph.query': async (params, context) => {
        await guardCodeGraphScope(params.scope);
        const inProcess = async (): Promise<WorkerCodeGraphQueryResult> =>
          handlers.queries['worker.codeGraph.query'](params, context);
        return onDaemonCodeGraphRoute(
          (daemon) => daemon.queryCodeGraphInDaemon(params),
          inProcess,
        );
      },
      'worker.codeGraph.languages.validate': async (params, context) => {
        await guardCodeGraphScope(params.scope);
        return onDaemonCodeGraphRoute(
          (daemon) =>
            daemon.readCodeGraphScopeInDaemon(
              'worker.codeGraph.languages.validate',
              params,
            ),
          async () =>
            handlers.queries['worker.codeGraph.languages.validate'](
              params,
              context,
            ),
        );
      },
    },
    instructions: {},
  };
}
