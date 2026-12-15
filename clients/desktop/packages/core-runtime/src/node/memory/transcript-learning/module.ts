import {
  CORE_MEMORY_INSTRUCTION_DEFINITIONS,
  MEMORY_GRANTS,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyInternalError,
} from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import {
  createChatLearningCoordinator,
  type ChatLearningCoordinator,
  type ChatLearningPorts,
  type ChatLearningTargetScope,
} from './learn';

/** Grants the daemon owner holds for `core.memory.chats.learn` (CAN-9910 M2c). */
export const CORE_MEMORY_CHATS_LEARN_OWNER_GRANTS = [
  MEMORY_GRANTS.learn,
] as const;

/** Operations registered by the chat transcript learning module. */
export const CORE_MEMORY_CHATS_LEARN_OPERATIONS = [
  'core.memory.chats.learn',
] as const;

export interface CoreMemoryChatsLearnModuleOptions {
  /** Only callers accepted by this owner predicate may invoke `core.memory.chats.learn`. */
  readonly isOwnerCaller: (context: CanopyHandlerContext) => boolean;
  /** Checks whether `localMemoryEnabled` is currently on before running. */
  readonly isLocalMemoryEnabled: () => Promise<boolean>;
  /**
   * Checks that a workspace target is known before learning project memory.
   * Absent, workspace targets are refused `capability_unavailable`.
   */
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  /** Defense-in-depth containment check for workspace scope directories. */
  readonly assertWorkspaceContained?: (workspaceId: string) => void;
  /** Core learning coordinator ports (storage, locks, policy, host callbacks). */
  readonly ports: ChatLearningPorts;
  /** Predicate identifying scope read-only errors from `@canopy/memory-store`. */
  readonly isReadOnlyError?: (error: unknown) => boolean;
  /** Predicate identifying scope lock errors from `@canopy/memory-store`. */
  readonly isLockError?: (error: unknown) => boolean;
  /** Predicate identifying path containment errors from `@canopy/memory-store`. */
  readonly isPathNotContainedError?: (error: unknown) => boolean;
  /** Receives the coordinator so the daemon scheduler can learn first (O6). */
  readonly onCoordinator?: (coordinator: ChatLearningCoordinator) => void;
  /** Called during stop phase 3 (e.g. flushing pending usage). */
  readonly onStop?: () => Promise<void> | void;
}

function moduleStopped(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service is stopping and no longer serves memory.',
    retry: { kind: 'never' },
  });
}

function localMemoryDisabled(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.memory.disabled',
    message: 'Local memory is disabled',
    retry: { kind: 'never' },
  });
}

function workspaceMemoryUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service does not serve project memory.',
    retry: { kind: 'never' },
  });
}

function workspaceNotFound(workspaceId: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.memory.workspace.notFound',
    message: `Project ${workspaceId} was not found.`,
    retry: { kind: 'never' },
  });
}

/**
 * Runtime module serving `core.memory.chats.learn` on `core-daemon` for the
 * launching desktop's proven owner (`owning-core`, CAN-9910 M2c).
 */
export function createCoreMemoryChatsLearnModule(
  options: CoreMemoryChatsLearnModuleOptions,
): RuntimeModule {
  let stopped = false;
  const stopController = new AbortController();
  const coordinator = createChatLearningCoordinator(options.ports);
  options.onCoordinator?.(coordinator);

  return defineRuntimeModule({
    name: 'core.memory.chats.learn',
    plane: 'core',
    services: [
      {
        name: 'core.memory.chats.learn',
        plane: 'core',
        stop: {
          3: async (): Promise<void> => {
            stopped = true;
            stopController.abort();
            await options.onStop?.();
          },
        },
      },
    ],
    definitions: {
      queries: {},
      instructions: {
        'core.memory.chats.learn':
          CORE_MEMORY_INSTRUCTION_DEFINITIONS['core.memory.chats.learn'],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.memory.chats.learn': async (params, context) => {
          if (stopped) throw moduleStopped();
          if (!options.isOwnerCaller(context)) {
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'Chat learning is available only to the desktop owner.',
              retry: { kind: 'never' },
            });
          }
          if (!(await options.isLocalMemoryEnabled())) {
            throw localMemoryDisabled();
          }
          if (
            (params.memory === 'workspace') !==
            (params.workspaceId !== undefined)
          ) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'Name exactly one memory scope.',
              retry: { kind: 'never' },
            });
          }

          let scope: ChatLearningTargetScope;
          if (
            params.memory === 'workspace' &&
            params.workspaceId !== undefined
          ) {
            if (options.workspaceKnown === undefined) {
              throw workspaceMemoryUnavailable();
            }
            if (!(await options.workspaceKnown(params.workspaceId, context))) {
              throw workspaceNotFound(params.workspaceId);
            }
            if (options.assertWorkspaceContained) {
              try {
                options.assertWorkspaceContained(params.workspaceId);
              } catch {
                throw workspaceNotFound(params.workspaceId);
              }
            }
            scope = { scope: 'workspace', workspaceId: params.workspaceId };
          } else {
            scope = { scope: 'user' };
          }

          if (stopped) throw moduleStopped();
          if (context.signal.aborted) {
            throw new CanopyOperationError({
              kind: 'cancelled',
              message: 'Chat learning was cancelled.',
              retry: { kind: 'never' },
            });
          }

          try {
            return await coordinator.learn(
              scope,
              AbortSignal.any([context.signal, stopController.signal]),
            );
          } catch (error) {
            if (error instanceof CanopyOperationError) throw error;
            if (stopped) throw moduleStopped();
            if (context.signal.aborted) {
              throw new CanopyOperationError({
                kind: 'cancelled',
                message: 'Chat learning was cancelled.',
                retry: { kind: 'never' },
              });
            }
            if (options.isPathNotContainedError?.(error)) {
              throw new CanopyOperationError({
                kind: 'not_found',
                message: 'Memory scope path is not available.',
                retry: { kind: 'never' },
              });
            }
            if (options.isReadOnlyError?.(error)) {
              throw new CanopyOperationError({
                kind: 'failed_precondition',
                message: 'This memory scope is read-only.',
                retry: { kind: 'never' },
              });
            }
            if (options.isLockError?.(error)) {
              throw new CanopyOperationError({
                kind: 'unavailable',
                message:
                  'The memory scope lock is held by another writer. Try again.',
                retry: { kind: 'same_request' },
              });
            }
            throw canopyInternalError(
              'Chat learning failed unexpectedly.',
              error,
            );
          }
        },
      },
      streams: {},
    },
  });
}
