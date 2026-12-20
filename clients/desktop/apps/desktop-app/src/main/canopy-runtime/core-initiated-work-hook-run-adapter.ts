import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
  CanopyDispatcherStreamHandlerMap,
} from '@canopy/core-runtime';
import type {
  HookRunRequest,
  HookRunResponse,
  HookRunSnapshot,
  HookStopRequest,
  InspectHookChatPluginDependenciesRequest,
  InspectHookChatPluginDependenciesResponse,
  LoadWorktreeHookRunsRequest,
} from '@canopy/desktop-shared/types';
import {
  CORE_HOOK_RUN_GRANTS,
  CoreHookActionSchema,
  type CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
  type CORE_HOOK_RUN_QUERY_DEFINITIONS,
  type CORE_HOOK_RUN_STREAM_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreHookAction,
  type CoreHookRunSnapshot,
  type CoreHookRunTarget,
} from '@canopy/protocol/canopy-core';
import { inspectHookChatPluginDependencies } from '../lib/hook-chat-plugin-dependencies';
import { validateId } from '../lib/validation';
import { cancelHook } from '../services/hooks-service';
import {
  ensureDaemonHookRunBindings,
  inspectHookChatPluginDependenciesInDaemon,
  loadWorktreeHookRunsInDaemon,
  readHookRunHistoryInDaemon,
  runHookInDaemon,
  stopHookInDaemon,
  stopWorktreeHooksInDaemon,
  type DaemonHookRouteDependencies,
  type DaemonHookRunCallbacks,
} from './daemon-hooks-route';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { preserveRuntimeCauseError } from './runtime-cause-error';

/*
 * CAN-3166: Universal dispatcher adapter and compatibility projections for
 * `core.initiatedWork.hookRun.*`. IPC handlers in `ipc/hooks.ts` project
 * through `DesktopCanopyDispatcher`, whose handlers route every admitted
 * caller to `core-daemon` via `daemon-hooks-route.ts` (R1 DEBT, CAN-9913).
 * core-daemon is the only host that runs hooks and writes or reads their run
 * logs (CAN-9909): runs, run lists and run history never fall back to
 * Electron main.
 */

interface HookRunProjectionContext {
  readonly callbacks?: DaemonHookRunCallbacks;
  readonly inProcessStop?: () => Promise<HookRunResponse | null>;
  readonly inProcessInspect?: () => Promise<InspectHookChatPluginDependenciesResponse>;
  readonly deps?: DaemonHookRouteDependencies;
  legacySnapshots?: HookRunSnapshot[];
}

const projectionContext = new AsyncLocalStorage<HookRunProjectionContext>();

export interface CoreInitiatedWorkHookRunHandlers {
  readonly queries: CanopyDispatcherHandlerMap<
    typeof CORE_HOOK_RUN_QUERY_DEFINITIONS
  >;
  readonly instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS
  >;
  readonly streams: CanopyDispatcherStreamHandlerMap<
    typeof CORE_HOOK_RUN_STREAM_DEFINITIONS
  >;
}

function jsonMembers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonMembers);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, member]) =>
      member === undefined ? [] : [[key, jsonMembers(member)]],
    ),
  );
}

function toCoreHookAction(action: unknown): CoreHookAction {
  return CoreHookActionSchema.parse(jsonMembers(action));
}

function toCoreHookRunSnapshot(snapshot: HookRunSnapshot): CoreHookRunSnapshot {
  return {
    projectId: snapshot.projectId,
    worktreeId: snapshot.worktreeId,
    hook: {
      hookKey: snapshot.hook.hookKey,
      triggerName: snapshot.hook.triggerName,
      label: snapshot.hook.label,
      actions: snapshot.hook.actions.map(toCoreHookAction),
      target: snapshot.hook.target,
      ...(snapshot.hook.repoId !== undefined
        ? { repoId: snapshot.hook.repoId }
        : {}),
      ...(snapshot.hook.repoName !== undefined
        ? { repoName: snapshot.hook.repoName }
        : {}),
    },
    status: snapshot.status,
    outputLines: snapshot.outputLines,
    exitCode: snapshot.exitCode,
    timedOut: snapshot.timedOut,
    durationMs: snapshot.durationMs,
    startedAt: snapshot.startedAt,
    ...(snapshot.completedAt !== undefined
      ? { completedAt: snapshot.completedAt }
      : {}),
    ...(snapshot.activeActionIndex !== undefined
      ? { activeActionIndex: snapshot.activeActionIndex }
      : {}),
  };
}

