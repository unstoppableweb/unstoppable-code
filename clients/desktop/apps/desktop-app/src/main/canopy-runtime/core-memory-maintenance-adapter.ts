import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import type {
  MemoryConsolidationStatus,
  MemoryTarget,
  ExplorerMemoryTarget,
} from '@canopy/protocol/canopy-core';
import { isLocalMemoryWorkspaceId } from '@canopy/desktop-shared/lib/local-memory-scope';
import type {
  LocalMemoryImportResult,
  LocalMemoryScopeRequest,
} from '@canopy/desktop-shared/types';
import {
  importMemoryExternalInDaemon,
  listMemoryImportSourcesInDaemon,
  listMemorySnapshotsInDaemon,
} from '../lib/daemon-memory-maintenance-read-route';
import type { DesktopDomainAdapter } from './desktop-runtime';
import type * as ConsolidationRunRoute from '../lib/daemon-memory-consolidation-run-route';
import type * as ExplorerRoute from '../lib/daemon-memory-explorer-route';

interface CoreMemoryMaintenanceHost {
  workspaceExists(workspaceId: string): Promise<boolean>;
  routingSettled(): Promise<void>;
  isDeviceLocal(scope: LocalMemoryScopeRequest): Promise<boolean>;
  reserve(
    scope: LocalMemoryScopeRequest,
    kind: 'consolidation' | 'rebuild' | 'restore',
  ): Promise<(() => void) | null>;
  memoryChanged(scope: LocalMemoryScopeRequest): Promise<void>;
  importSettled(
    workspaceId: string | undefined,
    result: LocalMemoryImportResult,
  ): Promise<void>;
}

const desktopMaintenanceHost: CoreMemoryMaintenanceHost = {
  workspaceExists: async (workspaceId) =>
    (
      await (await import('../lib/sidebar-items')).readAllSidebarItems()
    ).items.some((item) => item.id === workspaceId),
  routingSettled: async () =>
    (await import('../memory/local/replica-hooks')).localMemoryRoutingSettled(),
  isDeviceLocal: async (scope) => {
    await desktopMaintenanceHost.routingSettled();
    return (
      (await import('../memory/local/scope-resolver')).resolveLocalMemoryScope(
        scope,
      ).location === 'device-local'
    );
  },
  reserve: async (scope, kind) => {
    const [{ localMemoryRoutingSettled }, { localMemoryStore }, tracker] =
      await Promise.all([
        import('../memory/local/replica-hooks'),
        import('../memory/local/memory-store'),
        import('../memory/local/consolidation-run-tracker'),
      ]);
    await localMemoryRoutingSettled();
    const { dir } = localMemoryStore.resolve(scope);
    return tracker.beginLocalMemoryConsolidationRun(dir, kind)
      ? () => tracker.endLocalMemoryConsolidationRun(dir)
      : null;
  },
  memoryChanged: async (scope) =>
    (await import('../memory/local/change-events')).broadcastLocalMemoryChanged(
      scope,
    ),
  importSettled: async (workspaceId, result) =>
    (await import('../memory/local/import/import-job')).settleConfirmedImport(
      workspaceId,
      result,
    ),
};

function workspaceNotFound(workspaceId: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: `Project ${workspaceId} was not found.`,
    code: 'core.memory.workspace.notFound',
    retry: { kind: 'never' },
  });
}

async function knownWorkspace(
  host: CoreMemoryMaintenanceHost,
  workspaceId: string,
): Promise<string> {
  if (
    !isLocalMemoryWorkspaceId(workspaceId) ||
    !(await host.workspaceExists(workspaceId))
  )
    throw workspaceNotFound(workspaceId);
  return workspaceId;
}

function userOrProjectTarget(target: ExplorerMemoryTarget): MemoryTarget {
  if (target.scope === 'bot')
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This Bot memory is not available.',
      retry: { kind: 'never' },
    });
  return target;
}

async function scopeOf(
  host: CoreMemoryMaintenanceHost,
  explorerTarget: ExplorerMemoryTarget,
): Promise<LocalMemoryScopeRequest> {
  const target = userOrProjectTarget(explorerTarget);
  return target.scope === 'user'
    ? { scope: 'user' }
    : {
        scope: 'workspace',
        workspaceId: await knownWorkspace(host, target.workspaceId),
      };
}

type ConsolidationJson = MemoryConsolidationStatus;

const daemonOnly = (): Promise<never> =>
  Promise.reject(
    new CanopyOperationError({
      kind: 'unavailable',
      message: "The app's background service is unavailable.",
      retry: { kind: 'never' },
    }),
  );

type Send<T> = (
  route: typeof ConsolidationRunRoute & typeof ExplorerRoute,
  target: MemoryTarget,
  replica: boolean,
) => Promise<T>;

