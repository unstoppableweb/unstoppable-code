import { createHash } from 'node:crypto';
import {
  ConfigAccountProxyValueSchema,
  ConfigAgentValueSchema,
  ConfigLedgerValueSchema,
  ConfigMemoryValueSchema,
  ConfigNavigationValueSchema,
  ConfigProfileValueSchema,
  type ConfigGetResult,
  type ConfigUpdateParams,
  type ConfigWritableNamespace,
} from '@canopy/protocol/canopy-core';
import {
  MAX_MANAGED_DELEGATION_DEPTH,
  normalizeManagedDelegationMaxDepth,
} from '@canopy/protocol/delegation/discovery';
import { stableStringify } from '@canopy/protocol/plans';
import { CLAUDE_MAX_TURNS_MAX } from '@canopy/protocol/preferences';
import {
  clampModelThinkingLevel,
  type ThinkingLevel,
} from '@canopy/protocol/thinking';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  StorageWriteRefusedError,
  isStorageOutcomeUnknownError,
} from '../../storage';
import { StorageRowOwnerError } from '../../storage/owner-records';
import { KeyedOutcomes } from '../operations/keyed-outcomes';
import {
  configDocumentRevision,
  type ConfigCommitEvents,
} from './commit-events';
import type {
  DaemonPreferences,
  DaemonStoredPreferences,
} from './daemon-document';
import {
  DEFAULT_PREFERENCES,
  DESKTOP_PREFERENCES_CODEC,
  preferencesNormalizationEnvironment,
} from './domain';
import type { DomainPreferencesData } from './domain-preferences';
import { PreferencesRecoveryRequiredError } from './errors';

type ConfigPreferenceNamespace = Exclude<ConfigWritableNamespace, 'appAdvisor'>;
type ConfigPreferenceUpdateParams = Exclude<
  ConfigUpdateParams,
  { namespace: 'appAdvisor' }
>;
type ConfigValue = ConfigGetResult['value'];

export interface CoreConfigUpdateHandlers {
  readonly instructions: {
    'core.config.update': (
      params: ConfigUpdateParams,
      context: CanopyHandlerContext,
    ) => Promise<ConfigGetResult>;
  };
}

export interface CoreConfigUpdateHandlersOptions {
  readonly preferences: DaemonPreferences;
  readonly events: ConfigCommitEvents;
  /** The thinking levels offered for a model id (resolved alias). */
  readonly thinkingLevelsForModel: (model: string) => readonly ThinkingLevel[];
  /** Keys an organization enforces; none by default. */
  readonly enforcedPaths?: () => readonly string[];
  /** Write latch admission check run before committing a preference patch. */
  readonly admitWrite?: () => void;
}

const invalid = (message: string): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });

const revisionConflict = (namespace: string): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'conflict',
    message: `The ${namespace} settings changed since they were read. Read them again first.`,
    code: 'core.config.revisionConflict',
    retry: { kind: 'after_refresh', resource: 'core.config.get' },
  });

const reusedKey = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });

const notKeptHere = (message: string, cause?: Error): CanopyOperationError =>
  new CanopyOperationError(
    { kind: 'capability_unavailable', message, retry: { kind: 'never' } },
    cause,
  );

function operationError(error: unknown): unknown {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof PreferencesRecoveryRequiredError)
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.config.invalidState',
      message: 'Preferences could not be read, so nothing was saved.',
      retry: { kind: 'after_refresh', resource: 'core.config.get' },
    });
  if (error instanceof StorageRowOwnerError)
    return notKeptHere(error.message, error);
  if (error instanceof StorageWriteRefusedError)
    return notKeptHere('This core does not keep preferences.', error);
  if (isStorageOutcomeUnknownError(error))
    return new CanopyOperationError({
      kind: 'unavailable',
      message: 'The preferences save may not have completed.',
      retry: { kind: 'same_idempotency_key' },
    });
  return error;
}

