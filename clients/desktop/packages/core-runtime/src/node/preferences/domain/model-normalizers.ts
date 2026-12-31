import {
  isAntigravityModel,
  isSyntacticallyValidModelId,
} from '@canopy/protocol/models';
import {
  isBillingLane,
  normalizeStringArray,
  type BillingLane,
  type CodeGraphPreferences,
  type ModelDefaultsByProvider,
  type PreferencesData,
  type ProviderModelSelection,
} from '@canopy/protocol/preferences';
import {
  normalizeAgentModelConfig,
  type StandardAgentModelConfig,
} from '@canopy/protocol/agent-model-config';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import type { ChatModel } from '@canopy/protocol/chat-models';
import {
  normalizePersistedThinkingLevel,
  type StandardThinkingLevel,
} from '@canopy/protocol/thinking';
import {
  APPROVAL_DEFAULT_SURFACES,
  FAIL_CLOSED_APPROVAL_MODE,
  createFailClosedApprovalDefaults,
  isApprovalMode,
  type ApprovalDefaults,
  type ApprovalMode,
} from '@canopy/protocol/approval-policy';
import { DEFAULT_PREFERENCES } from './defaults';
import { isRecord, normalizeBoolean } from './field-normalizers';
import { preferencesNormalizationEnvironment } from './normalization-environment';

function resolveAvailableModel(model: unknown): ChatModel | null {
  if (typeof model !== 'string') return null;
  const facts = preferencesNormalizationEnvironment();
  return facts.status(model) === 'available'
    ? (facts.resolveKnownModel(model) ?? null)
    : null;
}

export function normalizeThinkingLevel(
  value: unknown,
  fallback: StandardThinkingLevel = 'high',
): StandardThinkingLevel {
  return normalizePersistedThinkingLevel(value, fallback);
}

export function normalizeOptionalThinkingLevel(
  value: unknown,
): StandardThinkingLevel | null {
  if (typeof value !== 'string') return null;
  const fallback: StandardThinkingLevel = 'off';
  const normalized = normalizeThinkingLevel(value, fallback);
  return normalized === fallback && value !== fallback ? null : normalized;
}

export type ModelSelectionValidation = 'runtime' | 'persisted';

function normalizeProviderModel(
  value: unknown,
  provider: AgentProviderType,
  validation: ModelSelectionValidation,
): ChatModel | null {
  if (validation === 'persisted') {
    return normalizePersistableModelSelection(value);
  }
  if (typeof value !== 'string') return null;
  const facts = preferencesNormalizationEnvironment();
  const model = facts.resolveKnownModel(value);
  if (!model) return null;
  if (provider === 'ollama') {
    return facts.modelSource(model) === 'ollama' && facts.ollamaEnabled()
      ? model
      : null;
  }
  if (facts.modelSource(model) === 'ai-gateway') return null;
  return facts.executionHarness(model) === provider ? model : null;
}

function normalizeAiCreditsModel(
  value: unknown,
  validation: ModelSelectionValidation,
): ChatModel | null {
  if (validation === 'persisted') {
    return normalizePersistableModelSelection(value);
  }
  if (typeof value !== 'string') return null;
  const facts = preferencesNormalizationEnvironment();
  const model = facts.resolveKnownModel(value);
  return model && facts.isGatewayRoutable(model) ? model : null;
}

function normalizeProviderSelection(
  value: unknown,
  provider: AgentProviderType,
  fallback: ProviderModelSelection,
  validation: ModelSelectionValidation,
): ProviderModelSelection {
  if (!isRecord(value)) return fallback;
  const model =
    normalizeProviderModel(value.model, provider, validation) ?? fallback.model;
  const thinkingLevel = normalizeThinkingLevel(
    value.thinkingLevel,
    fallback.thinkingLevel,
  );
  return { model, thinkingLevel };
}

