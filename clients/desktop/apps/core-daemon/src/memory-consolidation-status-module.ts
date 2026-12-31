import { join } from 'node:path';
import {
  CanopyOperationError,
  canopyInternalError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { ConsolidationRunTracker } from '@canopy/core-runtime/node/memory/consolidation';
import { readMemoryConsolidationStatus } from '@canopy/memory-store/consolidation-status';
import { MemoryPathNotContainedError } from '@canopy/memory-store/memory-files';
import {
  CORE_MEMORY_CONSOLIDATION_QUERY_DEFINITIONS,
  CORE_MEMORY_CONSOLIDATION_REPLICA_SCHEMA_REVISION,
  MEMORY_GRANTS,
  type ExplorerMemoryTarget,
} from '@canopy/protocol/canopy-core';
import {
  botMemoryUnavailable,
  createDaemonBotMemoryAdmission,
  type BotsEnabledCheck,
} from './memory-explorer-module';
import type { DaemonReplicaConsolidation } from './memory-consolidation-run';

export interface CoreMemoryConsolidationStatusOptions {
  /** The canonical data root storing device-local memory folders. */
  readonly dataRoot: string;
  /**
   * Whether the project is one the daemon's own read-only workspace reads
   * list. Absent, workspace memory is not served here.
   */
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  /**
   * The live Bots Labs gate for Bot-scope status. Absent, the daemon reads
   * `labs-experiments/bots-effective.json` (fail closed).
   */
  readonly isBotsEnabled?: BotsEnabledCheck;
  /** The signed-in account's replicas a user or project scope reads (PR2). */
  readonly replicas?: Pick<DaemonReplicaConsolidation, 'resolveScope'>;
  /** The daemon run module's tracker, overlaid as running and rebuilding. */
  readonly runTracker?: ConsolidationRunTracker;
}

/** What a leased caller needs for `core.memory.consolidation.status.get`. */
export const CORE_MEMORY_CONSOLIDATION_STATUS_CALLER_GRANTS = [
  MEMORY_GRANTS.read,
] as const;

function consolidationStopped(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service is stopping and no longer reads memory.',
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
    message: 'This service does not read project memory.',
    retry: { kind: 'never' },
  });
}

function scopeNotAccessible(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'This memory scope could not be accessed.',
    code: 'core.memory.entry.notFound',
    retry: { kind: 'never' },
  });
}

function wrapConsolidationStatusError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof MemoryPathNotContainedError) {
    return scopeNotAccessible();
  }
  return canopyInternalError('An unexpected memory error occurred.', error);
}

/**
 * Serves `core.memory.consolidation.status.get` over device-local memory
 * folders under `dataRoot` (CAN-9910 M2a) and the signed-in account's
 * replicas, with the daemon's own runs overlaid (PR2). The reader is the one
 * Electron main's in-process fallback uses, from `@canopy/memory-store`.
 */
export function createDaemonMemoryConsolidationStatusModule(
  options: CoreMemoryConsolidationStatusOptions,
): RuntimeModule {
  let stopped = false;
  const admission = createDaemonBotMemoryAdmission(
    options.isBotsEnabled !== undefined
      ? { isBotsEnabled: options.isBotsEnabled }
      : {},
  );

  const resolveScopeDir = async (
    target: ExplorerMemoryTarget,
    context: CanopyHandlerContext,
  ): Promise<string> => {
    if (target.scope === 'bot')
      return admission.admit(options.dataRoot, target.botId, context);
    const replica = options.replicas?.resolveScope(target);
    if (replica) return replica.dir;
    if (target.scope === 'user') return join(options.dataRoot, 'memory');
    if (options.workspaceKnown === undefined) {
      throw workspaceMemoryUnavailable();
    }
    if (!(await options.workspaceKnown(target.workspaceId, context))) {
      throw workspaceNotFound(target.workspaceId);
    }
    return join(options.dataRoot, 'workspaces', target.workspaceId, 'memory');
  };

  return defineRuntimeModule({
    name: 'core.memory.consolidation.status',
    plane: 'core',
    services: [
      {
        name: 'core.memory.consolidation.status',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: {
        'core.memory.consolidation.status.get':
          CORE_MEMORY_CONSOLIDATION_QUERY_DEFINITIONS[
            'core.memory.consolidation.status.get'
          ],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.memory.consolidation.status.get': async ({ target }, context) => {
          if (stopped) throw consolidationStopped();
          try {
            const scopeDir = await resolveScopeDir(target, context);
            const status = await readMemoryConsolidationStatus(
              scopeDir,
              options.dataRoot,
            );
            if (
              target.scope === 'bot' &&
              !(await admission.isAdmitted(options.dataRoot, target.botId))
            )
              throw botMemoryUnavailable();
            const tracker = options.runTracker;
            return {
              ...status,
              running: status.running || tracker?.isRunning(scopeDir) === true,
              rebuilding:
                status.rebuilding || tracker?.isRebuilding(scopeDir) === true,
            };
          } catch (error) {
            throw wrapConsolidationStatusError(error);
          }
        },
      },
      instructions: {},
      streams: {},
    },
    // Only a host that serves replicas advertises revision 2 (PR2).
    ...(options.replicas && {
      schemaRevisions: {
        'core.memory.consolidation.status.get':
          CORE_MEMORY_CONSOLIDATION_REPLICA_SCHEMA_REVISION,
      },
    }),
  });
}
