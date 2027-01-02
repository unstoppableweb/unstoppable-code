import {
  ConfigDocumentGetResultSchema,
  ConfigDocumentLoadErrorSchema,
  applyPreferenceSaveRules,
  changedDaemonOwnedPreferenceKey,
  mergeUsageDataPatch,
  type ConfigDocumentExpectedEnablement,
  type ConfigDocumentGetResult,
  type ConfigDocumentLoadError,
  type ConfigDocumentOwnerUpdateParams,
  type ConfigDocumentRevision,
  type ConfigDocumentUpdateParams,
  type ConfigDocumentUpdateResult,
  type ConfigLegacyClientLocalGetResult,
  type ConfigNotificationOfferMigrateResult,
} from '@canopy/protocol/canopy-core/core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  StorageWriteRefusedError,
  isStorageOutcomeUnknownError,
} from '../../storage';
import { StorageRowOwnerError } from '../../storage/owner-records';
import { KeyedOutcomes } from '../operations/keyed-outcomes';
import { isRecord } from '../w5/commit-log/is-record';
import type { PreferencesLoadError } from './codec';
import {
  configDocumentRevision,
  type ConfigCommitEvents,
} from './commit-events';
import type {
  DaemonPreferences,
  DaemonStoredPreferences,
} from './daemon-document';
import { PreferencesRecoveryRequiredError } from './errors';
import {
  enablementSnapshotOfCommit,
  isPreferencesEnablementChainUnbroken,
} from './generation';
import {
  legacyClientLocalOf,
  readLegacyClientLocal,
} from './legacy-client-local';

const DOCUMENT_RESOURCE = 'core.config.document';

type Context = CanopyHandlerContext;

export interface CoreConfigDocumentHandlers {
  readonly queries: {
    'core.config.document.get': (
      params: object,
      context: Context,
    ) => Promise<ConfigDocumentGetResult>;
    'core.config.legacyClientLocal.get': (
      params: object,
      context: Context,
    ) => Promise<ConfigLegacyClientLocalGetResult>;
  };
  readonly instructions: {
    'core.config.document.update': (
      params: ConfigDocumentUpdateParams,
      context: Context,
    ) => Promise<ConfigDocumentUpdateResult>;
    'core.config.document.ownerUpdate': (
      params: ConfigDocumentOwnerUpdateParams,
      context: Context,
    ) => Promise<ConfigDocumentGetResult>;
    'core.config.loadError.acknowledge': (
      params: { readonly timestamp: string },
      context: Context,
    ) => Promise<{
      acknowledged: boolean;
      loadError: ConfigDocumentLoadError | null;
    }>;
    'core.config.document.migrateNotificationOffer': (
      params: object,
      context: Context,
    ) => Promise<ConfigNotificationOfferMigrateResult>;
  };
}

export interface CoreConfigDocumentHandlersOptions {
  readonly preferences: DaemonPreferences;
  readonly events: ConfigCommitEvents;
  readonly enforcedPaths?: () => readonly string[];
  readonly admitWrite?: () => void;
}

function projectLoadError(
  error: PreferencesLoadError | null,
): ConfigDocumentLoadError | null {
  if (error === null) return null;
  const required = {
    timestamp: error.timestamp,
    reason: error.reason,
    backedUp: error.backupPath !== undefined,
    restored: error.restoredFromPath !== undefined,
  };
  const actual = error.actualVersion;
  const full = ConfigDocumentLoadErrorSchema.safeParse({
    ...required,
    ...(error.code !== undefined && { code: error.code }),
    ...(error.expectedVersion !== undefined && {
      expectedVersion: error.expectedVersion,
    }),
    ...((actual === null ||
      ['string', 'number', 'boolean'].includes(typeof actual)) && {
      actualVersion: actual,
    }),
  });
  return full.success
    ? full.data
    : ConfigDocumentLoadErrorSchema.parse(required);
}

function refusal(
  kind: 'conflict' | 'invalid_argument' | 'failed_precondition' | 'unavailable',
  message: string,
  options: {
    code?:
      | 'core.config.invalidState'
      | 'core.config.revisionConflict'
      | 'core.config.enablementChainBroken'
      | 'core.config.protectedKey';
    retry?: 'never' | 'same_idempotency_key' | 'same_request' | 'after_refresh';
  } = {},
): CanopyOperationError {
  const retry = options.retry ?? 'never';
  return new CanopyOperationError({
    kind,
    message,
    ...(options.code !== undefined && { code: options.code }),
    retry:
      retry === 'after_refresh'
        ? { kind: retry, resource: DOCUMENT_RESOURCE }
        : { kind: retry },
  });
}