/** A settled error a keyed retry replays; transient errors may run again. */
function isFinal(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'conflict' ||
      error.payload.kind === 'invalid_argument')
  );
}

function runtimeView(record: DaemonStoredPreferences): DomainPreferencesData {
  return {
    ...DEFAULT_PREFERENCES,
    ...DESKTOP_PREFERENCES_CODEC.normalize(record, 'runtime'),
  };
}

const recordOf = (value: object): Record<string, unknown> => ({ ...value });

/**
 * Matches `catalogContentRevision` (52 safe bits of SHA-256 over
 * `stableStringify`), which main's in-process path uses; kept local so the
 * daemon's preferences closure doesn't pull in the catalog host. The daemon
 * golden builds every expected revision with `catalogContentRevision`.
 */
function configNamespaceRevision(value: unknown): number {
  return Number.parseInt(
    createHash('sha256')
      .update(stableStringify(value), 'utf8')
      .digest('hex')
      .slice(0, 13),
    16,
  );
}

/** Projects one writable preference namespace as `core.config.get` returns it. */
function projectPreferenceNamespace(
  namespace: ConfigPreferenceNamespace,
  preferences: DomainPreferencesData,
): ConfigValue {
  switch (namespace) {
    case 'agent':
      return ConfigAgentValueSchema.parse({
        claudeMaxTurns: preferences.claudeMaxTurns,
        handoffSummaryModel: preferences.handoffSummaryModel,
        handoffSummaryThinkingLevel: preferences.handoffSummaryThinkingLevel,
        managedDelegationMode: preferences.managedDelegationMode ?? 'off',
        managedDelegationMaxDepth: normalizeManagedDelegationMaxDepth(
          preferences.managedDelegationMaxDepth,
        ),
      });
    case 'memory':
      return ConfigMemoryValueSchema.parse({
        enabled: preferences.localMemoryEnabled,
        model: preferences.localMemoryModel,
        thinkingLevel: preferences.localMemoryThinkingLevel,
        modelSetByUser: preferences.localMemoryModelSetByUser === true,
      });
    case 'ledger':
      return ConfigLedgerValueSchema.parse({
        agentRecordingEnabled:
          preferences.ledgerAgentRecordingEnabled !== false,
      });
    case 'profile':
      return ConfigProfileValueSchema.parse({
        role: preferences.profileRole ?? null,
        roleDetail: preferences.profileRoleDetail || null,
        skillSuggestionsEnabled: preferences.skillSuggestionsEnabled !== false,
      });
    case 'navigation':
      return ConfigNavigationValueSchema.parse({
        mode: preferences.navigationMode,
      });
    case 'accountProxy':
      return ConfigAccountProxyValueSchema.parse({
        routeClaude: preferences.accountProxyRouteClaude !== false,
        routeCodex: preferences.accountProxyRouteCodex !== false,
        keepChatOnOneAccount:
          preferences.accountProxyKeepChatOnOneAccount !== false,
      });
  }
}

/** A model the Settings row offers, by id or alias; refused otherwise. */
function offeredModel(model: string, setting: string): string {
  const facts = preferencesNormalizationEnvironment();
  const resolved = facts.resolveModelAlias(model);
  if (!facts.isNativePreferenceOption(resolved, true))
    throw invalid(
      `${model} isn't an available Claude, Codex or Ollama model for the ${setting}.`,
    );
  return resolved;
}