function normalizeNullableProviderSelection(
  value: unknown,
  provider: 'ollama' | 'antigravity',
  validation: ModelSelectionValidation,
): ProviderModelSelection | null {
  if (!isRecord(value)) return null;
  const model =
    provider === 'antigravity' && !isAntigravityModel(value.model)
      ? null
      : normalizeProviderModel(value.model, provider, validation);
  if (!model) return null;
  const thinkingLevel = normalizeThinkingLevel(value.thinkingLevel, 'high');
  return { model, thinkingLevel };
}

function normalizeNullableAiCreditsSelection(
  value: unknown,
  validation: ModelSelectionValidation,
): ProviderModelSelection | null {
  if (!isRecord(value)) return null;
  const model = normalizeAiCreditsModel(value.model, validation);
  if (!model) return null;
  return {
    model,
    thinkingLevel: normalizeThinkingLevel(value.thinkingLevel, 'high'),
  };
}

function normalizeModelDefaultsByProvider(
  value: unknown,
  fallback: ModelDefaultsByProvider,
  validation: ModelSelectionValidation,
): ModelDefaultsByProvider {
  if (!isRecord(value)) {
    return {
      claude: { ...fallback.claude },
      codex: { ...fallback.codex },
      ollama: fallback.ollama ? { ...fallback.ollama } : null,
      aiCredits: fallback.aiCredits ? { ...fallback.aiCredits } : null,
    };
  }
  return {
    claude: normalizeProviderSelection(
      value.claude,
      'claude',
      fallback.claude,
      validation,
    ),
    codex: normalizeProviderSelection(
      value.codex,
      'codex',
      fallback.codex,
      validation,
    ),
    ollama: normalizeNullableProviderSelection(
      value.ollama,
      'ollama',
      validation,
    ),
    ...(value.antigravity !== undefined
      ? {
          antigravity: normalizeNullableProviderSelection(
            value.antigravity,
            'antigravity',
            validation,
          ),
        }
      : {}),
    aiCredits: normalizeNullableAiCreditsSelection(value.aiCredits, validation),
  };
}

const BOT_ONLY_PROVIDERS = ['cursor', 'copilot', 'opencode'] as const;
const BOT_PROVIDERS: readonly AgentProviderType[] = [
  'claude',
  'codex',
  'ollama',
  'antigravity',
  ...BOT_ONLY_PROVIDERS,
];

export function normalizeDefaultBotModel(
  data: PreferencesInput,
  chatDefaults: ModelDefaultsByProvider,
  validation: ModelSelectionValidation,
): Pick<PreferencesData, 'defaultBotProvider' | 'defaultBotModelByProvider'> {
  const value = data?.defaultBotModelByProvider;
  if (value === undefined) return {};
  const byProvider = normalizeModelDefaultsByProvider(
    value,
    chatDefaults,
    validation,
  );
  if (isRecord(value))
    for (const provider of BOT_ONLY_PROVIDERS) {
      const entry: unknown = value[provider];
      if (entry === undefined) continue;
      const model = isRecord(entry)
        ? normalizeProviderModel(entry.model, provider, validation)
        : null;
      byProvider[provider] =
        model && isRecord(entry)
          ? {
              model,
              thinkingLevel: normalizeThinkingLevel(entry.thinkingLevel),
            }
          : null;
    }
  const provider = BOT_PROVIDERS.find(
    (candidate) =>
      candidate === data?.defaultBotProvider && byProvider[candidate],
  );
  return {
    defaultBotProvider: provider ?? 'claude',
    defaultBotModelByProvider: byProvider,
  };
}

function normalizeApprovalDefaultKey(
  value: Record<string, unknown>,
  key: keyof ApprovalDefaults,
  fallback: ApprovalDefaults,
): ApprovalMode {
  const persisted = value[key];
  if (isApprovalMode(persisted)) {
    return persisted;
  }
  return persisted === undefined ? fallback[key] : FAIL_CLOSED_APPROVAL_MODE;
}

