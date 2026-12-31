import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  CORE_MEMORY_CONSOLIDATION_REPLICA_SCHEMA_REVISION,
  CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS,
  MEMORY_GRANTS,
  type MemoryConsolidationRebuildResult,
  type MemoryConsolidationStatus,
  type ExplorerMemoryTarget,
} from '@canopy/protocol/canopy-core';
import { LOCAL_MEMORY_SYNCED_REBUILD_MESSAGE } from '@canopy/protocol/local-memory';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import {
  CanopyOperationError,
  canopyInternalError,
} from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { KeyedOutcomes } from '../../operations';
import { runManualConsolidation, runManualRebuild } from './manual-trigger';
import type {
  CoreMemoryConsolidationHostPort,
  CoreMemoryConsolidationStorePort,
} from './ports';
import {
  createConsolidationRunTracker,
  type ConsolidationRunTracker,
} from './run-tracker';

/** Grants a leased caller needs for consolidation run and rebuild. */
export const CORE_MEMORY_CONSOLIDATION_RUN_CALLER_GRANTS = [
  MEMORY_GRANTS.read,
  MEMORY_GRANTS.write,
] as const;

/** Operations served by the consolidation run/rebuild module (CAN-9910 M2b). */
export const CORE_MEMORY_CONSOLIDATION_RUN_OPERATIONS = [
  'core.memory.consolidation.run',
  'core.memory.consolidation.rebuild',
] as const;

export interface CoreMemoryConsolidationRunModuleOptions {
  /** The data root Electron main keeps its device-local memory under. */
  readonly dataRoot: string;
  readonly store: CoreMemoryConsolidationStorePort;
  readonly host: CoreMemoryConsolidationHostPort;
  /**
   * Whether the project is one the daemon's own read-only workspace reads list.
   * Absent, workspace targets are refused `capability_unavailable`.
   */
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  /** Shared single-run guard; defaults to a module-scoped tracker. */
  readonly runTracker?: ConsolidationRunTracker;
  /** Optional hook notified when a scope's memory changes. */
  readonly onScopeChanged?: (target: ExplorerMemoryTarget) => void;
  /**
   * Device-local Bot memory (CAN-9910 M-Bot). Absent, Bot targets are refused
   * `capability_unavailable`; a Bot never falls through to user memory.
   */
  readonly botScope?: ConsolidationBotScope;
  /** Synced account replicas (CAN-9910 PR2). Absent, every scope is device-local. */
  readonly replicaScope?: ConsolidationReplicaScope;
  /** Optional lifecycle hooks (e.g. registering the data root resolver). */
  readonly onStart?: () => void;
  readonly onStop?: () => void;
  readonly warn?: (message: string) => void;
}

function moduleStopped(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service is stopping and no longer serves memory.',
    retry: { kind: 'never' },
  });
}

function workspaceNotFound(workspaceId: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: `Project ${workspaceId} was not found.`,
    code: 'core.memory.workspace.notFound',
    retry: { kind: 'never' },
  });
}

function workspaceMemoryUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service does not write project memory.',
    retry: { kind: 'never' },
  });
}

function revisionConflict(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message:
      'This memory changed since it was read. List its snapshots again before replacing it.',
    code: 'core.memory.revisionConflict',
    retry: { kind: 'after_refresh', resource: 'core.memory.snapshot.list' },
  });
}

/** How a host admits Bot-scope consolidation. */
export interface ConsolidationBotScope {
  /** The admitted Bot's memory folder for this caller, or a typed refusal. */
  readonly dir: (
    botId: string,
    context: CanopyHandlerContext,
  ) => Promise<string>;
  /**
   * Checks Bot admission at each commit and before releasing the result,
   * with the owner's acknowledged Labs generation when one is bound.
   */
  readonly whileAdmitted: <T>(
    botId: string,
    run: () => Promise<T>,
    botGateGeneration: string | undefined,
  ) => Promise<T>;
}

/**
 * The signed-in account's synced replicas (CAN-9910 PR2). A user or project
 * target that resolves to one consolidates through cloud commits under the
 * replica's lease, never by writing its documents, and its rebuild is
 * skipped. Status still lands in the replica folder.
 */
export interface ConsolidationReplicaScope {
  /** The replica folder for the target, or null for device-local memory. */
  readonly dir: (
    target: Exclude<ExplorerMemoryTarget, { scope: 'bot' }>,
  ) => string | null;
  /** One synced consolidation; the host may resolve its model again under the lease. */
  readonly runConsolidationOnce: CoreMemoryConsolidationStorePort['runConsolidationOnce'];
}

function botMemoryUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This Bot memory is not available.',
    retry: { kind: 'never' },
  });
}

function replicaNotAdmitted(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This account memory is no longer available.',
    retry: { kind: 'never' },
  });
}