/** The domain preferences patch a `core.config.update` writes, checked as Settings checks it. */
function buildPreferencePatch(
  params: ConfigPreferenceUpdateParams,
  current: DomainPreferencesData,
  thinkingLevelsForModel: (model: string) => readonly ThinkingLevel[],
): Partial<DomainPreferencesData> {
  switch (params.namespace) {
    case 'agent': {
      const { patch } = params;
      if (
        patch.claudeMaxTurns !== undefined &&
        patch.claudeMaxTurns !== null &&
        patch.claudeMaxTurns > CLAUDE_MAX_TURNS_MAX
      )
        throw invalid(`claudeMaxTurns is at most ${CLAUDE_MAX_TURNS_MAX}.`);
      if (
        patch.managedDelegationMaxDepth !== undefined &&
        patch.managedDelegationMaxDepth > MAX_MANAGED_DELEGATION_DEPTH
      )
        throw invalid(
          `managedDelegationMaxDepth is at most ${MAX_MANAGED_DELEGATION_DEPTH}.`,
        );
      const handoffModel =
        patch.handoffSummaryModel === undefined
          ? undefined
          : offeredModel(patch.handoffSummaryModel, 'conversation handoff');
      return {
        ...(patch.claudeMaxTurns !== undefined
          ? { claudeMaxTurns: patch.claudeMaxTurns }
          : {}),
        ...(handoffModel !== undefined
          ? { handoffSummaryModel: handoffModel }
          : {}),
        ...(patch.handoffSummaryThinkingLevel !== undefined
          ? { handoffSummaryThinkingLevel: patch.handoffSummaryThinkingLevel }
          : {}),
        ...(patch.managedDelegationMode !== undefined
          ? { managedDelegationMode: patch.managedDelegationMode }
          : {}),
        ...(patch.managedDelegationMaxDepth !== undefined
          ? { managedDelegationMaxDepth: patch.managedDelegationMaxDepth }
          : {}),
      };
    }
    case 'memory': {
      const { patch } = params;
      const model =
        patch.model === undefined
          ? undefined
          : offeredModel(patch.model, 'memory model');
      const modelForLevel = model ?? current.localMemoryModel;
      let thinkingLevel = patch.thinkingLevel;
      if (thinkingLevel !== undefined) {
        const supported = thinkingLevelsForModel(modelForLevel);
        if (!supported.includes(thinkingLevel))
          throw invalid(
            supported.length === 0
              ? `${modelForLevel} has no thinking levels, so leave thinkingLevel out.`
              : `${modelForLevel} supports these thinking levels: ${supported.join(', ')}.`,
          );
      } else if (model !== undefined) {
        const supported = thinkingLevelsForModel(model);
        thinkingLevel =
          supported.length === 0
            ? current.localMemoryThinkingLevel
            : clampModelThinkingLevel(
                current.localMemoryThinkingLevel,
                supported,
              );
      }
      return {
        ...(patch.enabled !== undefined
          ? {
              localMemoryEnabled: patch.enabled,
              localMemoryEnabledSetByUser: true,
            }
          : {}),
        ...(model !== undefined
          ? { localMemoryModel: model, localMemoryModelSetByUser: true }
          : {}),
        ...(thinkingLevel !== undefined
          ? { localMemoryThinkingLevel: thinkingLevel }
          : {}),
      };
    }
    case 'ledger':
      return params.patch.agentRecordingEnabled === undefined
        ? {}
        : { ledgerAgentRecordingEnabled: params.patch.agentRecordingEnabled };
    case 'profile': {
      const { patch } = params;
      if (patch.roleDetail !== undefined && patch.role === undefined)
        throw invalid('Set roleDetail together with the role it describes.');
      // The detail belongs to `other` only, as in Settings and onboarding:
      // another role clears it; an omitted detail keeps the stored text.
      const detail: Partial<DomainPreferencesData> =
        patch.role === undefined
          ? {}
          : patch.role !== 'other'
            ? { profileRoleDetail: '' }
            : patch.roleDetail === undefined
              ? {}
              : { profileRoleDetail: patch.roleDetail };
      return {
        ...(patch.role !== undefined
          ? { profileRole: patch.role, profileRoles: [patch.role] }
          : {}),
        ...detail,
        ...(patch.skillSuggestionsEnabled !== undefined
          ? { skillSuggestionsEnabled: patch.skillSuggestionsEnabled }
          : {}),
      };
    }
    case 'navigation':
      return params.patch.mode === undefined
        ? {}
        : { navigationMode: params.patch.mode };
    case 'accountProxy': {
      const { patch } = params;
      return {
        ...(patch.routeClaude !== undefined
          ? { accountProxyRouteClaude: patch.routeClaude }
          : {}),
        ...(patch.routeCodex !== undefined
          ? { accountProxyRouteCodex: patch.routeCodex }
          : {}),
        ...(patch.keepChatOnOneAccount !== undefined
          ? { accountProxyKeepChatOnOneAccount: patch.keepChatOnOneAccount }
          : {}),
      };
    }
  }
}