export function normalizeApprovalDefaults(
  value: unknown,
  fallback: ApprovalDefaults,
): ApprovalDefaults {
  if (value === undefined) {
    return { ...fallback };
  }
  if (!isRecord(value)) {
    return createFailClosedApprovalDefaults();
  }
  const normalized = { ...fallback };
  for (const surface of APPROVAL_DEFAULT_SURFACES) {
    normalized[surface] = normalizeApprovalDefaultKey(value, surface, fallback);
  }
  return normalized;
}

export function normalizeProviderModelConfigDefaults(
  value: unknown,
  legacyCodexFastModeDefaultEnabled: unknown,
): Partial<Record<AgentProviderType, StandardAgentModelConfig>> {
  const result: Partial<Record<AgentProviderType, StandardAgentModelConfig>> =
    {};
  const source = isRecord(value) ? value : {};
  const providers: AgentProviderType[] = ['claude', 'codex', 'ollama'];

  for (const provider of providers) {
    const normalized = normalizeAgentModelConfig(source[provider]);
    if (normalized) {
      result[provider] = normalized;
    }
  }

  const codexHasExplicitFastMode = typeof result.codex?.fastMode === 'boolean';
  if (
    !codexHasExplicitFastMode &&
    typeof legacyCodexFastModeDefaultEnabled === 'boolean'
  ) {
    result.codex = {
      ...(result.codex ?? {}),
      fastMode: legacyCodexFastModeDefaultEnabled,
    };
  } else if (!codexHasExplicitFastMode) {
    result.codex = {
      ...(result.codex ?? {}),
      fastMode:
        DEFAULT_PREFERENCES.providerModelConfigDefaults.codex?.fastMode ??
        false,
    };
  }

  return result;
}

export function normalizeDefaultProvider(
  value: unknown,
  byProvider: ModelDefaultsByProvider,
  fallback: AgentProviderType,
): AgentProviderType {
  const candidate =
    value === 'claude' ||
    value === 'codex' ||
    value === 'ollama' ||
    value === 'antigravity'
      ? value
      : fallback;
  if (
    (candidate === 'ollama' || candidate === 'antigravity') &&
    !byProvider[candidate]
  ) {
    return 'claude';
  }
  return candidate;
}

function isLaneScopeRecord(
  value: unknown,
): value is { chat?: unknown; worktree?: unknown } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeLastResolvedLaneByScope(
  raw: unknown,
  legacy: unknown,
): Pick<PreferencesData, 'lastResolvedDefaultLaneByScope'> {
  const hasScopeRecord = isLaneScopeRecord(raw);
  const scopes: { chat?: unknown; worktree?: unknown } = hasScopeRecord
    ? raw
    : {};
  const readScope = (key: 'chat' | 'worktree'): BillingLane | undefined => {
    const value = scopes[key];
    if (isBillingLane(value)) return value;
    if (hasScopeRecord && value === undefined) return undefined;
    return isBillingLane(legacy) ? legacy : undefined;
  };
  const chat = readScope('chat');
  const worktree = readScope('worktree');
  if (!chat && !worktree) {
    return hasScopeRecord ? { lastResolvedDefaultLaneByScope: {} } : {};
  }
  return {
    lastResolvedDefaultLaneByScope: {
      ...(chat ? { chat } : {}),
      ...(worktree ? { worktree } : {}),
    },
  };
}

type PreferencesInput =
  | Partial<PreferencesData>
  | Record<string, unknown>
  | undefined;

interface NormalizedLayoutPreferences {
  worktreePanelPercent: number;
  activityPanelWidthPercent: number;
  kanbanWorktreePanelPercent: number;
  kanbanActivityPanelWidthPercent: number;
}