async function onDaemonOnly<T>(
  host: CoreMemoryMaintenanceHost,
  explorerTarget: ExplorerMemoryTarget,
  kind: 'consolidation' | 'rebuild' | 'restore',
  send: Send<T>,
  busy: Send<T>,
): Promise<T> {
  const scope = await scopeOf(host, explorerTarget);
  const release = await host.reserve(scope, kind);
  try {
    const args = [
      {
        ...(await import('../lib/daemon-memory-consolidation-run-route')),
        ...(await import('../lib/daemon-memory-explorer-route')),
      },
      userOrProjectTarget(explorerTarget),
      !(await host.isDeviceLocal(scope)),
    ] as const;
    if (release === null) return await busy(...args);
    const result = await send(...args);
    await host.memoryChanged(scope);
    return result;
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.kind === 'unavailable'
    )
      throw new CanopyOperationError({
        ...error.payload,
        retry: { kind: 'never' },
      });
    throw error;
  } finally {
    release?.();
  }
}

const statusIn: Send<ConsolidationJson> = async (route, target, replica) => {
  const status = await route.readMemoryConsolidationStatusInDaemon(
    target,
    replica,
    daemonOnly,
    true,
  );
  return {
    pendingNotes: status.pendingNotes,
    running: true,
    lastRunAt: status.lastRunAt,
    lastResult: status.lastResult,
    lastReason: status.lastReason,
    lastConsolidatedAt: status.lastConsolidatedAt,
  };
};

const ALREADY_RUNNING = {
  status: 'skipped',
  reason: 'already-running',
} as const;

const reused = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });

export function createCoreMemoryMaintenanceAdapter(): DesktopDomainAdapter {
  const host = desktopMaintenanceHost;
  const runs = new KeyedOutcomes<ConsolidationJson>({
    reusedError: reused,
  });
  const rebuilds = new KeyedOutcomes<{
    status: 'completed' | 'stopped' | 'failed' | 'skipped';
    reason: string | null;
    snapshotId: string | null;
    restoredInboxNotes: number;
    restoredImports: number;
    runs: number;
    consolidation: ConsolidationJson;
  }>({ reusedError: reused });
  const restores = new KeyedOutcomes<{
    status: 'restored' | 'skipped';
    reason: string | null;
    previousSnapshotId: string | null;
  }>({ reusedError: reused });
  return {
    queries: {
      'core.memory.snapshot.list': async (params) => {
        const target = userOrProjectTarget(params.target);
        await host.routingSettled();
        return listMemorySnapshotsInDaemon(target);
      },
      'core.memory.import.sources.list': (params) =>
        listMemoryImportSourcesInDaemon(params.workspaceId),
    },
    instructions: {
      'core.memory.consolidation.run': (params, context) =>
        runs.run(context, params, () =>
          onDaemonOnly(
            host,
            params.target,
            'consolidation',
            (route, target, replica) =>
              route.consolidateMemoryInDaemon(
                target,
                { idempotencyKey: params._meta.idempotencyKey, replica },
                daemonOnly,
              ),
            statusIn,
          ),
        ),
      'core.memory.consolidation.rebuild': (params, context) =>
        rebuilds.run(context, params, () =>
          onDaemonOnly(
            host,
            params.target,
            'rebuild',
            (route, target, replica) =>
              route.rebuildMemoryInDaemon(
                target,
                {
                  expectedRevision: params.expectedRevision,
                  idempotencyKey: params._meta.idempotencyKey,
                  replica,
                },
                daemonOnly,
              ),
            async (...args) => ({
              ...ALREADY_RUNNING,
              snapshotId: null,
              restoredInboxNotes: 0,
              restoredImports: 0,
              runs: 0,
              consolidation: await statusIn(...args),
            }),
          ),
        ),
      'core.memory.snapshot.restore': (params, context) =>
        restores.run(context, params, () =>
          onDaemonOnly(
            host,
            params.target,
            'restore',
            (route, target) =>
              route.restoreMemorySnapshotInDaemon(
                target,
                {
                  snapshotId: params.snapshotId,
                  expectedRevision: params.expectedRevision,
                  idempotencyKey: params._meta.idempotencyKey,
                },
                daemonOnly,
              ),
            () =>
              Promise.resolve({ ...ALREADY_RUNNING, previousSnapshotId: null }),
          ),
        ),
      'core.memory.import.external': async (params) => {
        const workspaceId = params.workspaceId;
        const result = await importMemoryExternalInDaemon({
          ...(workspaceId === undefined ? {} : { workspaceId }),
          expectedSourcesDigest: params.expectedSourcesDigest,
          idempotencyKey: params._meta.idempotencyKey,
        });
        await host.importSettled(workspaceId, result);
        return result;
      },
    },
  };
}
