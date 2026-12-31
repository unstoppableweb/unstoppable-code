import { cp, lstat, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  COST_GRANTS,
  COST_INDEX_INSTRUCTION_DEFINITIONS,
  COST_INDEX_QUERY_DEFINITIONS,
  COST_INDEX_STREAM_DEFINITIONS,
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type {
  CostScopeRef,
  CostViewResult,
  CostErrorReason,
} from '@canopy/protocol/cost-view';
import {
  createDaemonCostIndexHost,
  type DaemonCostIndexHost,
  type DaemonCostIndexHostOptions,
} from './host';
import {
  dropCostScopeWatches,
  onCostUpdated,
  unwatchCostScope,
  watchCostScope,
  watchedCostScopes,
} from './events';
import {
  collectOrphanedCost,
  COST_GC_GRACE_MS,
  importLegacyCost,
  readRetainedCost,
  summaryIncarnation,
} from './maintenance';
import { createCostIndexScheduler, type CostIndexScheduler } from './scheduler';
import { CostIndexStore } from './store';

/*
 * CAN-9905 (Ruling 15:13, option C): the cost index on core-daemon, its only
 * writer, on macOS, Linux and Windows. The store, its classifier, the
 * checkpoint, live entries and the cost kept for archived containers all live
 * under `<dataRoot>/cost-index/`; nothing in Electron main writes there and
 * main has no in-process fallback. Main calls these operations:
 * - the reads (`core.cost.{scope,chat,pipelineRun}.get`, the same operations
 *   the read-only daemon reads served) and `core.cost.index.refresh`;
 * - the archive lifecycle: archive, resume, restore and retire, each of which
 *   schedules its own refresh (Ruling 15:13 b: no notify operation);
 * - `core.cost.retained.get` for the archive list and disk-usage line,
 *   `core.cost.auditDay.seal` for audit retention, and the watched scopes and
 *   `core.cost.updates` stream for the panels.
 */

/** The grants Electron main's cost connection holds. */
export const CORE_COST_INDEX_CALLER_GRANTS = [
  COST_GRANTS.read,
  COST_GRANTS.index,
] as const;

type FailureReason =
  | 'no_scope'
  | 'runtime_unavailable'
  | 'NOT_FOUND'
  | 'SCOPE_SEALED'
  | 'UNKNOWN';

const FAILURES: Record<
  FailureReason,
  {
    readonly kind:
      | 'not_found'
      | 'unavailable'
      | 'failed_precondition'
      | 'internal';
    readonly code:
      | 'core.cost.noScope'
      | 'core.cost.runtimeUnavailable'
      | 'core.cost.notFound'
      | 'core.cost.scopeSealed'
      | 'core.cost.unknown';
    readonly message: string;
  }
> = {
  no_scope: {
    kind: 'not_found',
    code: 'core.cost.noScope',
    message: 'This work scope is not available.',
  },
  runtime_unavailable: {
    kind: 'unavailable',
    code: 'core.cost.runtimeUnavailable',
    message: 'The cost service is temporarily unavailable.',
  },
  NOT_FOUND: {
    kind: 'not_found',
    code: 'core.cost.notFound',
    message: 'No cost data was found for the requested item.',
  },
  SCOPE_SEALED: {
    kind: 'failed_precondition',
    code: 'core.cost.scopeSealed',
    message: 'This work scope is sealed and cannot be refreshed.',
  },
  UNKNOWN: {
    kind: 'internal',
    code: 'core.cost.unknown',
    message: 'The cost request could not be completed.',
  },
};

/** A content-free refusal; messages never name a path or an ID. */
export function costFailure(
  reason: FailureReason,
  retry: 'never' | 'same_request' | 'same_idempotency_key' = 'never',
): CanopyOperationError {
  const mapping = FAILURES[reason];
  return new CanopyOperationError({
    kind: mapping.kind,
    code: mapping.code,
    message: mapping.message,
    details: { reason },
    retry: { kind: reason === 'runtime_unavailable' ? retry : 'never' },
  });
}

function errorReason(reason: CostErrorReason): FailureReason {
  return reason === 'NOT_FOUND' || reason === 'SCOPE_SEALED'
    ? reason
    : 'UNKNOWN';
}

function unwrap<Value>(
  result: CostViewResult<Value>,
  retry: 'same_request' | 'same_idempotency_key' = 'same_request',
): Value {
  switch (result.status) {
    case 'ok':
      return result.value;
    case 'unavailable':
      throw costFailure(
        result.reason === 'not_served' ? 'UNKNOWN' : result.reason,
        retry,
      );
    case 'error':
      throw costFailure(errorReason(result.reason));
  }
}

async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

export interface DaemonCostIndexOptions extends DaemonCostIndexHostOptions {
  readonly log?: {
    warn(message: string, details?: Record<string, unknown>): void;
  };
  readonly idleIntervalMs?: number;
  readonly watchedIntervalMs?: number;
  readonly gcIntervalMs?: number;
  readonly gcGraceMs?: number;
}

export interface DaemonCostIndex {
  readonly module: RuntimeModule;
  readonly store: CostIndexStore;
  readonly host: DaemonCostIndexHost;
  /** Imports legacy folders once, then starts the scheduler and collector. */
  start(): Promise<void>;
  /** Stops every timer; the files stay as they are. */
  dispose(): void;
}

/** The watcher namespace of one caller, so it only adds and drops its own. */
function watcherPrefix(clientInstanceId: string | undefined): string {
  return `${clientInstanceId ?? 'anonymous'}\u0000`;
}

export function createDaemonCostIndex(
  options: DaemonCostIndexOptions,
): DaemonCostIndex {
  const host = createDaemonCostIndexHost(options);
  const store = new CostIndexStore(host);
  const now = options.now ?? ((): Date => new Date());
  let scheduler: CostIndexScheduler | null = null;
  const missingSince = new Map<string, number>();
  let gcTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let started: Promise<void> | null = null;

  const warn = (message: string, error?: unknown): void => {
    options.log?.warn(message, {
      // The error's name only: messages can carry host paths.
      kind: error instanceof Error ? error.name : typeof error,
    });
  };

  const collect = async (): Promise<void> => {
    try {
      await collectOrphanedCost(
        host,
        {
          missingSince,
          retireEntry: (projectId, worktreeId) =>
            store.retireScope({ kind: 'entry', projectId, worktreeId }),
        },
        now,
        options.gcGraceMs ?? COST_GC_GRACE_MS,
      );
    } catch (error) {
      warn('Cost index collection failed; a later pass retries', error);
    }
  };

  const start = (): Promise<void> => {
    started ??= (async (): Promise<void> => {
      try {
        await importLegacyCost(host, options.dataRoot, now);
      } catch (error) {
        // No marker is written, so the next start imports again. What was
        // not copied is rebuilt from the audit where it is still kept.
        warn('Legacy cost import failed; the next start retries', error);
      }
      if (disposed) return;
      scheduler = createCostIndexScheduler({
        refreshInternal: (trigger, scope) =>
          store.refreshInternal(trigger, scope),
        hasAuditGrowth: () => store.hasAuditGrowth(),
        watchedScopes: watchedCostScopes,
        ...(options.idleIntervalMs === undefined
          ? {}
          : { idleIntervalMs: options.idleIntervalMs }),
        ...(options.watchedIntervalMs === undefined
          ? {}
          : { watchedIntervalMs: options.watchedIntervalMs }),
      });
      gcTimer = setInterval((): void => {
        void collect();
      }, options.gcIntervalMs ?? COST_GC_GRACE_MS);
      gcTimer.unref?.();
      void collect();
    })();
    return started;
  };

  /** Every operation waits for the import, so it never reads a half-copied root. */
  const ready = async (): Promise<void> => {
    await start();
  };

  const entry = (projectId: string, worktreeId: string): CostScopeRef => ({
    kind: 'entry',
    projectId,
    worktreeId,
  });

  const module = defineRuntimeModule({
    name: 'core.cost.index',
    plane: 'core',
    definitions: {
      queries: {
        'core.cost.scope.get': CORE_QUERY_DEFINITIONS['core.cost.scope.get'],
        'core.cost.chat.get': CORE_QUERY_DEFINITIONS['core.cost.chat.get'],
        'core.cost.pipelineRun.get':
          CORE_QUERY_DEFINITIONS['core.cost.pipelineRun.get'],
        'core.cost.retained.get':
          COST_INDEX_QUERY_DEFINITIONS['core.cost.retained.get'],
      },
      instructions: {
        'core.cost.index.refresh':
          CORE_INSTRUCTION_DEFINITIONS['core.cost.index.refresh'],
        'core.cost.scope.watch':
          COST_INDEX_INSTRUCTION_DEFINITIONS['core.cost.scope.watch'],
        'core.cost.scope.unwatch':
          COST_INDEX_INSTRUCTION_DEFINITIONS['core.cost.scope.unwatch'],
        'core.cost.scope.archive':
          COST_INDEX_INSTRUCTION_DEFINITIONS['core.cost.scope.archive'],
        'core.cost.scope.resume':
          COST_INDEX_INSTRUCTION_DEFINITIONS['core.cost.scope.resume'],
        'core.cost.scope.restore':
          COST_INDEX_INSTRUCTION_DEFINITIONS['core.cost.scope.restore'],
        'core.cost.scope.retire':
          COST_INDEX_INSTRUCTION_DEFINITIONS['core.cost.scope.retire'],
        'core.cost.auditDay.seal':
          COST_INDEX_INSTRUCTION_DEFINITIONS['core.cost.auditDay.seal'],
      },
      streams: {
        'core.cost.updates': COST_INDEX_STREAM_DEFINITIONS['core.cost.updates'],
      },
    },
    handlers: {
      queries: {
        'core.cost.scope.get': async (params) => {
          await ready();
          return unwrap(await store.getScope(params));
        },
        'core.cost.chat.get': async (params) => {
          await ready();
          return unwrap(await store.getChat(params));
        },
        'core.cost.pipelineRun.get': async (params) => {
          await ready();
          return unwrap(await store.getPipelineRun(params));
        },
        'core.cost.retained.get': async (params) => {
          await ready();
          const containers = [];
          for (const container of params.containers) {
            containers.push(
              await readRetainedCost(
                host,
                params.projectId,
                container.containerId,
                container.incarnation,
              ),
            );
          }
          return { containers };
        },
      },
      instructions: {
        'core.cost.index.refresh': async (params) => {
          await ready();
          return unwrap(
            await store.refresh({
              scope: params.scope,
              trigger: params.trigger,
            }),
            'same_idempotency_key',
          );
        },
        'core.cost.scope.watch': (params, context) => {
          watchCostScope(
            `${watcherPrefix(context.caller.clientInstanceId)}${params.watcherId}`,
            params.scope,
          );
          return Promise.resolve({});
        },
        'core.cost.scope.unwatch': (params, context) => {
          unwatchCostScope(
            `${watcherPrefix(context.caller.clientInstanceId)}${params.watcherId}`,
            params.scope,
          );
          return Promise.resolve({});
        },
        'core.cost.scope.archive': async (params) => {
          await ready();
          const scope = entry(params.projectId, params.worktreeId);
          const retained = {
            kind: 'retained',
            projectId: params.projectId,
            containerId: params.containerId,
          } as const;
          const target = host.layout.retainedDir(
            params.projectId,
            params.containerId,
          );
          await store.refreshInternal('archive', scope);
          await store.sealScope(scope);
          const location = await host.resolveScope(scope);
          const captured = await host.withRetainedLock(
            retained,
            async (): Promise<boolean> => {
              // Main may refuse an archive after cost capture, then reuse
              // the container ID. Only a committed incarnation owns its copy.
              const manifest = await host.readManifest(
                params.projectId,
                params.containerId,
              );
              if (
                manifest &&
                (await summaryIncarnation(target)) === manifest.createdAt
              ) {
                missingSince.delete(target);
                return true;
              }
              if (location === null || !(await present(location.directory)))
                return false;
              await mkdir(join(target, '..'), { recursive: true });
              const staging = `${target}.capture-${String(process.pid)}`;
              await rm(staging, { recursive: true, force: true });
              try {
                await cp(location.directory, staging, { recursive: true });
                await rm(target, { recursive: true, force: true });
                await rename(staging, target);
                missingSince.delete(target);
              } finally {
                await rm(staging, { recursive: true, force: true });
              }
              return true;
            },
          );
          scheduler?.schedule();
          return { captured };
        },
        'core.cost.scope.resume': async (params) => {
          await ready();
          await store.resumeScope(entry(params.projectId, params.worktreeId));
          return {};
        },
        'core.cost.scope.restore': async (params) => {
          await ready();
          let source = host.layout.retainedDir(
            params.projectId,
            params.containerId,
          );
          if (!(await present(source))) {
            // Archived before the move and not imported yet: read the legacy
            // copy in place; it is never written.
            source = join(
              await host.containerDir(params.projectId, params.containerId),
              'cost',
            );
            if (!(await present(source))) return { restored: false };
          }
          await store.restoreScope(
            source,
            entry(params.projectId, params.worktreeId),
            params.incarnation,
          );
          scheduler?.schedule();
          return { restored: true };
        },
        'core.cost.scope.retire': async (params) => {
          await ready();
          const scope = entry(params.projectId, params.worktreeId);
          await store.retireScope(scope);
          await rm(
            host.layout.entryDir(
              params.projectId,
              worktreeStorageKey(params.projectId, params.worktreeId),
            ),
            { recursive: true, force: true },
          );
          scheduler?.schedule();
          return {};
        },
        'core.cost.auditDay.seal': async (params) => {
          await ready();
          const consumed = await store.catchUpAndSealDay(params.dayFilename);
          return {
            consumed:
              consumed === null
                ? null
                : {
                    size: consumed.size,
                    mtimeMs: consumed.mtimeMs,
                    ...(consumed.ino === undefined || consumed.ino < 0
                      ? {}
                      : { ino: consumed.ino }),
                  },
          };
        },
      },
      streams: {
        'core.cost.updates': (_params, context, sink) => {
          // Electron main follows this stream from its start: the index
          // starts with it, never in a daemon no main attached to.
          void start();
          const prefix = watcherPrefix(context.caller.clientInstanceId);
          const unsubscribe = onCostUpdated((event): void => {
            if (sink.emit(event) === null) {
              unsubscribe();
              dropCostScopeWatches(prefix);
            }
          });
          return Promise.resolve((): void => {
            unsubscribe();
            // A closed stream is a gone view host: its watches go with it.
            dropCostScopeWatches(prefix);
          });
        },
      },
    },
  });

  return {
    module,
    store,
    host,
    start,
    dispose(): void {
      disposed = true;
      scheduler?.dispose();
      scheduler = null;
      if (gcTimer !== null) clearInterval(gcTimer);
      gcTimer = null;
    },
  };
}
