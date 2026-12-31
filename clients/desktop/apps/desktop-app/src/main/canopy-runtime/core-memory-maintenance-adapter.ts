import { localMemoryImportSourcesDigest } from '@canopy/memory-store/import/sources';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import type {
  MemoryConsolidationStatus,
  MemoryImportSourcesListResult,
  MemorySnapshotListResult,
  MemoryTarget,
  ExplorerMemoryTarget,
} from '@canopy/protocol/canopy-core';
import { isLocalMemoryWorkspaceId } from '@canopy/desktop-shared/lib/local-memory-scope';
import type {
  LocalMemoryImportResult,
  LocalMemoryScopeRequest,
  LocalMemorySnapshotSummary,
} from '@canopy/desktop-shared/types';
import type { LocalMemoryImportSource } from '../memory/local/import/import-job';
import {
  importMemoryExternalInDaemon,
  listMemoryImportSourcesInDaemon,
  listMemorySnapshotsInDaemon,
} from '../lib/daemon-memory-maintenance-read-route';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import {
  memoryReplacementRevision,
  type MemoryReplacementFile,
} from '@canopy/memory-store/memory-replacement-files';
import type { DesktopDomainAdapter } from './desktop-runtime';
import type * as ConsolidationRunRoute from '../lib/daemon-memory-consolidation-run-route';
import type * as ExplorerRoute from '../lib/daemon-memory-explorer-route';

/** The owners Settings' memory section calls; tests inject them. */
export interface CoreMemoryMaintenanceHost {
  /** Whether the project is one this desktop lists. */
  workspaceExists(workspaceId: string): Promise<boolean>;
  /**
   * Whether the scope's memory is this device's own folder rather than an
   * account replica; only that memory may be read in process.
   */
  isDeviceLocal(scope: LocalMemoryScopeRequest): Promise<boolean>;
  /** The files a restore or rebuild replaces, for the snapshot list. */
  replaceableFiles(
    scope: LocalMemoryScopeRequest,
  ): Promise<MemoryReplacementFile[]>;
  listSnapshots(
    scope: LocalMemoryScopeRequest,
  ): Promise<LocalMemorySnapshotSummary[]>;
  /**
   * Takes main's per-scope run reservation, the one IPC writes and the
   * scheduler take, so a consolidate, rebuild and restore never overlap.
   * Null while another holds it; otherwise its release.
   */
  reserve(
    scope: LocalMemoryScopeRequest,
    kind: 'consolidation' | 'rebuild' | 'restore',
  ): Promise<(() => void) | null>;
  /** After a daemon consolidate, rebuild or restore: tells the windows. */
  memoryChanged?(scope: LocalMemoryScopeRequest): Promise<void>;
  /** The files a manual import reads, where main answers the list itself. */
  importSources(workspaceId?: string): Promise<LocalMemoryImportSource[]>;
  /**
   * After the daemon's import (CAN-9905): tells the windows the memory
   * changed and re-arms its consolidation. Absent, nothing is announced.
   */
  importSettled?(
    workspaceId: string | undefined,
    result: LocalMemoryImportResult,
  ): Promise<void>;
}

const desktopMaintenanceHost: CoreMemoryMaintenanceHost = {
  workspaceExists: async (workspaceId) =>
    (
      await (await import('../lib/sidebar-items')).readAllSidebarItems()
    ).items.some((item) => item.id === workspaceId),
  isDeviceLocal: async (scope) => {
    await (
      await import('../memory/local/replica-hooks')
    ).localMemoryRoutingSettled();
    return (
      (await import('../memory/local/scope-resolver')).resolveLocalMemoryScope(
        scope,
      ).location === 'device-local'
    );
  },
  replaceableFiles: async (scope) => {
    const [{ listMemoryReplacementFiles }, { localMemoryScopeDir }] =
      await Promise.all([
        import('@canopy/memory-store/memory-replacement-files'),
        import('../memory/local/scope-resolver'),
      ]);
    return listMemoryReplacementFiles(localMemoryScopeDir(scope));
  },
  listSnapshots: async (scope) =>
    (
      await import('../memory/local/memory-store')
    ).localMemoryStore.listSnapshots(scope),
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
  importSources: async (workspaceId) =>
    (
      await import('../memory/local/import/import-job')
    ).listManualLocalMemoryImportSources(workspaceId),
  importSettled: async (workspaceId, result) =>
    (await import('../memory/local/import/import-job')).settleConfirmedImport(
      workspaceId,
      result,
    ),
};

/** The scope's memory as a rebuild or restore would replace it. */
async function memoryRevision(
  host: CoreMemoryMaintenanceHost,
  scope: LocalMemoryScopeRequest,
): Promise<string> {
  return memoryReplacementRevision(await host.replaceableFiles(scope));
}

