import {
  CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_SAVE_ERROR_CODES,
  CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_SAVE_INSTRUCTIONS,
  issueTrackerCredentialWriteOf,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import {
  saveIssueTrackerCredential,
  type IssueTrackerCredentialSaver,
} from '../vault/credential-module';
import { issueTrackerProviderUnknown } from './module';
import type { IssueTrackerRegistry } from './provider';

export interface IssueTrackerCredentialStorage {
  readonly providerId: string;
  readonly writeGrant: CanopyCallerDescriptor['grants'][number];
  readonly saver: IssueTrackerCredentialSaver;
}

function declaredSaveFailure(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { code } = error.payload;
  return CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_SAVE_ERROR_CODES.some(
    (declared) => declared === code,
  );
}

function saveFailed(clearing: boolean, cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: clearing
        ? 'core.integration.credential.removeFailed'
        : 'core.integration.credential.writeFailed',
      message: 'Credential storage could not complete the request.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function createIssueTrackerCredentialSaveModule(options: {
  readonly registry: IssueTrackerRegistry;
  readonly storage: readonly IssueTrackerCredentialStorage[];
}): RuntimeModule {
  const storage = new Map<string, IssueTrackerCredentialStorage>();
  for (const entry of options.storage) {
    if (!options.registry.get(entry.providerId))
      throw new Error(
        `Issue tracker credential storage names an unregistered provider: ${entry.providerId}`,
      );
    if (storage.has(entry.providerId))
      throw new Error(
        `Issue tracker credential storage is registered twice for provider: ${entry.providerId}`,
      );
    storage.set(entry.providerId, entry);
  }
  return defineRuntimeModule({
    name: 'core.integration.issueTracker.credential.save',
    plane: 'core',
    services: [],
    definitions: {
      queries: {},
      streams: {},
      instructions: CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_SAVE_INSTRUCTIONS,
    },
    handlers: {
      queries: {},
      streams: {},
      instructions: {
        'core.integration.issueTracker.credential.save': async (
          { providerId, secret },
          context,
        ) => {
          if (!options.registry.get(providerId))
            throw issueTrackerProviderUnknown();
          const entry = storage.get(providerId);
          if (!entry)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message:
                'This issue tracker has no credential storage on this core.',
              retry: { kind: 'never' },
            });
          if (!context.caller.grants.includes(entry.writeGrant))
            throw canopyPermissionDeniedError();
          try {
            return await saveIssueTrackerCredential(entry.saver, secret);
          } catch (error) {
            if (declaredSaveFailure(error)) throw error;
            throw saveFailed(
              issueTrackerCredentialWriteOf(secret).kind === 'clear',
              error,
            );
          }
        },
      },
    },
  });
}