/**
 * `core.config.update` over the daemon's preferences repository (CAN-9905).
 * Writes the 6 preference-backed namespaces (`agent`, `memory`, `ledger`,
 * `profile`, `navigation`, `accountProxy`) atomically with revision checking,
 * keyed idempotency, write-latch admission, and `core.config.committed` events.
 * `appAdvisor` stays on Electron main until its workspace settings file moves
 * to single-writer daemon ownership.
 */
export function createCoreConfigUpdateHandlers(
  options: CoreConfigUpdateHandlersOptions,
): CoreConfigUpdateHandlers {
  const { repository, codec } = options.preferences;
  const { events, thinkingLevelsForModel } = options;
  const enforcedPaths = options.enforcedPaths ?? ((): string[] => []);
  const updates = new KeyedOutcomes<ConfigGetResult>({
    reusedError: reusedKey,
    forget: (error: unknown): boolean => !isFinal(error),
  });

  const documentOf = (
    namespace: ConfigPreferenceNamespace,
    value: ConfigValue,
  ): ConfigGetResult => ({
    namespace,
    scope: {},
    revision: configNamespaceRevision(value),
    value,
    enforcedPaths: [...enforcedPaths()],
  });

  return {
    instructions: {
      'core.config.update': (params, context) => {
        if (params.namespace === 'appAdvisor') {
          return Promise.reject(
            notKeptHere(
              'The appAdvisor settings are owned by the desktop host and cannot be updated here.',
            ),
          );
        }
        const preferenceParams = params;
        const { namespace, expectedRevision, patch } = preferenceParams;
        return updates.run(
          context,
          { namespace, expectedRevision, patch },
          async () => {
            options.admitWrite?.();
            let previous: DaemonStoredPreferences | undefined;
            try {
              const change = await repository.update(
                (latest) => {
                  const current = runtimeView(latest);
                  const currentValue = projectPreferenceNamespace(
                    namespace,
                    current,
                  );
                  if (
                    configNamespaceRevision(currentValue) !== expectedRevision
                  )
                    throw revisionConflict(namespace);
                  const domainPatch = buildPreferencePatch(
                    preferenceParams,
                    current,
                    thinkingLevelsForModel,
                  );
                  const recordPatch = recordOf(domainPatch);
                  let next: DaemonStoredPreferences;
                  try {
                    next = codec.merge(latest, recordPatch, {
                      loadError: repository.peekLoadError(),
                      migrationTimestamp: () => repository.migrationTimestamp(),
                    });
                  } catch (refused) {
                    throw invalid(
                      (refused instanceof Error ? refused.message : '').slice(
                        0,
                        1024,
                      ) || 'These settings could not be saved.',
                    );
                  }
                  if (
                    configDocumentRevision(next) ===
                    configDocumentRevision(latest)
                  )
                    return null;
                  previous = latest;
                  return recordPatch;
                },
                (committed) => {
                  if (previous !== undefined)
                    events.committed(
                      { previous, next: committed },
                      context.caller.clientInstanceId,
                    );
                },
              );
              return documentOf(
                namespace,
                projectPreferenceNamespace(namespace, runtimeView(change.next)),
              );
            } catch (error) {
              throw operationError(error);
            }
          },
        );
      },
    },
  };
}