function keyReused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });
}

function invalidWorkspaceTarget(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message: 'Choose a memory workspace.',
    retry: { kind: 'never' },
  });
}

function resolveWorkspaceScopeDir(
  dataRoot: string,
  workspaceId: string,
): string {
  const workspacesRoot = resolve(dataRoot, 'workspaces');
  const candidate = resolve(workspacesRoot, workspaceId, 'memory');
  const rel = relative(workspacesRoot, candidate);
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    rel.includes('\0') ||
    /^[a-zA-Z]:/.test(rel)
  ) {
    throw invalidWorkspaceTarget();
  }
  return candidate;
}

function wrapConsolidationError(
  error: unknown,
  store: CoreMemoryConsolidationStorePort,
): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (store.isWriteAdmissionError(error)) return botMemoryUnavailable();
  if (store.isRevisionConflictError(error)) {
    return revisionConflict();
  }
  if (store.isRetryableScopeLockError(error)) {
    return new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The memory scope lock is held by another writer. Try again.',
      retry: { kind: 'same_idempotency_key' },
    });
  }
  if (store.isScopeLockError(error)) {
    return canopyInternalError(
      'The memory scope lock was lost while writing memory.',
      error,
    );
  }
  if (store.isHostUnavailableError(error)) {
    return new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        'Desktop host is unavailable to run memory consolidation helper.',
      retry: { kind: 'never' },
    });
  }
  if (store.isPathNotContainedError(error)) {
    return invalidWorkspaceTarget();
  }
  return canopyInternalError('An unexpected memory error occurred.', error);
}

/**
 * Runtime module serving `core.memory.consolidation.run` and
 * `core.memory.consolidation.rebuild` (CAN-9910 M2b).
 */
