import { createHash } from 'node:crypto';
import {
  CONFIG_GIT_NAMESPACE,
  CONFIG_ONBOARDING_TIPS_NAMESPACE,
  CONFIG_SUGGESTIONS_NAMESPACE,
  CONFIG_WRITABLE_NAMESPACES,
  ConfigAccountProxyValueSchema,
  ConfigAgentValueSchema,
  ConfigAppAdvisorValueSchema,
  ConfigGitValueSchema,
  ConfigLedgerValueSchema,
  ConfigMemoryValueSchema,
  ConfigNavigationValueSchema,
  ConfigOnboardingTipsValueSchema,
  ConfigProfileValueSchema,
  ConfigSuggestionsValueSchema,
  type ConfigAppAdvisorValue,
  type ConfigGetResult,
  type ConfigGitValue,
  type ConfigWritableNamespace,
} from '@canopy/protocol/canopy-core';
import { normalizeManagedDelegationMaxDepth } from '@canopy/protocol/delegation/discovery';
import { normalizeOnboardingTipDismissals } from '@canopy/protocol/onboarding-tips';
import { stableStringify } from '@canopy/protocol/plans';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { resolvePrContentInstructions } from '@canopy/protocol/pull-requests';
import { normalizeSuggestionsState } from '@canopy/protocol/suggestions';
import { CanopyOperationError } from '../../runtime/errors';
import {
  CLIENT_LOCAL_PREFERENCE_KEYS,
  type ClientLocalPreferenceKey,
} from './client-local-keys';
import { pickStoredKeys, type WithStoredKeys } from './preserve-stored-keys';

const CHECKED_CLIENT_LOCAL_KEYS =
  CLIENT_LOCAL_PREFERENCE_KEYS satisfies readonly (keyof PreferencesData)[];

/** Window geometry, appearance and pure view state: this client's own document (CAN-4472). */
export type ClientLocalPreferences = Pick<
  PreferencesData,
  ClientLocalPreferenceKey
>;

/** Everything but the client-local keys: the domain preferences document. */
export type DomainPreferencesData = Omit<
  PreferencesData,
  ClientLocalPreferenceKey
>;
/** The domain document as stored, with its frozen copy of client-local keys. */
export type StoredDomainPreferences = WithStoredKeys<
  DomainPreferencesData,
  ClientLocalPreferenceKey
>;

/** The client-local values a stored domain document still holds, as stored. */
export function storedClientLocalValues(
  domain: StoredDomainPreferences,
): Record<string, unknown> {
  return pickStoredKeys(domain, CHECKED_CLIENT_LOCAL_KEYS);
}

const DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS =
  'Write a concise conventional-commit style commit message. ' +
  'Subject line under 72 characters. ' +
  'Include a body only when the changes are complex enough to warrant explanation.';

function resolveCommitMessageInstructions(options: {
  readonly instructions: string;
  readonly instructionMode: 'default' | 'append' | 'replace';
}): string {
  if (options.instructionMode === 'replace') {
    return options.instructions;
  }
  if (options.instructionMode === 'append' && options.instructions) {
    return `${DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS}\n\nAdditional instructions:\n${options.instructions}`;
  }
  return DEFAULT_COMMIT_MESSAGE_INSTRUCTIONS;
}

function sanitizeBranchPrefix(raw: string): string {
  return raw
    .trim()
    .replace(/\/+$/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '');
}

export type ConfigPreferenceNamespace = Exclude<
  ConfigWritableNamespace,
  'appAdvisor'
>;

export type ConfigReadOnlyPreferenceNamespace =
  | typeof CONFIG_ONBOARDING_TIPS_NAMESPACE
  | typeof CONFIG_SUGGESTIONS_NAMESPACE;

export function isConfigWritableNamespace(
  namespace: string,
): namespace is ConfigWritableNamespace {
  return CONFIG_WRITABLE_NAMESPACES.some((entry) => entry === namespace);
}

export function isConfigReadOnlyPreferenceNamespace(
  namespace: string,
): namespace is ConfigReadOnlyPreferenceNamespace {
  return (
    namespace === CONFIG_ONBOARDING_TIPS_NAMESPACE ||
    namespace === CONFIG_SUGGESTIONS_NAMESPACE
  );
}