function toCoreHookRunTarget(request: HookRunRequest): CoreHookRunTarget {
  if (request.target === 'project') {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    return {
      kind: 'project',
      workspaceId: request.projectId,
      worktreeId: request.worktreeId,
    };
  }
  validateId(request.workspaceId, 'workspaceId');
  validateId(request.worktreeId, 'worktreeId');
  if (request.target === 'workspace-root') {
    return {
      kind: 'workspace-root',
      workspaceId: request.workspaceId,
      worktreeId: request.worktreeId,
    };
  }
  validateId(request.repoId, 'repoId');
  return {
    kind: 'workspace-repo',
    workspaceId: request.workspaceId,
    worktreeId: request.worktreeId,
    repoId: request.repoId,
  };
}

function toLegacyHookRunRequest(
  target: CoreHookRunTarget,
  triggerName: string,
): HookRunRequest {
  if (target.kind === 'project') {
    return {
      target: 'project',
      projectId: target.workspaceId,
      worktreeId: target.worktreeId,
      triggerName,
    };
  }
  if (target.kind === 'workspace-root') {
    return {
      target: 'workspace-root',
      workspaceId: target.workspaceId,
      worktreeId: target.worktreeId,
      triggerName,
    };
  }
  return {
    target: 'workspace-repo',
    workspaceId: target.workspaceId,
    worktreeId: target.worktreeId,
    repoId: target.repoId,
    triggerName,
  };
}

function callerWithGrants(
  caller: CanopyCallerDescriptor,
  grants: readonly CanopyCallerDescriptor['grants'][number][],
): CanopyCallerDescriptor {
  return {
    ...caller,
    grants: Array.from(new Set([...caller.grants, ...grants])),
  };
}

/** `core.initiatedWork.hookRun.*` handlers mounted on the desktop universal dispatcher. */
export function createCoreInitiatedWorkHookRunAdapter(
  defaultDeps: DaemonHookRouteDependencies = {},
): CoreInitiatedWorkHookRunHandlers {
  ensureDaemonHookRunBindings();
  return {
    queries: {
      'core.initiatedWork.hookRun.list': async (params, context) => {
        const projection = projectionContext.getStore();
        const snapshots = await loadWorktreeHookRunsInDaemon(
          {
            projectId: params.workspaceId,
            worktreeId: params.worktreeId,
            ...(params.maxLines !== undefined
              ? { maxLines: params.maxLines }
              : {}),
          },
          context.caller,
          projection?.deps ?? defaultDeps,
        );
        if (projection) projection.legacySnapshots = snapshots;
        return { runs: snapshots.map(toCoreHookRunSnapshot) };
      },

      'core.initiatedWork.hookRun.history': async (params) => {
        const projection = projectionContext.getStore();
        const runs = await readHookRunHistoryInDaemon(
          {
            projectId: params.workspaceId,
            worktreeId: params.worktreeId,
            ...(params.runId !== undefined ? { runId: params.runId } : {}),
            ...(params.operationId !== undefined
              ? { operationId: params.operationId }
              : {}),
            ...(params.maxLines !== undefined
              ? { maxLines: params.maxLines }
              : {}),
          },
          projection?.deps ?? defaultDeps,
        );
        return {
          runs: runs.map((run) => ({
            ...toCoreHookRunSnapshot(run),
            runId: run.runId,
            invocation: run.invocation,
            ...(run.operationId !== undefined
              ? { operationId: run.operationId }
              : {}),
            ...(run.stoppedBy !== undefined
              ? { stoppedBy: run.stoppedBy }
              : {}),
          })),
        };
      },

      'core.initiatedWork.hookRun.inspectChatPluginDependencies': async (
        params,
        context,
      ) => {
        const projection = projectionContext.getStore();
        return inspectHookChatPluginDependenciesInDaemon(
          {
            projectId: params.workspaceId,
            worktreeId: params.worktreeId,
          },
          context.caller,
          projection?.inProcessInspect ??
            ((): Promise<InspectHookChatPluginDependenciesResponse> =>
              inspectHookChatPluginDependencies({
                projectId: params.workspaceId,
                worktreeId: params.worktreeId,
              })),
          projection?.deps ?? defaultDeps,
        );
      },
    },

    instructions: {
      'core.initiatedWork.hookRun.start': async (params, context) => {
        const projection = projectionContext.getStore();
        const request = toLegacyHookRunRequest(
          params.target,
          params.triggerName,
        );
        const result = await runHookInDaemon(
          request,
          context.caller,
          projection?.callbacks ?? {},
          projection?.deps ?? defaultDeps,
        );
        return {
          runId: params.runId ?? null,
          result,
        };
      },

      'core.initiatedWork.hookRun.stop': async (params, context) => {
        const projection = projectionContext.getStore();
        if (params.hookKey === undefined) {
          await stopWorktreeHooksInDaemon(
            {
              projectId: params.workspaceId,
              worktreeId: params.worktreeId,
              ...(params.repoId !== undefined ? { repoId: params.repoId } : {}),
            },
            projection?.deps ?? defaultDeps,
          );
          return { result: null };
        }
        const request: HookStopRequest = {
          projectId: params.workspaceId,
          worktreeId: params.worktreeId,
          hookKey: params.hookKey,
        };
        const result = await stopHookInDaemon(
          request,
          context.caller,
          projection?.inProcessStop ??
            ((): Promise<HookRunResponse | null> => cancelHook(request)),
          projection?.deps ?? defaultDeps,
        );
        return { result };
      },
    },

    streams: {
      'core.initiatedWork.hookRun.events': (_params, _context, sink) => {
        sink.end('completed');
        return Promise.resolve((): void => undefined);
      },
    },
  };
}