function sourcesDigest(sources: readonly LocalMemoryImportSource[]): string {
  return localMemoryImportSourcesDigest(
    sources.map((source) => source.sourcePath),
  );
}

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

/**
 * Main's own maintenance dispatcher serves user and project memory only. Bot
 * memory snapshots, restores and consolidation are the daemon's, behind its
 * live Bot admission (CAN-9910 M-Bot); a Bot never falls through to user
 * memory here.
 */
function userOrProjectTarget(target: ExplorerMemoryTarget): MemoryTarget {
  if (target.scope === 'bot')
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This Bot memory is not available.',
      retry: { kind: 'never' },
    });
  return target;
}

/** The scope a target names, before main checks that its project exists. */
function targetScope(
  explorerTarget: ExplorerMemoryTarget,
): LocalMemoryScopeRequest {
  const target = userOrProjectTarget(explorerTarget);
  return target.scope === 'user'
    ? { scope: 'user' }
    : { scope: 'workspace', workspaceId: target.workspaceId };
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

/**
 * CAN-9910 M-1 (Ruling 06:42 OQ-2): consolidate, rebuild and restore run on
 * core-daemon only for every authorized caller, as import.external does. An
 * outage or older build refuses as `unavailable`, never retried; the daemon
 * checks the revision under the scope's write lock.
 */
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

/** A write under main's shared reservation; `busy` answers while it is held. */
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
    await host.memoryChanged?.(scope);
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

/** The scope's status while another run holds it. */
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

/**
 * Consolidation, rebuild, snapshots and external import on the desktop
 * dispatcher (CAN-6005), over the owners Settings' memory section calls. A
 * rebuild or restore names the memory it replaces (`expectedRevision`), and
 * an import the exact files it reads (`expectedSourcesDigest`).
 */
export function createCoreMemoryMaintenanceAdapter(
  host: CoreMemoryMaintenanceHost = desktopMaintenanceHost,
): DesktopDomainAdapter {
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
      'core.memory.snapshot.list': async (params, context) => {
        const inProcess = async (): Promise<MemorySnapshotListResult> => {
          const scope = await scopeOf(host, params.target);
          const [revision, snapshots] = await Promise.all([
            memoryRevision(host, scope),
            host.listSnapshots(scope),
          ]);
          return {
            revision,
            snapshots: snapshots.map((snapshot) => ({
              snapshotId: snapshot.id,
              createdAt: snapshot.createdAt,
              reason: snapshot.reason,
              topicCount: snapshot.topicCount,
            })),
          };
        };
        // Main's own windows read on the daemon. An account replica is the
        // daemon's (CAN-9910 PR1) for every admitted caller, a Remote
        // Control bridge included: never listed in process, so its read
        // fails closed when the daemon can't answer.
        const deviceLocal = await host.isDeviceLocal(
          targetScope(params.target),
        );
        if (deviceLocal && !isDaemonRoutableCaller(context?.caller))
          return inProcess();
        return listMemorySnapshotsInDaemon(
          userOrProjectTarget(params.target),
          deviceLocal
            ? inProcess
            : (): Promise<never> =>
                Promise.reject(
                  new CanopyOperationError({
                    kind: 'capability_unavailable',
                    message: 'Synced memory is not available right now.',
                    retry: { kind: 'same_request' },
                  }),
                ),
        );
      },
      'core.memory.import.sources.list': async (params, context) => {
        const inProcess = async (): Promise<MemoryImportSourcesListResult> => {
          const workspaceId =
            params.workspaceId === undefined
              ? undefined
              : await knownWorkspace(host, params.workspaceId);
          const sources = await host.importSources(workspaceId);
          return {
            digest: sourcesDigest(sources),
            sources: sources.map(({ tool, label }) => ({ tool, label })),
          };
        };
        // Only main's own windows; the daemon checks the project itself.
        return isDaemonRoutableCaller(context?.caller)
          ? listMemoryImportSourcesInDaemon(params.workspaceId, inProcess)
          : inProcess();
      },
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
                true,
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
                true,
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
                true,
              ),
            () =>
              Promise.resolve({ ...ALREADY_RUNNING, previousSnapshotId: null }),
          ),
        ),
      // CAN-9905: core-daemon is the one writer, for every authorized
      // caller (a window, the Advisor's agent action, a tunneled device):
      // one keyed daemon call, nothing listed or staged here, no fallback.
      'core.memory.import.external': async (params) => {
        const workspaceId = params.workspaceId;
        const result = await importMemoryExternalInDaemon({
          ...(workspaceId === undefined ? {} : { workspaceId }),
          expectedSourcesDigest: params.expectedSourcesDigest,
          idempotencyKey: params._meta.idempotencyKey,
        });
        await host.importSettled?.(workspaceId, result);
        return result;
      },
    },
  };
}