interface NormalizedProviderDefaults {
  defaultChatProvider: AgentProviderType;
  defaultChatModelByProvider: ModelDefaultsByProvider;
  defaultWorktreeProvider: AgentProviderType;
  defaultWorktreeModelByProvider: ModelDefaultsByProvider;
}

interface NormalizedRuntimeLimits {
  scriptTimeoutMinutes: number;
  auditRetentionDays: number;
  automationRunRetentionDays: number;
  codexAppServerIdleTimeoutMinutes: number;
  claudeSessionIdleTimeoutMinutes: number;
  maxActiveChatTurns: number | null;
  maxActivePipelineExecutions: number | null;
  memoryHoldEnabled: boolean;
  bypassCodexAppServerIdleTimeoutUnderCriticalPressure: boolean;
  memoryPressureWarningThresholdBytes: number;
  memoryPressureCriticalThresholdBytes: number;
}

export function normalizePersistableModelSelection(
  model: unknown,
): string | null {
  return isSyntacticallyValidModelId(model)
    ? preferencesNormalizationEnvironment().resolveModelAlias(model)
    : null;
}

export function normalizePersistableModelSelectionOrDefault(
  model: unknown,
  fallback: string,
  validation: ModelSelectionValidation,
): string;
export function normalizePersistableModelSelectionOrDefault(
  model: unknown,
  fallback: null,
  validation: ModelSelectionValidation,
): string | null;
export function normalizePersistableModelSelectionOrDefault(
  model: unknown,
  fallback: string | null,
  validation: ModelSelectionValidation,
): string | null;
export function normalizePersistableModelSelectionOrDefault(
  model: unknown,
  fallback: string | null,
  validation: ModelSelectionValidation,
): string | null {
  return (
    (validation === 'persisted'
      ? normalizePersistableModelSelection(model)
      : resolveAvailableModel(model)) ?? fallback
  );
}

export function isLocalModelChoice(model: unknown): boolean {
  const stored = normalizePersistableModelSelection(model);
  return (
    stored !== null &&
    preferencesNormalizationEnvironment().isOllamaModel(stored)
  );
}

export function normalizeTaskModelSelectionOrDefault(
  model: unknown,
  fallback: string,
  validation: ModelSelectionValidation,
): string {
  return normalizePersistableModelSelectionOrDefault(
    model,
    fallback,
    isLocalModelChoice(model) ? 'persisted' : validation,
  );
}

interface UserSelectedModelOptions {
  keepUnavailableChoice?: boolean;
}

export function normalizeUserSelectedModel(
  model: unknown,
  setByUser: unknown,
  defaults: { stored: string; providerAware: () => string },
  validation: ModelSelectionValidation,
  options: UserSelectedModelOptions = {},
): { model: string; setByUser: boolean } {
  if (validation === 'persisted') {
    const stored = normalizePersistableModelSelection(model);
    return stored === null
      ? { model: defaults.stored, setByUser: false }
      : { model: stored, setByUser: setByUser === true };
  }
  const selected =
    setByUser === true
      ? (resolveAvailableModel(model) ??
        (options.keepUnavailableChoice
          ? normalizePersistableModelSelection(model)
          : null))
      : null;
  return selected === null
    ? { model: defaults.providerAware(), setByUser: false }
    : { model: selected, setByUser: true };
}

function normalizePersistablePipelineAdvisorModel(
  model: unknown,
  validation: ModelSelectionValidation,
): string | null {
  if (validation === 'persisted') {
    return normalizePersistableModelSelection(model);
  }
  if (typeof model !== 'string') return null;
  const facts = preferencesNormalizationEnvironment();
  const resolved = facts.resolveKnownModel(model);
  if (!resolved) return null;
  const harness = facts.executionHarness(resolved);
  return harness && harness !== 'cursor' ? resolved : null;
}

export function normalizePersistablePipelineAdvisorModelOrDefault(
  model: unknown,
  fallback: string,
  validation: ModelSelectionValidation,
): string {
  return (
    normalizePersistablePipelineAdvisorModel(model, validation) ?? fallback
  );
}