export type HookRunDispatcher = Pick<
  DesktopCanopyDispatcher,
  'query' | 'instruction'
>;

/** `hook:run` compatibility projection through `core.initiatedWork.hookRun.start`. */
export async function runHookThroughCore(
  dispatcher: HookRunDispatcher,
  caller: CanopyCallerDescriptor,
  request: HookRunRequest,
  callbacks: DaemonHookRunCallbacks,
  deps?: DaemonHookRouteDependencies,
): Promise<HookRunResponse> {
  const target = toCoreHookRunTarget(request);
  const projection: HookRunProjectionContext = {
    callbacks,
    ...(deps ? { deps } : {}),
  };
  const idempotencyKey = randomUUID();
  const answer = await projectionContext.run(projection, () =>
    preserveRuntimeCauseError(
      dispatcher.instruction(
        'core.initiatedWork.hookRun.start',
        {
          target,
          triggerName: request.triggerName,
          _meta: { idempotencyKey },
        },
        {
          caller: callerWithGrants(caller, [
            CORE_HOOK_RUN_GRANTS.read,
            CORE_HOOK_RUN_GRANTS.execute,
          ]),
          metadata: { idempotencyKey },
        },
      ),
    ),
  );
  return answer.result;
}

/** `hook:stop` compatibility projection through `core.initiatedWork.hookRun.stop`. */
export async function stopHookThroughCore(
  dispatcher: HookRunDispatcher,
  caller: CanopyCallerDescriptor,
  request: HookStopRequest,
  inProcess: () => Promise<HookRunResponse | null>,
  deps?: DaemonHookRouteDependencies,
): Promise<HookRunResponse | null> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  const projection: HookRunProjectionContext = {
    inProcessStop: inProcess,
    ...(deps ? { deps } : {}),
  };
  const idempotencyKey = randomUUID();
  const answer = await projectionContext.run(projection, () =>
    preserveRuntimeCauseError(
      dispatcher.instruction(
        'core.initiatedWork.hookRun.stop',
        {
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
          hookKey: request.hookKey,
          _meta: { idempotencyKey },
        },
        {
          caller: callerWithGrants(caller, [CORE_HOOK_RUN_GRANTS.execute]),
          metadata: { idempotencyKey },
        },
      ),
    ),
  );
  return answer.result;
}

/** `hook:load-worktree-runs` compatibility projection through `core.initiatedWork.hookRun.list`. */
export async function loadWorktreeHookRunsThroughCore(
  dispatcher: HookRunDispatcher,
  caller: CanopyCallerDescriptor,
  request: LoadWorktreeHookRunsRequest,
  deps?: DaemonHookRouteDependencies,
): Promise<HookRunSnapshot[]> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  const projection: HookRunProjectionContext = {
    ...(deps ? { deps } : {}),
  };
  await projectionContext.run(projection, () =>
    preserveRuntimeCauseError(
      dispatcher.query(
        'core.initiatedWork.hookRun.list',
        {
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
          ...(request.maxLines !== undefined
            ? { maxLines: request.maxLines }
            : {}),
        },
        {
          caller: callerWithGrants(caller, [CORE_HOOK_RUN_GRANTS.read]),
        },
      ),
    ),
  );
  return projection.legacySnapshots ?? [];
}

/** `hook:chat-plugin-dependencies-inspect` compatibility projection through `core.initiatedWork.hookRun.inspectChatPluginDependencies`. */
export async function inspectHookChatPluginDependenciesThroughCore(
  dispatcher: HookRunDispatcher,
  caller: CanopyCallerDescriptor,
  request: InspectHookChatPluginDependenciesRequest,
  inProcess: () => Promise<InspectHookChatPluginDependenciesResponse>,
  deps?: DaemonHookRouteDependencies,
): Promise<InspectHookChatPluginDependenciesResponse> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  const projection: HookRunProjectionContext = {
    inProcessInspect: inProcess,
    ...(deps ? { deps } : {}),
  };
  return projectionContext.run(projection, () =>
    preserveRuntimeCauseError(
      dispatcher.query(
        'core.initiatedWork.hookRun.inspectChatPluginDependencies',
        {
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
        },
        {
          caller: callerWithGrants(caller, [CORE_HOOK_RUN_GRANTS.read]),
        },
      ),
    ),
  );
}
