import {
  CORE_CONFIG_ENVIRONMENT_INSTRUCTION_DEFINITIONS,
  type ConfigEnvironmentSaveResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  EnvironmentConfigStoreCancelledError,
  EnvironmentConfigStoreConflictError,
  EnvironmentConfigStoreDeadlineExceededError,
  EnvironmentConfigStoreInvalidArgumentError,
  EnvironmentConfigStoreTooLargeError,
  EnvironmentConfigStoreUnavailableError,
  type EnvironmentConfigFileStore,
} from './store';

function asOperationError(error: unknown): unknown {
  if (error instanceof EnvironmentConfigStoreConflictError) {
    return new CanopyOperationError({
      kind: 'conflict',
      code: 'core.config.environment.conflict',
      message: error.message,
      retry: { kind: 'never' },
    });
  }
  if (error instanceof EnvironmentConfigStoreTooLargeError) {
    return new CanopyOperationError({
      kind: 'invalid_argument',
      code: 'core.config.environment.tooLarge',
      message: error.message,
      retry: { kind: 'never' },
    });
  }
  if (error instanceof EnvironmentConfigStoreInvalidArgumentError) {
    return new CanopyOperationError({
      kind: 'invalid_argument',
      message: error.message,
      retry: { kind: 'never' },
    });
  }
  if (error instanceof EnvironmentConfigStoreCancelledError) {
    return new CanopyOperationError({
      kind: 'cancelled',
      message: error.message,
      retry: { kind: 'never' },
    });
  }
  if (error instanceof EnvironmentConfigStoreDeadlineExceededError) {
    return new CanopyOperationError({
      kind: 'deadline_exceeded',
      message: error.message,
      retry: { kind: 'same_request' },
    });
  }
  if (error instanceof EnvironmentConfigStoreUnavailableError) {
    return new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.config.environment.unavailable',
      message: error.message,
      details: { effects: error.stage === 'flush' ? 'unknown' : 'none' },
      retry: { kind: 'same_request' },
    });
  }
  return error;
}

export function createCoreConfigEnvironmentModule(options: {
  readonly store: EnvironmentConfigFileStore;
  readonly authorize?: (context: CanopyHandlerContext) => void;
}): RuntimeModule {
  const { store, authorize } = options;
  return defineRuntimeModule({
    name: 'core.config.environment',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_CONFIG_ENVIRONMENT_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      streams: {},
      instructions: {
        'core.config.environment.save': async (
          params,
          context,
        ): Promise<ConfigEnvironmentSaveResult> => {
          authorize?.(context);
          try {
            return await store.save(params, {
              signal: context.signal,
              ...(context.metadata.deadlineAt !== undefined
                ? { deadlineAt: context.metadata.deadlineAt }
                : {}),
            });
          } catch (error) {
            throw asOperationError(error);
          }
        },
      },
    },
  });
}