export function normalizeFiniteNumber(
  value: unknown,
  fallback: number,
): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeNullablePositiveInteger(
  value: unknown,
  fallback: number | null,
  max: number,
): number | null {
  if (value === null) {
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return clampNumber(Math.round(value), 1, max);
  }
  return fallback;
}

function normalizePositiveInteger(
  value: unknown,
  fallback: number,
  max: number,
): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return clampNumber(Math.round(value), 1, max);
  }
  return fallback;
}

export function normalizeCodeGraphPreferences(
  value: unknown,
): CodeGraphPreferences {
  const record = isRecord(value) ? value : undefined;
  const mode =
    record?.mode === 'disabled' || record?.mode === 'selected-workspaces'
      ? record.mode
      : 'enabled';
  const timeout = record?.generationTimeoutMinutes;
  return {
    mode,
    selectedWorkspaceIds: normalizeStringArray(record?.selectedWorkspaceIds),
    generationTimeoutMinutes:
      typeof timeout === 'number' &&
      Number.isFinite(timeout) &&
      Number.isInteger(timeout) &&
      timeout >= 1 &&
      timeout <= 1_440
        ? timeout
        : 30,
  };
}

export function normalizeLayoutPreferences(
  data: PreferencesInput,
): NormalizedLayoutPreferences {
  return {
    worktreePanelPercent: clampNumber(
      normalizeFiniteNumber(
        data?.worktreePanelPercent,
        DEFAULT_PREFERENCES.worktreePanelPercent,
      ),
      20,
      65,
    ),
    activityPanelWidthPercent: clampNumber(
      normalizeFiniteNumber(
        data?.activityPanelWidthPercent,
        DEFAULT_PREFERENCES.activityPanelWidthPercent,
      ),
      15,
      40,
    ),
    kanbanWorktreePanelPercent: clampNumber(
      normalizeFiniteNumber(
        data?.kanbanWorktreePanelPercent,
        DEFAULT_PREFERENCES.kanbanWorktreePanelPercent,
      ),
      20,
      65,
    ),
    kanbanActivityPanelWidthPercent: clampNumber(
      normalizeFiniteNumber(
        data?.kanbanActivityPanelWidthPercent,
        DEFAULT_PREFERENCES.kanbanActivityPanelWidthPercent,
      ),
      15,
      40,
    ),
  };
}

export function normalizeProviderDefaults(
  data: PreferencesInput,
  validation: ModelSelectionValidation,
): NormalizedProviderDefaults {
  const defaultChatModelByProvider = normalizeModelDefaultsByProvider(
    data?.defaultChatModelByProvider,
    DEFAULT_PREFERENCES.defaultChatModelByProvider,
    validation,
  );
  const defaultWorktreeModelByProvider = normalizeModelDefaultsByProvider(
    data?.defaultWorktreeModelByProvider,
    DEFAULT_PREFERENCES.defaultWorktreeModelByProvider,
    validation,
  );

  return {
    defaultChatProvider: normalizeDefaultProvider(
      data?.defaultChatProvider,
      defaultChatModelByProvider,
      DEFAULT_PREFERENCES.defaultChatProvider,
    ),
    defaultChatModelByProvider,
    defaultWorktreeProvider: normalizeDefaultProvider(
      data?.defaultWorktreeProvider,
      defaultWorktreeModelByProvider,
      DEFAULT_PREFERENCES.defaultWorktreeProvider,
    ),
    defaultWorktreeModelByProvider,
  };
}

