import {
  CORE_MEMORY_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_QUERY_DEFINITIONS,
  CORE_MEMORY_STREAM_DEFINITIONS,
  MEMORY_GRANTS,
  type ExplorerMemoryTarget,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  createCoreMemoryHandlers,
  type CoreMemoryPolicyPort,
  type CoreMemoryStorePort,
  type LocalMemoryScopeRequest,
} from './tools-handlers';
import type { MemoryScopeWatchRegistry } from './watch';

/** Grants a leased caller needs for memory agent tools and scope events. */
export const CORE_MEMORY_TOOLS_CALLER_GRANTS = [
  MEMORY_GRANTS.read,
  MEMORY_GRANTS.write,
] as const;

export interface CoreMemoryModuleOptions {
  readonly policy: CoreMemoryPolicyPort;
  readonly store: CoreMemoryStorePort;
  readonly watchRegistry: MemoryScopeWatchRegistry;
  /** The daemon/host authority ID accepted for `agent-action:<chatId>` callers. */
  readonly trustedAuthorityId: string;
  /**
   * Checks that a workspace target is known before opening `core.memory.scope.events`.
   * Absent, workspace scope streams are refused `capability_unavailable`.
   */
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  /** Optional containment/admission check for Bot scope streams before opening. */
  readonly assertBotStreamAdmitted?: (
    target: Extract<ExplorerMemoryTarget, { scope: 'bot' }>,
  ) => Promise<void>;
  /** Called during stop phase 3 (e.g. flushing pending usage). */
  readonly onStop?: () => Promise<void> | void;
  readonly schemaRevisions?: Readonly<Record<string, number>>;
}

function memoryModuleStopped(): CanopyOperationError {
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
    message: 'This service does not watch project memory.',
    retry: { kind: 'never' },
  });
}

function botScopeUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.memory.scopeUnavailable',
    message: 'Bot memory scope is unavailable.',
    retry: { kind: 'never' },
  });
}

/**
 * Runtime module serving the memory agent tools (`core.memory.search`,
 * `core.memory.entry.get`, `core.memory.entry.append`, `core.memory.scopes.list`)
 * and scope watch stream (`core.memory.scope.events`) (CAN-9910 M1b).
 */
export function createCoreMemoryModule(
  options: CoreMemoryModuleOptions,
): RuntimeModule {
  let stopped = false;

  const toolHandlers = createCoreMemoryHandlers({
    policy: options.policy,
    store: options.store,
    trustedAuthorityId: options.trustedAuthorityId,
    onScopeChanged: (scope: LocalMemoryScopeRequest) => {
      options.watchRegistry.notifyChanged(scope);
    },
  });

  const activeEnders = new Set<() => void>();

  return defineRuntimeModule({
    name: 'core.memory.tools',
    plane: 'core',
    services: [
      {
        name: 'core.memory.tools',
        plane: 'core',
        stop: {
          3: async (): Promise<void> => {
            stopped = true;
            for (const end of Array.from(activeEnders)) end();
            activeEnders.clear();
            options.watchRegistry.close();
            await options.onStop?.();
          },
        },
      },
    ],
    definitions: {
      queries: {
        'core.memory.search':
          CORE_MEMORY_QUERY_DEFINITIONS['core.memory.search'],
        'core.memory.entry.get':
          CORE_MEMORY_QUERY_DEFINITIONS['core.memory.entry.get'],
        'core.memory.scopes.list':
          CORE_MEMORY_QUERY_DEFINITIONS['core.memory.scopes.list'],
      },
      instructions: {
        'core.memory.entry.append':
          CORE_MEMORY_INSTRUCTION_DEFINITIONS['core.memory.entry.append'],
      },
      streams: {
        'core.memory.scope.events':
          CORE_MEMORY_STREAM_DEFINITIONS['core.memory.scope.events'],
      },
    },
    handlers: {
      queries: {
        'core.memory.search': async (params, context) => {
          if (stopped) throw memoryModuleStopped();
          return toolHandlers.queries['core.memory.search'](params, context);
        },
        'core.memory.entry.get': async (params, context) => {
          if (stopped) throw memoryModuleStopped();
          return toolHandlers.queries['core.memory.entry.get'](params, context);
        },
        'core.memory.scopes.list': async (params, context) => {
          if (stopped) throw memoryModuleStopped();
          return toolHandlers.queries['core.memory.scopes.list'](
            params,
            context,
          );
        },
      },
      instructions: {
        'core.memory.entry.append': async (params, context) => {
          if (stopped) throw memoryModuleStopped();
          return toolHandlers.instructions['core.memory.entry.append'](
            params,
            context,
          );
        },
      },
      streams: {
        'core.memory.scope.events': async ({ target }, context, sink) => {
          if (stopped) throw memoryModuleStopped();
          if (target.scope === 'workspace') {
            if (options.workspaceKnown === undefined) {
              throw workspaceMemoryUnavailable();
            }
            if (!(await options.workspaceKnown(target.workspaceId, context))) {
              throw workspaceNotFound(target.workspaceId);
            }
          } else if (
            target.scope === 'bot' &&
            options.assertBotStreamAdmitted
          ) {
            try {
              await options.assertBotStreamAdmitted(target);
            } catch {
              throw botScopeUnavailable();
            }
          }
          if (stopped) {
            throw memoryModuleStopped();
          }
          if (context.signal.aborted) {
            throw new CanopyOperationError({
              kind: 'cancelled',
              message: 'The memory scope watch stream was cancelled.',
              retry: { kind: 'never' },
            });
          }

          let unsubscribe: (() => void) | null = null;
          let closed = false;

          const endStream = (): void => {
            if (closed) return;
            closed = true;
            activeEnders.delete(endStream);
            unsubscribe?.();
            unsubscribe = null;
            sink.end('completed');
          };

          try {
            unsubscribe = await options.watchRegistry.watchScope(
              target,
              (item) => {
                if (closed || stopped) return;
                if (sink.emit(item) === null) {
                  closed = true;
                  activeEnders.delete(endStream);
                  unsubscribe?.();
                  unsubscribe = null;
                }
              },
              () => endStream(),
            );
          } catch (error) {
            if (target.scope === 'bot') throw botScopeUnavailable();
            if (stopped) throw memoryModuleStopped();
            throw error;
          }

          if (closed || stopped || context.signal.aborted) {
            endStream();
            return;
          }

          activeEnders.add(endStream);
          return (): void => {
            if (closed) return;
            closed = true;
            activeEnders.delete(endStream);
            unsubscribe?.();
            unsubscribe = null;
          };
        },
      },
    },
    ...(options.schemaRevisions !== undefined
      ? { schemaRevisions: options.schemaRevisions }
      : {}),
  });
}
