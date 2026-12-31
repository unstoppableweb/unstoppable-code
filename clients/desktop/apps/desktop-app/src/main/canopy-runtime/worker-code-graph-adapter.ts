import { randomUUID } from 'node:crypto';
import {
  codeGraphQueueUnavailableError,
  codeGraphUnavailableError,
  createCodeGraphBuildQueueWorker,
  createWorkerCodeGraphHandlers,
  KeyedOutcomes,
  type CodeGraphBuildQueueWorker,
  type WorkerCodeGraphHandlers,
} from '@canopy/core-runtime/node/code-graph';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CanopyInstructionOptions,
  CanopyQueryOptions,
} from '@canopy/core-runtime';
import {
  WORKER_CODE_GRAPH_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerCodeGraphBuildCancelParams,
  type WorkerCodeGraphBuildCancelResult,
  type WorkerCodeGraphBuildParams,
  type WorkerCodeGraphBuildResult,
  type WorkerCodeGraphBuildQueue,
  type WorkerCodeGraphBuildQueueGetParams,
  type WorkerCodeGraphBuildQueueUpdateParams,
  type WorkerCodeGraphQueueItem,
} from '@canopy/protocol/canopy-core';
import type {
  CodeGraphBuildQueueStatus,
  CodeGraphReorderGenerationQueueResult,
} from '@canopy/code-graph/host/build-scheduler';
import type {
  CodeGraphGenerationQueueSnapshot,
  CodeGraphQueueEntry,
  CodeGraphReorderGenerationQueueRequest,
  CodeGraphReorderGenerationQueueResponse,
} from '@canopy/desktop-shared/types';
import {
  onDaemonCodeGraphRoute,
  withDaemonCodeGraphRoute,
} from '../code-graph/daemon-code-graph-route-context';
import { selectDaemonCodeGraphForMainExclusion } from '../code-graph/daemon-code-graph-route';
import type { MergedGenerationQueue } from '../code-graph/merged-generation-queue';

export interface DesktopCodeGraphBuildQueue {
  build(
    graphScope: WorkerCodeGraphBuildParams['graphScope'],
  ): Promise<WorkerCodeGraphBuildResult>;
  queueStatus(): CodeGraphBuildQueueStatus;
  reorderQueue(
    request: CodeGraphReorderGenerationQueueRequest,
  ): CodeGraphReorderGenerationQueueResult;
  cancelQueueItem(
    queueItemId: string,
  ): Promise<CodeGraphQueueEntry['status'] | null>;
  cancelWorktree(workspaceId: string, worktreeId: string): Promise<number>;
}

export function createDesktopCodeGraphBuildQueueWorker(
  scheduler: DesktopCodeGraphBuildQueue,
  now: () => number = Date.now,
): CodeGraphBuildQueueWorker {
  return createCodeGraphBuildQueueWorker(scheduler, now);
}

export function createWorkerCodeGraphAdapter(
  load: () => Promise<DesktopCodeGraphBuildQueue> = () =>
    Promise.all([
      import('../code-graph/build-runner'),
      import('../code-graph/fingerprint-runner'),
      import('../lib/code-graph-worker-builds'),
      import('@canopy/code-graph/host/worktree-build-service'),
    ]).then(([runner, fingerprints, builds, generations]) => ({
      build: builds.buildCodeGraph,
      queueStatus: runner.getCodeGraphBuildQueueStatus,
      reorderQueue: runner.reorderCodeGraphGenerationQueue,
      cancelQueueItem: runner.cancelCodeGraphQueueItem,
      cancelWorktree: async (workspaceId, worktreeId) => {
        const key = `${workspaceId}/${worktreeId}`;
        const unqueued = builds.abortPreparingCodeGraphBuilds(
          workspaceId,
          worktreeId,
        );
        const queued = runner
          .getCodeGraphBuildQueueStatus()
          .entries.filter(
            (entry) =>
              entry.scope === 'worktree' &&
              entry.worktreeId === worktreeId &&
              entry.workspaceIds.includes(workspaceId),
          ).length;
        await generations.cancelCodeGraphWorktreeHosts(key, {
          fingerprints: { cancel: fingerprints.cancelCodeGraphFingerprint },
          builds: { cancel: (buildKey) => runner.cancelBuild(buildKey) },
        });
        return unqueued + queued;
      },
    })),
  queue: () => Promise<MergedGenerationQueue> = async () =>
    (
      await import('../code-graph/merged-generation-queue')
    ).getDesktopGenerationQueue(),
): WorkerCodeGraphHandlers {
  const reorders = new KeyedOutcomes<WorkerCodeGraphBuildQueue>();
  const cancels = new KeyedOutcomes<WorkerCodeGraphBuildCancelResult>();
  const baseBuilds = new KeyedOutcomes<WorkerCodeGraphBuildResult>();
  let loading: Promise<WorkerCodeGraphHandlers> | undefined;
  const handlers = (): Promise<WorkerCodeGraphHandlers> =>
    (loading ??= load().then(
      (scheduler) =>
        createWorkerCodeGraphHandlers(
          createDesktopCodeGraphBuildQueueWorker(scheduler),
        ),
      (error: unknown) => {
        loading = undefined;
        throw codeGraphQueueUnavailableError(error);
      },
    ));
  return {
    queries: {
      'worker.codeGraph.buildQueue.get': async () => (await queue()).queue(),
    },
    instructions: {
      'worker.codeGraph.build': (params, context) => {
        const inProcess = async (): Promise<WorkerCodeGraphBuildResult> =>
          (await handlers()).instructions['worker.codeGraph.build'](
            params,
            context,
          );
        const { graphScope } = params;
        if (graphScope.kind === 'workspace_base') {
          if (selectDaemonCodeGraphForMainExclusion(graphScope.workspaceId))
            return Promise.reject(codeGraphUnavailableError());
          return baseBuilds.run(context, params, () =>
            withDaemonCodeGraphRoute(true, () =>
              onDaemonCodeGraphRoute(
                (daemon) => daemon.buildCodeGraphInDaemon(graphScope),
                () => Promise.reject(codeGraphUnavailableError()),
              ),
            ).then(({ value }) => value),
          );
        }
        if (graphScope.kind !== 'worktree') return inProcess();
        const exclusion = selectDaemonCodeGraphForMainExclusion(
          graphScope.workspaceId,
        );
        if (exclusion === 'workspace') return inProcess();
        if (exclusion !== null)
          return Promise.reject(codeGraphUnavailableError());
        return onDaemonCodeGraphRoute((daemon) =>
          daemon.buildCodeGraphInDaemon(graphScope),
        );
      },
      'worker.codeGraph.buildQueue.update': (params, context) =>
        reorders.run(context, params, async () =>
          (await queue()).reorder(
            params.expectedRevision,
            params.orderedQueueItemIds,
          ),
        ),
      'worker.codeGraph.build.cancel': (params, context) =>
        cancels.run(context, params, async () =>
          (await queue()).cancel(params.queueItemId),
        ),
      'worker.codeGraph.builds.cancel': async (params, context) =>
        (await handlers()).instructions['worker.codeGraph.builds.cancel'](
          params,
          context,
        ),
    },
  };
}