/** Projects one writable preference namespace as `core.config.get` returns it. */
export function projectConfigPreferenceNamespace(
  namespace: ConfigPreferenceNamespace,
  preferences: DomainPreferencesData,
): ConfigGetResult['value'] {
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

/** Projects the read-only `onboardingTips` or `suggestions` namespace. */
export function projectReadOnlyPreferenceNamespace(
  namespace: ConfigReadOnlyPreferenceNamespace,
  preferences: DomainPreferencesData,
): ConfigGetResult['value'] {
  if (namespace === CONFIG_ONBOARDING_TIPS_NAMESPACE) {
    return ConfigOnboardingTipsValueSchema.parse({
      dismissed: normalizeOnboardingTipDismissals(
        preferences.onboardingTipsDismissed,
      ),
    });
  }
  return ConfigSuggestionsValueSchema.parse(
    normalizeSuggestionsState(
      preferences.suggestions,
      preferences.repeatTaskAutomationSuggestionsEnabled,
    ),
  );
}

/** Projects the `git` namespace; calls `githubUsername` only in `github` prefix mode. */
export async function projectConfigGitNamespace(
  preferences: DomainPreferencesData,
  githubUsername?: () => Promise<string | null>,
): Promise<ConfigGitValue> {
  const prefixMode = preferences.branchNamePrefixMode;
  let sanitized = '';
  if (prefixMode === 'github') {
    if (!githubUsername) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'GitHub username branch prefix resolution is not served on this host.',
        retry: { kind: 'never' },
      });
    }
    sanitized = sanitizeBranchPrefix((await githubUsername()) ?? '');
  } else if (prefixMode === 'custom') {
    sanitized = sanitizeBranchPrefix(preferences.branchNameCustomPrefix);
  }
  return ConfigGitValueSchema.parse({
    branchName: {
      instructions: preferences.branchNamingInstructions.trim(),
      prefixMode,
      prefix: sanitized.length > 0 ? `${sanitized}/` : null,
    },
    pullRequest: {
      instructions: resolvePrContentInstructions({
        instructions: preferences.prInstructions.trim(),
        instructionMode: preferences.prInstructionMode,
      }),
    },
    commitMessage: {
      instructions: resolveCommitMessageInstructions({
        instructions: preferences.commitInstructions.trim(),
        instructionMode: preferences.commitInstructionMode,
      }),
    },
  });
}

/** Matches `catalogContentRevision`: 52 safe bits of SHA-256 over `stableStringify(value)`. */
function configContentRevision(value: unknown): number {
  return Number.parseInt(
    createHash('sha256')
      .update(stableStringify(value), 'utf8')
      .digest('hex')
      .slice(0, 13),
    16,
  );
}

/** Formats one `core.config.get` response with its canonical content revision. */
export function configNamespaceDocument(
  namespace: string,
  value: ConfigGetResult['value'],
): ConfigGetResult {
  return {
    namespace,
    scope: {},
    revision: configContentRevision(value),
    value,
    enforcedPaths: [],
  };
}

export function configNotServedError(namespace: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: `The ${namespace} namespace is not served.`,
    code: 'core.config.notFound',
    retry: { kind: 'never' },
  });
}

export function configInvalidArgumentError(
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

export function configUnavailableStateError(
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    code: 'core.config.invalidState',
    retry: { kind: 'never' },
  });
}

export interface CoreConfigNamespaceReadHost {
  readPreferences(): Promise<DomainPreferencesData>;
  preferencesLoadFailed(): Promise<boolean>;
  readAppAdvisorSettings(): Promise<ConfigAppAdvisorValue>;
  githubUsername?: () => Promise<string | null>;
}

/** Evaluates `core.config.get` for global desktop config namespaces. */
export async function readConfigNamespaceDocument(
  host: CoreConfigNamespaceReadHost,
  params: {
    readonly namespace: string;
    readonly scope?: Record<string, unknown>;
  },
): Promise<ConfigGetResult> {
  if (
    params.scope &&
    Object.values(params.scope).some((value) => value !== undefined)
  ) {
    throw configInvalidArgumentError('Desktop settings have no scope here.');
  }
  const { namespace } = params;
  if (namespace === CONFIG_GIT_NAMESPACE) {
    return configNamespaceDocument(
      namespace,
      await projectConfigGitNamespace(
        await host.readPreferences(),
        host.githubUsername,
      ),
    );
  }
  if (isConfigReadOnlyPreferenceNamespace(namespace)) {
    // Read first: the daemon's read-only host populates `lastServed` during
    // `readPreferences()` so `preferencesLoadFailed()` judges this exact read.
    const preferences = await host.readPreferences();
    if (await host.preferencesLoadFailed()) {
      throw configUnavailableStateError(
        `The ${namespace} settings are unavailable because preferences could not be loaded.`,
      );
    }
    return configNamespaceDocument(
      namespace,
      projectReadOnlyPreferenceNamespace(namespace, preferences),
    );
  }
  if (!isConfigWritableNamespace(namespace)) {
    throw configNotServedError(namespace);
  }
  if (namespace === 'appAdvisor') {
    return configNamespaceDocument(
      namespace,
      ConfigAppAdvisorValueSchema.parse(await host.readAppAdvisorSettings()),
    );
  }
  return configNamespaceDocument(
    namespace,
    projectConfigPreferenceNamespace(namespace, await host.readPreferences()),
  );
}