export function createCoreMemoryConsolidationRunModule(
  options: CoreMemoryConsolidationRunModuleOptions,
): RuntimeModule {
  let stopped = false;
  const runTracker = options.runTracker ?? createConsolidationRunTracker();
  const forgetRetryablePreExecutionRefusal = (error: unknown): boolean =>
    error instanceof CanopyOperationError &&
    error.payload.retry?.kind === 'same_idempotency_key';
  const runs = new KeyedOutcomes<MemoryConsolidationStatus>({
    reusedError: keyReused,
    forget: forgetRetryablePreExecutionRefusal,
  });
  const rebuilds = new KeyedOutcomes<MemoryConsolidationRebuildResult>({
    reusedError: keyReused,
    forget: forgetRetryablePreExecutionRefusal,
  });
  // A replica result is released (reply and replay) only while the target
  // still resolves to the replica it ran in.
  const replicaRuns = new WeakMap<object, string>();
  const admitReplica = (
    target: ExplorerMemoryTarget,
    scopeDir: string,
  ): void => {
    if (
      target.scope === 'bot' ||
      options.replicaScope?.dir(target) !== scopeDir
    )
      throw replicaNotAdmitted();
  };
  // Every replica write and read re-checks that admission; typed sync
  // refusals surface as errors, never as a persisted failed outcome.
  const replicaStore = (
    target: ExplorerMemoryTarget,
  ): CoreMemoryConsolidationStorePort => ({
    ...options.store,
    readStatus: async (scopeDir, running) => {
      admitReplica(target, scopeDir);
      return options.store.readStatus(scopeDir, running);
    },
    recordOutcome: async (scopeDir, outcome) => {
      admitReplica(target, scopeDir);
      return options.store.recordOutcome(scopeDir, outcome);
    },
    runConsolidationOnce: async (input) => {
      admitReplica(target, input.scopeDir);
      if (!options.replicaScope) throw replicaNotAdmitted();
      return options.replicaScope.runConsolidationOnce(input);
    },
    isWriteAdmissionError: (error) =>
      error instanceof CanopyOperationError ||
      options.store.isWriteAdmissionError(error),
  });

  const resolveScopeDir = async (
    target: Exclude<ExplorerMemoryTarget, { scope: 'bot' }>,
    context: CanopyHandlerContext,
  ): Promise<string> => {
    if (target.scope === 'user') return join(options.dataRoot, 'memory');
    if (options.workspaceKnown === undefined) {
      throw workspaceMemoryUnavailable();
    }
    if (!(await options.workspaceKnown(target.workspaceId, context))) {
      throw workspaceNotFound(target.workspaceId);
    }
    return resolveWorkspaceScopeDir(options.dataRoot, target.workspaceId);
  };

  /**
   * A Bot rebuild never touches the Bot's folder, not even its lock, unless
   * a model the host accepts for Bot memory resolves first (CAN-9910 M-Bot:
   * on-device only). Null when the rebuild may go ahead.
   */
  const refusedBotRebuild = async (
    target: ExplorerMemoryTarget,
    scopeDir: string,
    signal: AbortSignal,
  ): Promise<MemoryConsolidationRebuildResult | null> => {
    if (target.scope !== 'bot') return null;
    const resolved = await options.host.resolveModel(target, signal);
    if (resolved.status !== 'refused') return null;
    return {
      status: resolved.result,
      reason: resolved.reason,
      snapshotId: null,
      restoredInboxNotes: 0,
      restoredImports: 0,
      runs: 0,
      consolidation: await options.store.readStatus(scopeDir, false),
    };
  };

  const forTarget = async <T>(
    outcomes: KeyedOutcomes<T>,
    params: {
      readonly target: ExplorerMemoryTarget;
      readonly botGateGeneration?: string | undefined;
    },
    context: CanopyHandlerContext,
    execute: (scopeDir: string, replica: boolean) => Promise<T>,
  ): Promise<T> => {
    const { target } = params;
    const run = async (scopeDir: string, replica = false): Promise<T> => {
      try {
        const result = await execute(scopeDir, replica);
        if (replica) replicaRuns.set(result as object, scopeDir);
        return result;
      } catch (error) {
        throw wrapConsolidationError(error, options.store);
      }
    };
    // A replay shares the work, never the first caller's Bot admission.
    if (target.scope === 'bot') {
      if (stopped) throw moduleStopped();
      if (options.botScope === undefined) throw botMemoryUnavailable();
      const scopeDir = await options.botScope.dir(target.botId, context);
      return options.botScope.whileAdmitted(
        target.botId,
        () => outcomes.run(context, params, () => run(scopeDir)),
        params.botGateGeneration,
      );
    }
    const result = await outcomes.run(context, params, async () => {
      if (stopped) throw moduleStopped();
      const replica = options.replicaScope?.dir(target) ?? null;
      if (replica !== null) return run(replica, true);
      return run(await resolveScopeDir(target, context));
    });
    const replicaDir = replicaRuns.get(result as object);
    if (replicaDir !== undefined) admitReplica(target, replicaDir);
    return result;
  };

  return defineRuntimeModule({
    name: 'core.memory.consolidation.run',
    plane: 'core',
    services: [
      {
        name: 'core.memory.consolidation.run',
        plane: 'core',
        start: (): void => {
          options.onStart?.();
        },
        stop: {
          3: (): void => {
            stopped = true;
            options.onStop?.();
          },
        },
      },
    ],
    definitions: {
      queries: {},
      instructions: {
        'core.memory.consolidation.run':
          CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS[
            'core.memory.consolidation.run'
          ],
        'core.memory.consolidation.rebuild':
          CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS[
            'core.memory.consolidation.rebuild'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.memory.consolidation.run': (params, context) =>
          forTarget(runs, params, context, (scopeDir, replica) =>
            runManualConsolidation({
              scopeDir,
              target: params.target,
              store: replica ? replicaStore(params.target) : options.store,
              host: options.host,
              runTracker,
              ...(options.onScopeChanged
                ? { onScopeChanged: options.onScopeChanged }
                : {}),
              ...(options.warn ? { warn: options.warn } : {}),
              signal: context.signal,
            }),
          ),
        'core.memory.consolidation.rebuild': (params, context) =>
          forTarget(rebuilds, params, context, async (scopeDir, replica) => {
            // A replica changes only through cloud commits (as in main).
            if (replica)
              return {
                status: 'skipped',
                reason: LOCAL_MEMORY_SYNCED_REBUILD_MESSAGE,
                snapshotId: null,
                restoredInboxNotes: 0,
                restoredImports: 0,
                runs: 0,
                consolidation: await replicaStore(params.target).readStatus(
                  scopeDir,
                  runTracker.isRunning(scopeDir),
                ),
              };
            const refused = await refusedBotRebuild(
              params.target,
              scopeDir,
              context.signal,
            );
            if (refused !== null) return refused;
            return runManualRebuild({
              scopeDir,
              target: params.target,
              expectedRevision: params.expectedRevision,
              store: options.store,
              host: options.host,
              runTracker,
              ...(options.onScopeChanged
                ? { onScopeChanged: options.onScopeChanged }
                : {}),
              ...(options.warn ? { warn: options.warn } : {}),
              signal: context.signal,
            });
          }),
      },
      streams: {},
    },
    // Only a host that serves replicas advertises revision 2 (PR2).
    ...(options.replicaScope && {
      schemaRevisions: {
        'core.memory.consolidation.run':
          CORE_MEMORY_CONSOLIDATION_REPLICA_SCHEMA_REVISION,
        'core.memory.consolidation.rebuild':
          CORE_MEMORY_CONSOLIDATION_REPLICA_SCHEMA_REVISION,
      },
    }),
  });
}