const notKeptHere = (message: string, cause: Error): CanopyOperationError =>
  new CanopyOperationError(
    { kind: 'capability_unavailable', message, retry: { kind: 'never' } },
    cause,
  );

function operationError(
  error: unknown,
  unknownRetry:
    | 'same_idempotency_key'
    | 'same_request' = 'same_idempotency_key',
): unknown {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof PreferencesRecoveryRequiredError)
    return refusal(
      'failed_precondition',
      'Preferences could not be read, so nothing was saved.',
      { code: 'core.config.invalidState', retry: 'after_refresh' },
    );
  if (error instanceof StorageRowOwnerError)
    return notKeptHere(error.message, error);
  if (error instanceof StorageWriteRefusedError)
    return notKeptHere('This core does not keep preferences.', error);
  if (isStorageOutcomeUnknownError(error))
    return refusal(
      'unavailable',
      'The preferences save may not have completed.',
      {
        retry: unknownRetry,
      },
    );
  return error;
}

function assertUsageDataPatch(patch: Record<string, unknown>): void {
  if (!('usageData' in patch)) return;
  const { usageData } = patch;
  if (
    isRecord(usageData) &&
    Object.values(usageData).every((choice) => typeof choice === 'boolean')
  )
    return;
  throw refusal(
    'invalid_argument',
    'Usage data choices must each be on or off.',
  );
}

function isFinal(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'conflict' ||
      error.payload.kind === 'invalid_argument')
  );
}

