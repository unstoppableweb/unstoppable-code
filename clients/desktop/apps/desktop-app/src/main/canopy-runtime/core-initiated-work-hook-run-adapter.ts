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
  type DaemonHookRunCallbacks,
} from './daemon-hooks-route';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { preserveRuntimeCauseError } from './runtime-cause-error';

interface HookRunProjectionContext {
  readonly callbacks?: DaemonHookRunCallbacks;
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

export function createCoreInitiatedWorkHookRunAdapter(): CoreInitiatedWorkHookRunHandlers {
  ensureDaemonHookRunBindings();
  return {
    queries: {
      'core.initiatedWork.hookRun.list': async (params) => {
        const projection = projectionContext.getStore();
        const snapshots = await loadWorktreeHookRunsInDaemon({
          projectId: params.workspaceId,
          worktreeId: params.worktreeId,
          ...(params.maxLines !== undefined
            ? { maxLines: params.maxLines }
            : {}),
        });
        if (projection) projection.legacySnapshots = snapshots;
        return { runs: snapshots.map(toCoreHookRunSnapshot) };
      },

      'core.initiatedWork.hookRun.history': async (params) => {
        const runs = await readHookRunHistoryInDaemon({
          projectId: params.workspaceId,
          worktreeId: params.worktreeId,
          ...(params.runId !== undefined ? { runId: params.runId } : {}),
          ...(params.operationId !== undefined
            ? { operationId: params.operationId }
            : {}),
          ...(params.maxLines !== undefined
            ? { maxLines: params.maxLines }
            : {}),
        });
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

      'core.initiatedWork.hookRun.inspectChatPluginDependencies': (params) =>
        inspectHookChatPluginDependenciesInDaemon({
          projectId: params.workspaceId,
          worktreeId: params.worktreeId,
        }),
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
        );
        return {
          runId: params.runId ?? null,
          result,
        };
      },

      'core.initiatedWork.hookRun.stop': async (params, context) => {
        if (params.hookKey === undefined) {
          await stopWorktreeHooksInDaemon({
            projectId: params.workspaceId,
            worktreeId: params.worktreeId,
            ...(params.repoId !== undefined ? { repoId: params.repoId } : {}),
          });
          return { result: null };
        }
        const request: HookStopRequest = {
          projectId: params.workspaceId,
          worktreeId: params.worktreeId,
          hookKey: params.hookKey,
        };
        const result = await stopHookInDaemon(request, context.caller, () =>
          cancelHook(request),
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

export async function runHookThroughCore(
  dispatcher: HookRunDispatcher,
  caller: CanopyCallerDescriptor,
  request: HookRunRequest,
  callbacks: DaemonHookRunCallbacks,
): Promise<HookRunResponse> {
  const target = toCoreHookRunTarget(request);
  const projection: HookRunProjectionContext = {
    callbacks,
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

export async function stopHookThroughCore(
  dispatcher: HookRunDispatcher,
  caller: CanopyCallerDescriptor,
  request: HookStopRequest,
): Promise<HookRunResponse | null> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  const idempotencyKey = randomUUID();
  const answer = await preserveRuntimeCauseError(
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
  );
  return answer.result;
}

export async function loadWorktreeHookRunsThroughCore(
  dispatcher: HookRunDispatcher,
  caller: CanopyCallerDescriptor,
  request: LoadWorktreeHookRunsRequest,
): Promise<HookRunSnapshot[]> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  const projection: HookRunProjectionContext = {};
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

export async function inspectHookChatPluginDependenciesThroughCore(
  dispatcher: HookRunDispatcher,
  caller: CanopyCallerDescriptor,
  request: InspectHookChatPluginDependenciesRequest,
): Promise<InspectHookChatPluginDependenciesResponse> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  return preserveRuntimeCauseError(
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
  );
}