export interface WorkerCodeGraphDispatcher {
  query(
    name: 'worker.codeGraph.buildQueue.get',
    params: WorkerCodeGraphBuildQueueGetParams,
    options: CanopyQueryOptions,
  ): Promise<WorkerCodeGraphBuildQueue>;
  instruction(
    name: 'worker.codeGraph.buildQueue.update',
    params: WorkerCodeGraphBuildQueueUpdateParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerCodeGraphBuildQueue>;
  instruction(
    name: 'worker.codeGraph.build.cancel',
    params: WorkerCodeGraphBuildCancelParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerCodeGraphBuildCancelResult>;
  instruction(
    name: 'worker.codeGraph.build',
    params: WorkerCodeGraphBuildParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerCodeGraphBuildResult>;
}

function queueEntry(item: WorkerCodeGraphQueueItem): CodeGraphQueueEntry {
  return {
    id: item.queueItemId,
    scope: item.graphScope === 'worktree' ? 'worktree' : 'workspace-shadow',
    workspaceIds: [...item.workspaceIds],
    ...(item.workspaceLabel === null
      ? {}
      : { workspaceLabel: item.workspaceLabel }),
    ...(item.worktreeId === null ? {} : { worktreeId: item.worktreeId }),
    ...(item.repositoryId === null ? {} : { repositoryId: item.repositoryId }),
    ...(item.label === null ? {} : { label: item.label }),
    trigger: item.trigger,
    queuedAt: Date.parse(item.enqueuedAt),
    startedAt: item.startedAt === null ? null : Date.parse(item.startedAt),
    status: item.state,
    reorderable: item.reorderable,
  };
}

export function generationQueueSnapshot(
  queue: WorkerCodeGraphBuildQueue,
): CodeGraphGenerationQueueSnapshot {
  return { revision: queue.revision, entries: queue.items.map(queueEntry) };
}

function readCaller(caller: CanopyCallerDescriptor): CanopyCallerDescriptor {
  return { ...caller, grants: [WORKER_CODE_GRAPH_GRANTS.read] };
}

function writeCaller(caller: CanopyCallerDescriptor): CanopyCallerDescriptor {
  return { ...caller, grants: [WORKER_CODE_GRAPH_GRANTS.write] };
}

export async function readGenerationQueue(
  dispatcher: WorkerCodeGraphDispatcher,
  caller: CanopyCallerDescriptor,
): Promise<CodeGraphGenerationQueueSnapshot> {
  return generationQueueSnapshot(
    await dispatcher.query(
      'worker.codeGraph.buildQueue.get',
      {},
      { caller: readCaller(caller) },
    ),
  );
}

export async function reorderGenerationQueue(
  dispatcher: WorkerCodeGraphDispatcher,
  caller: CanopyCallerDescriptor,
  request: CodeGraphReorderGenerationQueueRequest,
): Promise<CodeGraphReorderGenerationQueueResponse> {
  try {
    return generationQueueSnapshot(
      await dispatcher.instruction(
        'worker.codeGraph.buildQueue.update',
        {
          expectedRevision: request.revision,
          orderedQueueItemIds: request.orderedQueuedEntryIds,
        },
        {
          caller: writeCaller(caller),
          metadata: { idempotencyKey: randomUUID() },
        },
      ),
    );
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    if (error.payload.code === 'worker.codeGraph.queueChanged')
      return {
        ok: false,
        code: 'conflict',
        message: error.payload.message,
        snapshot: await readGenerationQueue(dispatcher, caller),
      };
    if (error.payload.kind === 'invalid_argument')
      return {
        ok: false,
        code: 'invalid-request',
        message:
          error.payload.code === 'worker.codeGraph.queueOrderInvalid'
            ? error.payload.message
            : 'The generation queue reorder request is invalid.',
      };
    throw error;
  }
}

export function buildCodeGraphThroughWorker(
  dispatcher: WorkerCodeGraphDispatcher,
  caller: CanopyCallerDescriptor,
  graphScope: WorkerCodeGraphBuildParams['graphScope'],
): Promise<WorkerCodeGraphBuildResult> {
  return dispatcher.instruction(
    'worker.codeGraph.build',
    { graphScope },
    {
      caller: writeCaller(caller),
      metadata: { idempotencyKey: randomUUID() },
    },
  );
}