export function createCoreConfigDocumentHandlers(
  options: CoreConfigDocumentHandlersOptions,
): CoreConfigDocumentHandlers {
  const { repository, codec } = options.preferences;
  const { events } = options;
  const enforcedPaths = options.enforcedPaths ?? ((): string[] => []);
  const keyed = <T>(): KeyedOutcomes<T> =>
    new KeyedOutcomes<T>({
      reusedError: () =>
        refusal(
          'conflict',
          'This idempotency key was used with other parameters.',
        ),
      forget: (error) => !isFinal(error),
    });
  const updates = keyed<ConfigDocumentUpdateResult>();
  const ownerUpdates = keyed<ConfigDocumentGetResult>();

  const documentOf = (
    stored: DaemonStoredPreferences,
  ): ConfigDocumentGetResult => {
    const value: unknown = JSON.parse(JSON.stringify(codec.project(stored)));
    const record: unknown = JSON.parse(JSON.stringify(stored));
    return ConfigDocumentGetResultSchema.parse({
      revision: configDocumentRevision(stored),
      value,
      stored: record,
      enforcedPaths: [...enforcedPaths()],
      loadError: projectLoadError(repository.peekLoadError()),
    });
  };

  const commit = async (
    patch: Record<string, unknown>,
    expected: {
      readonly revision: ConfigDocumentRevision | undefined;
      readonly enablement: ConfigDocumentExpectedEnablement | undefined;
    },
    context: Context,
  ): Promise<ConfigDocumentGetResult> => {
    assertUsageDataPatch(patch);
    let previous: DaemonStoredPreferences | undefined;
    try {
      const change = await repository.update(
        (latest, stored) => {
          if (
            expected.revision !== undefined &&
            configDocumentRevision(latest) !== expected.revision
          )
            throw refusal(
              'conflict',
              'Preferences changed since they were read.',
              { code: 'core.config.revisionConflict', retry: 'after_refresh' },
            );
          if (
            expected.enablement !== undefined &&
            (stored === undefined ||
              !isPreferencesEnablementChainUnbroken(
                expected.enablement,
                enablementSnapshotOfCommit(stored, []),
              ))
          )
            throw refusal(
              'conflict',
              'Workflow enablement changed since it was read.',
              { code: 'core.config.enablementChainBroken' },
            );
          const owned = changedDaemonOwnedPreferenceKey(patch, latest);
          if (owned !== undefined)
            throw refusal(
              'invalid_argument',
              `${owned} has its own owner and can't be saved here.`,
              { code: 'core.config.protectedKey' },
            );
          const usageData = patch.usageData;
          const merged =
            isRecord(usageData) && isRecord(latest.usageData)
              ? {
                  ...patch,
                  usageData: mergeUsageDataPatch(latest.usageData, usageData),
                }
              : patch;
          let next: DaemonStoredPreferences;
          try {
            next = codec.merge(latest, merged, {
              loadError: repository.peekLoadError(),
              migrationTimestamp: () => repository.migrationTimestamp(),
            });
          } catch (refused) {
            throw refusal(
              'invalid_argument',
              (refused instanceof Error ? refused.message : '').slice(
                0,
                1024,
              ) || 'These preferences could not be saved.',
            );
          }
          if (configDocumentRevision(next) === configDocumentRevision(latest))
            return null;
          previous = latest;
          return merged;
        },
        (committed) => {
          if (previous !== undefined)
            events.committed(
              { previous, next: committed },
              context.caller.clientInstanceId,
            );
        },
      );
      return documentOf(change.next);
    } catch (error) {
      throw operationError(error);
    }
  };

  const buildDocumentResult = async (
    served: Awaited<ReturnType<typeof repository.readServed>>,
  ): Promise<ConfigDocumentGetResult> => {
    const document = {
      ...documentOf(served.preferences),
      ...(served.provisional && { restoreHeld: true as const }),
      legacyClientLocal: legacyClientLocalOf(served),
    };
    const storedUsageData = await options.preferences
      .readStoredUsageData()
      .catch(() => undefined);
    return storedUsageData === undefined
      ? document
      : { ...document, storedUsageData };
  };

  const needsNotificationOfferMigration = (
    record: DaemonStoredPreferences,
  ): boolean => {
    const osNotifications = record.osNotifications;
    return (
      isRecord(osNotifications) &&
      osNotifications.enabled === true &&
      typeof record.osNotificationOfferAnsweredAt !== 'string'
    );
  };

  return {
    queries: {
      'core.config.document.get': async () =>
        buildDocumentResult(await repository.readServed('persisted')),
      'core.config.legacyClientLocal.get': () =>
        readLegacyClientLocal(repository),
    },
    instructions: {
      'core.config.document.update': (params, context) => {
        const { patch, expectedRevision, expectedEnablement } = params;
        const keyedParams = {
          patch,
          expectedRevision,
          ...(expectedEnablement !== undefined && { expectedEnablement }),
        };
        return updates.run(context, keyedParams, async () => {
          const rules = applyPreferenceSaveRules(patch);
          if ('refused' in rules)
            throw refusal(
              'invalid_argument',
              `${rules.refused} has its own owner and can't be saved here.`,
              { code: 'core.config.protectedKey' },
            );
          const document = await commit(
            rules.patch,
            { revision: expectedRevision, enablement: expectedEnablement },
            context,
          );
          return { ...document, dropped: [...rules.dropped] };
        });
      },
      'core.config.document.ownerUpdate': (params, context) => {
        const { patch, expectedRevision, expectedEnablement } = params;
        const keyedParams = {
          patch,
          expectedRevision,
          ...(expectedEnablement !== undefined && { expectedEnablement }),
        };
        return ownerUpdates.run(context, keyedParams, () =>
          commit(
            patch,
            { revision: expectedRevision, enablement: expectedEnablement },
            context,
          ),
        );
      },
      'core.config.loadError.acknowledge': async ({ timestamp }) => {
        await repository.idle();
        const pending = repository.peekLoadError();
        const acknowledged =
          pending !== null &&
          Date.parse(pending.timestamp) === Date.parse(timestamp);
        if (acknowledged) repository.acknowledgeLoadError();
        return {
          acknowledged,
          loadError: projectLoadError(repository.peekLoadError()),
        };
      },
      'core.config.document.migrateNotificationOffer': async (
        _params,
        context,
      ) => {
        const initial = await repository.readServed('persisted');
        if (
          repository.peekLoadError() !== null ||
          initial.provisional ||
          repository.isRecoveryLatched() ||
          !needsNotificationOfferMigration(initial.preferences)
        ) {
          return {
            migrated: false,
            document: await buildDocumentResult(initial),
          };
        }
        options.admitWrite?.();
        let previous: DaemonStoredPreferences | undefined;
        try {
          await repository.update(
            (latest) => {
              previous = undefined;
              if (repository.peekLoadError() !== null) {
                throw new Error(
                  'Preferences could not be read for notification offer migration.',
                );
              }
              if (!needsNotificationOfferMigration(latest)) {
                return null;
              }
              const patch: Record<string, unknown> = {
                osNotificationOfferAnsweredAt: repository.migrationTimestamp(),
              };
              const next = codec.merge(latest, patch, {
                loadError: repository.peekLoadError(),
                migrationTimestamp: () => repository.migrationTimestamp(),
              });
              if (
                configDocumentRevision(next) === configDocumentRevision(latest)
              ) {
                return null;
              }
              previous = latest;
              return patch;
            },
            (committed) => {
              if (previous !== undefined) {
                events.committed(
                  { previous, next: committed },
                  context.caller.clientInstanceId,
                );
              }
            },
          );
        } catch (error) {
          throw operationError(error, 'same_request');
        }
        return {
          migrated: previous !== undefined,
          document: await buildDocumentResult(
            await repository.readServed('persisted'),
          ),
        };
      },
    },
  };
}