export function normalizeRuntimeLimits(
  data: PreferencesInput,
): NormalizedRuntimeLimits {
  const scriptTimeoutRaw = data?.scriptTimeoutMinutes;
  const auditRetentionRaw = data?.auditRetentionDays;
  const automationRunRetentionRaw = data?.automationRunRetentionDays;
  const codexIdleTimeoutRaw = data?.codexAppServerIdleTimeoutMinutes;
  const claudeIdleTimeoutRaw = data?.claudeSessionIdleTimeoutMinutes;
  const maxMemoryThresholdBytes = 1024 * 1024 * 1024 * 1024;
  let memoryPressureWarningThresholdBytes = normalizePositiveInteger(
    data?.memoryPressureWarningThresholdBytes,
    DEFAULT_PREFERENCES.memoryPressureWarningThresholdBytes,
    maxMemoryThresholdBytes,
  );
  let memoryPressureCriticalThresholdBytes = normalizePositiveInteger(
    data?.memoryPressureCriticalThresholdBytes,
    DEFAULT_PREFERENCES.memoryPressureCriticalThresholdBytes,
    maxMemoryThresholdBytes,
  );
  if (
    memoryPressureCriticalThresholdBytes <= memoryPressureWarningThresholdBytes
  ) {
    memoryPressureWarningThresholdBytes =
      DEFAULT_PREFERENCES.memoryPressureWarningThresholdBytes;
    memoryPressureCriticalThresholdBytes =
      DEFAULT_PREFERENCES.memoryPressureCriticalThresholdBytes;
  }

  return {
    scriptTimeoutMinutes:
      typeof scriptTimeoutRaw === 'number' && Number.isFinite(scriptTimeoutRaw)
        ? clampNumber(Math.round(scriptTimeoutRaw), 1, 30)
        : DEFAULT_PREFERENCES.scriptTimeoutMinutes,
    auditRetentionDays:
      typeof auditRetentionRaw === 'number' &&
      Number.isFinite(auditRetentionRaw)
        ? clampNumber(Math.round(auditRetentionRaw), 1, 90)
        : DEFAULT_PREFERENCES.auditRetentionDays,
    automationRunRetentionDays:
      typeof automationRunRetentionRaw === 'number' &&
      Number.isFinite(automationRunRetentionRaw)
        ? clampNumber(Math.round(automationRunRetentionRaw), 1, 365)
        : (DEFAULT_PREFERENCES.automationRunRetentionDays ?? 90),
    codexAppServerIdleTimeoutMinutes:
      typeof codexIdleTimeoutRaw === 'number' &&
      Number.isFinite(codexIdleTimeoutRaw)
        ? clampNumber(Math.round(codexIdleTimeoutRaw), 1, 120)
        : DEFAULT_PREFERENCES.codexAppServerIdleTimeoutMinutes,
    claudeSessionIdleTimeoutMinutes:
      typeof claudeIdleTimeoutRaw === 'number' &&
      Number.isFinite(claudeIdleTimeoutRaw)
        ? clampNumber(Math.round(claudeIdleTimeoutRaw), 1, 120)
        : DEFAULT_PREFERENCES.claudeSessionIdleTimeoutMinutes,
    maxActiveChatTurns: normalizeNullablePositiveInteger(
      data?.maxActiveChatTurns,
      DEFAULT_PREFERENCES.maxActiveChatTurns,
      100,
    ),
    maxActivePipelineExecutions: normalizeNullablePositiveInteger(
      data?.maxActivePipelineExecutions,
      DEFAULT_PREFERENCES.maxActivePipelineExecutions,
      100,
    ),
    memoryHoldEnabled: normalizeBoolean(
      data?.memoryHoldEnabled,
      DEFAULT_PREFERENCES.memoryHoldEnabled,
    ),
    bypassCodexAppServerIdleTimeoutUnderCriticalPressure: normalizeBoolean(
      data?.bypassCodexAppServerIdleTimeoutUnderCriticalPressure,
      DEFAULT_PREFERENCES.bypassCodexAppServerIdleTimeoutUnderCriticalPressure,
    ),
    memoryPressureWarningThresholdBytes,
    memoryPressureCriticalThresholdBytes,
  };
}
