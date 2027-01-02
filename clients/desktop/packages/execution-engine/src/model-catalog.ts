import { isAgentModel } from '@canopy/protocol/agents';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import {
  isAntigravityModel,
  getRawAntigravityModelId,
  type AntigravityModelEntry,
} from './lib/antigravity-models';
import { resolveAgentBaseModel } from './lib/agent-model-selection';
import type { AiGatewayModelEntry, GatewayRouteEntry } from './execution-types';
import { getRawCopilotModelId, isCopilotModel } from './lib/copilot-models';
import {
  cursorModelLabelParts,
  getRawCursorModelId,
  isCursorModel,
} from './lib/cursor-models';
import { getRawOpenCodeModelId, isOpenCodeModel } from './lib/opencode-models';
import {
  DEFAULT_OLLAMA_HARNESS,
  getEffectiveModelHarness as resolveEffectiveModelHarness,
  getHydratedModelHarnessAssignment as resolveHydratedModelHarnessAssignment,
  getModelHarnessSource as resolveHarnessSource,
} from './model-harnesses';
import {
  THINKING_LEVELS,
  clampModelThinkingLevel,
  isThinkingLevel,
  providerFallbackThinkingLevels,
} from './thinking';
import {
  AGENT_MODEL_PREFIX,
  isAgentDefaultBaseModel,
  parseAgentRouteModelId,
} from './types/agent-models';
import type { AgentModelRegistryEntry } from './types/agent-models';
import type { ChatModel } from './types/chat-models';
import type { CopilotModelEntry } from './types/copilot-models';
import type { CursorModelEntry } from './types/cursor-models';
import type {
  ModelHarness,
  ModelHarnessCatalog,
  ModelHarnessSource,
} from './types/model-harnesses';
import type { OpenCodeModelEntry } from './types/opencode-models';
import type { ThinkingLevel } from './types/thinking';
import type { AgentProviderType } from '@canopy/agent-transcript';
import type {
  AiGatewayHarness,
  AiGatewayModelFamily,
} from '@canopy/protocol/ai-gateway-models';
import type {
  ClientFeatureFlagKey,
  ClientFeatureFlagValues,
} from '@canopy/protocol/feature-flags';
import type {
  GatewayModelConfig,
  GatewayModelEntry,
} from '@canopy/protocol/llm-gateway';
import { parseOrgGatewayModelId } from '@canopy/protocol/model-gateway/owner-model';

export {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CODEX_MODEL,
} from '@canopy/protocol/chat-models';
export type { ClaudeModel } from '@canopy/protocol/chat-models';

export interface ConfiguredModelBillingMetadata {
  extraChargeOnly?: boolean;
  extraChargeMessage?: string;
}

export interface ConfiguredModelEntry extends ConfiguredModelBillingMetadata {
  id: string;
  label: string;
  family?: string;
  familyLabel?: string;
  vendor?: string;
  sortOrder?: number;
  description?: string;
  showMoreOnly?: boolean;
  harness?: AiGatewayHarness;
  selectable?: boolean;
  gatewayId?: string;
  cursorModelId?: string;
  gateway?: GatewayModelConfig;
  featureFlag?: ClientFeatureFlagKey;
  contextWindow?: number;
  supportedThinkingLevels?: ThinkingLevel[];
}

export interface ClaudeModelEntry extends ConfiguredModelEntry {
  harness?: 'claude';
}

export const CLAUDE_MODELS: string[] = [];

export interface CodexModelEntry extends ConfiguredModelEntry {
  harness?: 'codex';
}

export const CODEX_MODELS: string[] = [];

export const CODEX_ACCOUNT_MODELS: string[] = [];

function isCodexHarnessModelId(resolved: string): boolean {
  return (
    CODEX_MODELS.includes(resolved) || CODEX_ACCOUNT_MODELS.includes(resolved)
  );
}

export const CURSOR_MODELS: string[] = ['cursor-default'];

export const ANTIGRAVITY_MODELS: string[] = [];
let antigravityEntries: AntigravityModelEntry[] = [];
export function initAntigravityModels(
  entries: readonly AntigravityModelEntry[],
): void {
  antigravityEntries = entries
    .filter((entry) => isAntigravityModel(entry.id))
    .map((entry) => ({
      ...entry,
      supportedThinkingLevels: [...entry.supportedThinkingLevels],
    }));
  ANTIGRAVITY_MODELS.splice(
    0,
    ANTIGRAVITY_MODELS.length,
    ...antigravityEntries.map((entry) => entry.id),
  );
}
export function getAntigravityModelEntries(): AntigravityModelEntry[] {
  return antigravityEntries.map((entry) => ({
    ...entry,
    supportedThinkingLevels: [...entry.supportedThinkingLevels],
  }));
}
let cursorCatalogInitialized = false;

export const COPILOT_MODELS: string[] = [];

let copilotEntries: CopilotModelEntry[] = [];
let copilotCatalogInitialized = false;

export function initCopilotModels(entries: readonly CopilotModelEntry[]): void {
  _managedPickerMappings.delete('copilot');
  copilotEntries = entries
    .filter((entry) => isCopilotModel(entry.id))
    .map((entry) => ({
      ...entry,
      supportedThinkingLevels: [...entry.supportedThinkingLevels],
    }));
  COPILOT_MODELS.splice(
    0,
    COPILOT_MODELS.length,
    ...copilotEntries.map((entry) => entry.id),
  );
  copilotCatalogInitialized = true;
}

export function getCopilotModelEntries(): CopilotModelEntry[] {
  return copilotEntries.map((entry) => ({
    ...entry,
    supportedThinkingLevels: [...entry.supportedThinkingLevels],
  }));
}

export const OPENCODE_MODELS: string[] = [];

let opencodeEntries: OpenCodeModelEntry[] = [];
let opencodeCatalogInitialized = false;

export function hasDiscoveredAccountModelCatalog(
  provider: 'cursor' | 'copilot' | 'opencode',
): boolean {
  switch (provider) {
    case 'cursor':
      return cursorCatalogInitialized;
    case 'copilot':
      return copilotCatalogInitialized;
    case 'opencode':
      return opencodeCatalogInitialized;
  }
}

export function initOpenCodeModels(
  entries: readonly OpenCodeModelEntry[],
): void {
  _managedPickerMappings.delete('opencode');
  opencodeEntries = entries
    .filter((entry) => isOpenCodeModel(entry.id))
    .map((entry) => ({
      ...entry,
      supportedThinkingLevels: [...entry.supportedThinkingLevels],
    }));
  OPENCODE_MODELS.splice(
    0,
    OPENCODE_MODELS.length,
    ...opencodeEntries.map((entry) => entry.id),
  );
  opencodeCatalogInitialized = true;
}

export function getOpenCodeModelEntries(): OpenCodeModelEntry[] {
  return opencodeEntries.map((entry) => ({
    ...entry,
    supportedThinkingLevels: [...entry.supportedThinkingLevels],
  }));
}

const _cursorSupportedThinkingLevels = new Map<
  string,
  readonly ThinkingLevel[]
>();

let _cursorEntries: CursorModelEntry[] = [];

let _cursorMappings: Readonly<Record<string, string>> | undefined;

let _cursorLabels: ReadonlyMap<string, string> | undefined;

const _pickerNativeCatalog: {
  claude: ClaudeModelEntry[];
  codex: CodexModelEntry[];
  gateway: ConfiguredModelEntry[];
} = { claude: [], codex: [], gateway: [] };

const _configuredCodexCatalogIds = new Set<string>();

export function normalizeCursorIdentity(id: string): string {
  return id.replace(/^(anthropic|openai)\//, '').replace(/\./g, '-');
}

function cursorIdentityMatches(
  raw: string,
  entry: ConfiguredModelEntry,
): boolean {
  const base = raw.replace(/\[[^\]]*\]$/, '');
  if (entry.cursorModelId) return base === entry.cursorModelId;
  return [entry.id, entry.gatewayId].some(
    (id) => id && normalizeCursorIdentity(id) === normalizeCursorIdentity(base),
  );
}

export function getConfiguredCursorModelId(model: string): string | undefined {
  return [..._pickerNativeCatalog.claude, ..._pickerNativeCatalog.codex].find(
    (entry) => entry.id === model,
  )?.cursorModelId;
}

function findCursorNativeEntry(
  model: string,
): ConfiguredModelEntry | undefined {
  const raw = getRawCursorModelId(model);
  if (!raw || model === 'cursor-default') return undefined;
  const matches = [
    ..._pickerNativeCatalog.claude,
    ..._pickerNativeCatalog.codex,
    ..._pickerNativeCatalog.gateway.filter((entry) => entry.cursorModelId),
  ].filter((entry) => cursorIdentityMatches(raw, entry));
  return matches.length === 1 ? matches[0] : undefined;
}

export function getCursorModelPolicyIdentity(model: string): string {
  const entry = findCursorNativeEntry(model);
  return entry?.gatewayId ?? entry?.id ?? model;
}

export function getCursorModelEntries(): CursorModelEntry[] {
  return _cursorEntries.map((entry) => ({ ...entry }));
}

export function getCursorModelMappings(): Readonly<Record<string, string>> {
  if (_cursorMappings) return _cursorMappings;
  const mappings: Record<string, string> = {};
  const nativeEntries = [
    ..._pickerNativeCatalog.claude,
    ..._pickerNativeCatalog.codex,
    ..._pickerNativeCatalog.gateway.filter((entry) => entry.cursorModelId),
  ];
  for (const entry of nativeEntries) {
    const candidates = _cursorEntries.filter((model) =>
      cursorIdentityMatches(model.rawModelId, entry),
    );
    const selected =
      candidates.find(
        (model) =>
          !model.rawModelId.includes('[') || model.rawModelId.endsWith('[]'),
      ) ?? candidates[0];
    if (selected) mappings[entry.id] = selected.id;
  }
  for (const [id, cursorId] of Object.entries(mappings)) {
    if (
      Object.values(mappings).filter((value) => value === cursorId).length > 1
    ) {
      for (const duplicate of Object.keys(mappings))
        if (mappings[duplicate] === cursorId) delete mappings[duplicate];
      delete mappings[id];
    }
  }
  _cursorMappings = Object.freeze(mappings);
  return _cursorMappings;
}

export function getCanonicalCursorModel(model: string): string {
  const entry = findCursorNativeEntry(model);
  if (!entry) return model;
  return !_cursorEntries.some((candidate) => candidate.id === model) ||
    getCursorModelMappings()[entry.id] === model
    ? entry.id
    : model;
}

const _managedPickerMappings = new Map<
  'copilot' | 'opencode',
  {
    native: Readonly<Record<string, string>>;
    runtime: ReadonlyMap<string, string>;
  }
>();

function pickerModelIdentity(
  model: string,
  harness: 'copilot' | 'opencode',
): string | undefined {
  if (harness === 'copilot') return getRawCopilotModelId(model);
  const raw = getRawOpenCodeModelId(model);
  if (
    !raw ||
    !/^(anthropic|openai|google|github-copilot|opencode|openrouter)\//.test(raw)
  )
    return undefined;
  return raw.slice(raw.indexOf('/') + 1);
}

export function getModelPickerMappings(
  harness: 'cursor' | 'copilot' | 'opencode',
): Readonly<Record<string, string>> {
  if (harness === 'cursor') return getCursorModelMappings();
  const cached = _managedPickerMappings.get(harness);
  if (cached) return cached.native;
  const nativeEntries = [
    ..._pickerNativeCatalog.claude,
    ..._pickerNativeCatalog.codex,
    ..._pickerNativeCatalog.gateway,
  ];
  const entries = harness === 'copilot' ? copilotEntries : opencodeEntries;
  const candidates = new Map<string, string[]>();
  for (const model of entries) {
    const raw = pickerModelIdentity(model.id, harness);
    if (!raw) continue;
    const matches = nativeEntries.filter((entry) =>
      [entry.id, entry.gatewayId].some(
        (id) =>
          id && normalizeCursorIdentity(id) === normalizeCursorIdentity(raw),
      ),
    );
    if (matches.length !== 1) continue;
    const id = matches[0].id;
    candidates.set(id, [...(candidates.get(id) ?? []), model.id]);
  }
  const native: Record<string, string> = {};
  const runtime = new Map<string, string>();
  for (const [id, routes] of Array.from(candidates)) {
    if (routes.length !== 1) continue;
    native[id] = routes[0];
    runtime.set(routes[0], id);
  }
  const result = { native: Object.freeze(native), runtime };
  _managedPickerMappings.set(harness, result);
  return result.native;
}

export function getCanonicalPickerModel(model: string): string {
  const harness = isCopilotModel(model)
    ? 'copilot'
    : isOpenCodeModel(model)
      ? 'opencode'
      : undefined;
  if (!harness) return getCanonicalCursorModel(model);
  getModelPickerMappings(harness);
  return _managedPickerMappings.get(harness)?.runtime.get(model) ?? model;
}

export function resolveDefaultChatModel(model: string): string {
  const assignment = resolveHydratedModelHarnessAssignment(
    model,
    _modelAliases,
  );
  return assignment?.harness === 'cursor'
    ? (getCursorModelMappings()[resolveModelAlias(model)] ?? model)
    : model;
}

export function initCursorModels(entries: CursorModelEntry[]): void {
  _cursorMappings = undefined;
  _managedPickerMappings.clear();
  _cursorLabels = undefined;
  _cursorEntries = entries
    .filter((entry) => isCursorModel(entry.id))
    .map((entry) => ({ ...entry }));
  _cursorSupportedThinkingLevels.clear();
  CURSOR_MODELS.splice(0, CURSOR_MODELS.length, 'cursor-default');
  for (const entry of _cursorEntries) {
    if (!CURSOR_MODELS.includes(entry.id)) CURSOR_MODELS.push(entry.id);
    if (entry.supportedThinkingLevels)
      _cursorSupportedThinkingLevels.set(entry.id, [
        ...entry.supportedThinkingLevels,
      ]);
  }
  cursorCatalogInitialized = true;
}

function getCursorSupportedThinkingLevels(
  cursorModel: string,
): readonly ThinkingLevel[] {
  return (
    _cursorSupportedThinkingLevels.get(cursorModel) ??
    DEFAULT_SUPPORTED_THINKING_LEVELS.cursor
  );
}

export const AI_GATEWAY_MODELS: string[] = [];

export const OLLAMA_MODEL_PREFIX = 'ollama-';

export interface OllamaModelDetails {
  parentModel?: string;
  format?: string;
  family?: string;
  families?: string[];
  parameterSize?: string;
  quantizationLevel?: string;
}

export interface OllamaShowMessageEntry {
  role: string;
  content: string;
  thinking?: string;
  toolName?: string;
}

export interface OllamaShowInfo {
  capabilities?: string[];
  license?: string;
  parameters?: string;
  template?: string;
  system?: string;
  messages?: OllamaShowMessageEntry[];
  modelInfoJson?: string;
  projectorInfoJson?: string;
  rawJson?: string;
}

export interface OllamaModelEntry {
  id: string;
  rawModelId: string;
  label: string;
  sizeBytes?: number;
  modifiedAt?: string;
  digest?: string;
  expiresAt?: string;
  sizeVramBytes?: number;
  details?: OllamaModelDetails;
  show?: OllamaShowInfo;
}

export const REQUIRED_OLLAMA_CAPABILITIES = ['completion', 'tools'] as const;

export const OLLAMA_MODELS: string[] = [];

export const AGENT_MODELS: string[] = [];

function createModelRegistryMap<Value>(): Record<string, Value> {
  const registry: Record<string, Value> = {};
  Object.setPrototypeOf(registry, null);
  return registry;
}

const _agentModels: Record<string, AgentModelRegistryEntry> =
  createModelRegistryMap();

function lookupAgentModelEntry(
  model: string,
): AgentModelRegistryEntry | undefined {
  const direct = _agentModels[model];
  if (direct) return direct;
  const route = parseAgentRouteModelId(model);
  const agent = route ? _agentModels[route.agentId] : undefined;
  if (!route || !agent) return undefined;
  const choice = resolveAgentBaseModel(
    { explicitModel: route.baseModel, agentDefaultModel: agent.baseModel },
    resolveModelAlias,
  );
  const baseModel = choice.kind === 'resolved' ? choice.model : route.baseModel;
  const available =
    choice.kind === 'resolved' && isSelectableAgentOverrideModel(baseModel);
  const { unavailableReason, ...entry } = agent;
  void unavailableReason;
  return {
    ...entry,
    baseModel,
    available,
    ...(available
      ? {}
      : { unavailableReason: 'base_model_unavailable' as const }),
  };
}

export const ALL_MODELS: string[] = [];

const _displayNames: Record<string, string> = createModelRegistryMap();

const _modelDescriptions: Record<string, string> = createModelRegistryMap();

const _showMoreOnly: Record<string, true> = createModelRegistryMap();

const _contextWindows: Record<string, number> = createModelRegistryMap();

const _listedContextWindows: Record<string, number> = createModelRegistryMap();

const _billingMetadata: Record<string, ConfiguredModelBillingMetadata> =
  createModelRegistryMap();

const _supportedThinkingLevels: Record<string, ThinkingLevel[]> =
  createModelRegistryMap();

const _modelFeatureFlags: Record<string, ClientFeatureFlagKey> =
  createModelRegistryMap();

const _gatewayModelEntries: Record<string, GatewayModelEntry> =
  createModelRegistryMap();

const _configuredGatewayIds: Record<string, string> = createModelRegistryMap();

export function getConfiguredGatewayId(model: string): string | undefined {
  return _configuredGatewayIds[resolveModelAlias(model)];
}

const _aiGatewayModels: Record<string, AiGatewayModelEntry> =
  createModelRegistryMap();

const _removedGatewayOnlyModelHarnesses: Record<string, AiGatewayHarness> =
  createModelRegistryMap();

const _modelAliases: Record<string, string> = createModelRegistryMap();

export function resolveModelAlias(model: string): string {
  return _modelAliases[model] ?? model;
}

export function resolveKnownModel(model: string): ChatModel | undefined {
  const resolved = resolveModelAlias(model);
  const route = parseAgentRouteModelId(resolved);
  if (route) return _agentModels[route.agentId] ? resolved : undefined;
  return isAntigravityModel(resolved) ||
    isCursorModel(resolved) ||
    isCopilotModel(resolved) ||
    isOpenCodeModel(resolved) ||
    ALL_MODELS.includes(resolved)
    ? resolved
    : undefined;
}

export function getModelAliases(): Record<string, string> {
  return { ..._modelAliases };
}

export function getGatewayModelEntry(
  model: string,
): GatewayModelEntry | undefined {
  const direct = _gatewayModelEntries[model];
  const entry = direct ?? _gatewayModelEntries[resolveModelAlias(model)];
  return entry
    ? {
        ...entry,
        supportedThinkingLevels: [...entry.supportedThinkingLevels],
      }
    : undefined;
}

export function hasGatewayModelRoutes(): boolean {
  return Object.keys(_gatewayModelEntries).length > 0;
}

let _gatewayCatalogHydrated = false;

export function hasHydratedGatewayCatalog(): boolean {
  return _gatewayCatalogHydrated;
}

export function resetGatewayCatalogHydrationForTests(): void {
  _gatewayCatalogHydrated = false;
}

let _modelRegistryHydrated = false;

export function hasHydratedModelRegistry(): boolean {
  return _modelRegistryHydrated;
}

export function getGatewayModelEntries(): GatewayModelEntry[] {
  return Object.values(_gatewayModelEntries).map((entry) => ({
    ...entry,
    supportedThinkingLevels: [...entry.supportedThinkingLevels],
  }));
}

export function getAiGatewayModelEntries(): AiGatewayModelEntry[] {
  return AI_GATEWAY_MODELS.flatMap((id) => {
    const entry = _aiGatewayModels[id];
    return entry
      ? [
          {
            ...entry,
            supportedThinkingLevels: [...entry.supportedThinkingLevels],
          },
        ]
      : [];
  });
}

export function getAiGatewayModelEntry(
  model: string,
): AiGatewayModelEntry | undefined {
  const entry = _aiGatewayModels[model];
  return entry
    ? {
        ...entry,
        supportedThinkingLevels: [...entry.supportedThinkingLevels],
      }
    : undefined;
}

export function getRemovedGatewayOnlyModelHarness(
  model: string,
): AiGatewayHarness | undefined {
  return (
    _removedGatewayOnlyModelHarnesses[model] ??
    _removedGatewayOnlyModelHarnesses[resolveModelAlias(model)]
  );
}

export function initModelAliases(aliases: Record<string, string>): void {
  for (const k of Object.keys(_modelAliases)) {
    delete _modelAliases[k];
  }
  for (const [alias, canonical] of Object.entries(aliases)) {
    _modelAliases[alias] = canonical;
  }
}

function getCursorEntryLabels(): ReadonlyMap<string, string> {
  if (_cursorLabels) return _cursorLabels;
  const rows = _cursorEntries.map((entry) => {
    const { base, qualifier } = cursorModelLabelParts(entry.rawModelId);
    const native = findCursorNativeEntry(entry.id)?.label;
    if (native && getCanonicalCursorModel(entry.id) !== entry.id)
      return { id: entry.id, name: native, base, qualifier, derived: false };
    if (entry.label && entry.label !== entry.rawModelId && entry.label !== base)
      return {
        id: entry.id,
        name: entry.label,
        base,
        qualifier,
        derived: false,
      };
    return {
      id: entry.id,
      name: native ?? entry.catalogName ?? base,
      base,
      qualifier,
      derived: true,
    };
  });
  const byName = new Map<string, typeof rows>();
  for (const row of rows)
    byName.set(row.name, [...(byName.get(row.name) ?? []), row]);
  const labels = new Map<string, string>();
  for (const row of rows) {
    const others = row.derived
      ? (byName.get(row.name) ?? []).filter((other) => other !== row)
      : [];
    const detail = [
      ...(others.some((other) => other.base !== row.base) ? [row.base] : []),
      ...(row.qualifier && others.some((other) => other.base === row.base)
        ? [row.qualifier]
        : []),
    ];
    labels.set(
      row.id,
      detail.length > 0 ? `${row.name} (${detail.join(', ')})` : row.name,
    );
  }
  _cursorLabels = labels;
  return labels;
}

export function getModelDisplayName(model: string): string {
  if (isOpenCodeModel(model))
    return (
      opencodeEntries.find((entry) => entry.id === model)?.label ??
      getRawOpenCodeModelId(model) ??
      model
    );
  if (isAntigravityModel(model))
    return (
      antigravityEntries.find((entry) => entry.id === model)?.label ??
      getRawAntigravityModelId(model) ??
      model
    );
  if (isCopilotModel(model))
    return (
      copilotEntries.find((entry) => entry.id === model)?.label ??
      getRawCopilotModelId(model) ??
      model
    );
  if (isCursorModel(model)) {
    const canonical = getCanonicalCursorModel(model);
    if (canonical !== model)
      return (
        findCursorNativeEntry(model)?.label ?? getModelDisplayName(canonical)
      );
    const discovered = getCursorEntryLabels().get(model);
    if (discovered !== undefined) return discovered;
    if (model === 'cursor-default') return 'Cursor default';
    const raw = getRawCursorModelId(model);
    if (!raw) return model;
    return (
      findCursorNativeEntry(model)?.label ?? cursorModelLabelParts(raw).base
    );
  }
  const agent = lookupAgentModelEntry(model);
  if (agent) {
    return agent.name;
  }
  const resolved = resolveModelAlias(model);
  return (
    _displayNames[resolved] ??
    (isOllamaModel(resolved)
      ? stripOllamaModelPrefix(resolved)
      : (parseOrgGatewayModelId(resolved)?.modelId ?? resolved))
  );
}

export function getModelDescription(model: string): string | undefined {
  const agent = lookupAgentModelEntry(model);
  if (agent) {
    return agent.available ? getModelDescription(agent.baseModel) : undefined;
  }
  return _modelDescriptions[resolveModelAlias(model)];
}

export function getModelShowMoreOnly(model: string): boolean {
  if (lookupAgentModelEntry(model)) return false;
  return _showMoreOnly[resolveModelAlias(model)] === true;
}

export function getModelFamily(
  model: string,
): AiGatewayModelFamily | undefined {
  const agent = lookupAgentModelEntry(model);
  if (agent) {
    return agent.available ? getModelFamily(agent.baseModel) : undefined;
  }
  return _gatewayModelEntries[resolveModelAlias(model)]?.family;
}

export function getModelContextWindow(model: string): number | undefined {
  if (isOpenCodeModel(model))
    return opencodeEntries.find((entry) => entry.id === model)?.contextWindow;
  if (isCopilotModel(model))
    return copilotEntries.find((entry) => entry.id === model)?.contextWindow;
  const agent = lookupAgentModelEntry(model);
  if (agent) {
    return agent.available ? getModelContextWindow(agent.baseModel) : undefined;
  }

  if (typeof _contextWindows[model] === 'number') {
    return _contextWindows[model];
  }

  const resolved = resolveModelAlias(model);
  return _contextWindows[resolved];
}

export function getListedModelContextWindow(model: string): number | undefined {
  const agent = lookupAgentModelEntry(model);
  if (agent) {
    return agent.available
      ? getListedModelContextWindow(agent.baseModel)
      : undefined;
  }
  return (
    getModelContextWindow(model) ??
    _listedContextWindows[model] ??
    _listedContextWindows[resolveModelAlias(model)]
  );
}

export function getEffectiveModelContextWindow(
  model: string,
  aiCreditsRouted: boolean,
): number | undefined {
  const agent = lookupAgentModelEntry(model);
  if (agent) {
    return agent.available
      ? getEffectiveModelContextWindow(agent.baseModel, aiCreditsRouted)
      : undefined;
  }

  const resolved = resolveModelAlias(model);
  if (aiCreditsRouted) {
    const gatewayContextWindow = _gatewayModelEntries[resolved]?.contextWindow;
    if (typeof gatewayContextWindow === 'number') {
      return gatewayContextWindow;
    }
  }

  return _contextWindows[resolved];
}

export function getModelBillingMetadata(
  model: string,
): ConfiguredModelBillingMetadata | undefined {
  const agent = lookupAgentModelEntry(model);
  if (agent) {
    return agent.available
      ? getModelBillingMetadata(agent.baseModel)
      : undefined;
  }

  const resolved = resolveModelAlias(model);
  const metadata = _billingMetadata[resolved];
  if (!metadata?.extraChargeOnly) {
    return undefined;
  }
  return { ...metadata };
}

function withCanonicalLow(
  levels: readonly ThinkingLevel[],
): readonly ThinkingLevel[] {
  return THINKING_LEVELS.filter(
    (level) => level === 'low' || levels.includes(level),
  );
}

const DEFAULT_SUPPORTED_THINKING_LEVELS: Record<
  AgentProviderType,
  readonly ThinkingLevel[]
> = {
  claude: withCanonicalLow(providerFallbackThinkingLevels('claude')),
  codex: withCanonicalLow(providerFallbackThinkingLevels('codex')),
  ollama: withCanonicalLow(providerFallbackThinkingLevels('ollama')),
  cursor: [],
  copilot: [],
  antigravity: [],
  opencode: [],
};

export function getConfiguredSupportedThinkingLevels(
  model: string,
): ThinkingLevel[] | undefined {
  const resolved = resolveModelAlias(model);
  const configured = _supportedThinkingLevels[resolved];
  return configured === undefined ? undefined : [...configured];
}

export function getConfiguredSupportedThinkingLevelsMap(): Record<
  string,
  ThinkingLevel[]
> {
  const map: Record<string, ThinkingLevel[]> = createModelRegistryMap();
  for (const [id, levels] of Object.entries(_supportedThinkingLevels)) {
    map[id] = [...levels];
  }
  return map;
}

export function getEffectiveSupportedThinkingLevelsForModel(
  model: string | undefined,
  aiCreditsRouted: boolean,
  providerFallback?: AgentProviderType,
  executionHarness?: ModelHarness,
): readonly ThinkingLevel[] {
  if (model) {
    const agent = lookupAgentModelEntry(model);
    if (agent) {
      return agent.available
        ? getEffectiveSupportedThinkingLevelsForModel(
            agent.baseModel,
            aiCreditsRouted,
            providerFallback,
            executionHarness,
          )
        : DEFAULT_SUPPORTED_THINKING_LEVELS[providerFallback ?? 'claude'];
    }
    const resolved = resolveModelAlias(model);
    if (isCursorModel(resolved))
      return getCursorSupportedThinkingLevels(resolved);
    if (isOpenCodeModel(resolved))
      return (
        opencodeEntries.find((entry) => entry.id === resolved)
          ?.supportedThinkingLevels ?? []
      );
    if (executionHarness === 'opencode') return [];
    if (isAntigravityModel(resolved))
      return (
        antigravityEntries.find((entry) => entry.id === resolved)
          ?.supportedThinkingLevels ?? []
      );
    if (executionHarness === 'antigravity') return [];
    if (isCopilotModel(resolved))
      return (
        copilotEntries.find((entry) => entry.id === resolved)
          ?.supportedThinkingLevels ?? []
      );
    if (executionHarness === 'copilot') return [];
    if (executionHarness === 'cursor') {
      const variant = getCursorModelMappings()[resolved];
      return variant
        ? getCursorSupportedThinkingLevels(variant)
        : DEFAULT_SUPPORTED_THINKING_LEVELS.cursor;
    }
    if (aiCreditsRouted) {
      const gatewayLevels =
        _gatewayModelEntries[resolved]?.supportedThinkingLevels;
      if (gatewayLevels !== undefined) {
        return gatewayLevels;
      }
    }
    const configured = _supportedThinkingLevels[resolved];
    if (configured !== undefined) {
      return configured;
    }
    const provider =
      executionHarness ??
      (ALL_MODELS.includes(resolved)
        ? (getExecutionHarnessForModel(resolved) ??
          getProviderForModel(resolved))
        : (providerFallback ?? getProviderForModel(resolved)));
    return DEFAULT_SUPPORTED_THINKING_LEVELS[provider ?? 'claude'];
  }
  return DEFAULT_SUPPORTED_THINKING_LEVELS[providerFallback ?? 'claude'];
}

export function clampThinkingLevelForModel<T extends ThinkingLevel>(
  level: T,
  model: string | undefined,
  providerFallback?: AgentProviderType,
  aiCreditsRouted = false,
  supportedThinkingLevels?: readonly ThinkingLevel[],
): T | StandardThinkingLevel {
  const supported =
    supportedThinkingLevels ??
    getEffectiveSupportedThinkingLevelsForModel(
      model,
      aiCreditsRouted,
      providerFallback,
    );
  return clampModelThinkingLevel(level, supported);
}

function rebuildAllModels(): void {
  ALL_MODELS.length = 0;
  ALL_MODELS.push(
    ...CLAUDE_MODELS,
    ...CODEX_MODELS,
    ...CODEX_ACCOUNT_MODELS,
    ...AI_GATEWAY_MODELS,
    ...OLLAMA_MODELS,
    ...AGENT_MODELS,
  );
}

function syncBillingMetadata(entry: ConfiguredModelEntry): void {
  if (entry.extraChargeOnly) {
    _billingMetadata[entry.id] = {
      extraChargeOnly: true,
      ...(typeof entry.extraChargeMessage === 'string'
        ? { extraChargeMessage: entry.extraChargeMessage }
        : {}),
    };
    return;
  }

  delete _billingMetadata[entry.id];
}

function syncShowMoreOnly(entry: ConfiguredModelEntry): void {
  if (entry.showMoreOnly === true) {
    _showMoreOnly[entry.id] = true;
    return;
  }
  delete _showMoreOnly[entry.id];
}

function syncSupportedThinkingLevels(entry: ConfiguredModelEntry): void {
  if (!Array.isArray(entry.supportedThinkingLevels)) {
    delete _supportedThinkingLevels[entry.id];
    return;
  }
  _supportedThinkingLevels[entry.id] =
    entry.supportedThinkingLevels.filter(isThinkingLevel);
}

function syncModelFeatureFlag(entry: ConfiguredModelEntry): void {
  if (entry.featureFlag) {
    _modelFeatureFlags[entry.id] = entry.featureFlag;
    return;
  }

  delete _modelFeatureFlags[entry.id];
}

function isConfiguredModelEntryEnabled(
  entry: ConfiguredModelEntry,
  featureFlags?: Partial<ClientFeatureFlagValues>,
): boolean {
  return !entry.featureFlag || featureFlags?.[entry.featureFlag] === true;
}

export function getModelFeatureFlag(
  model: string,
): ClientFeatureFlagKey | undefined {
  const resolved = resolveModelAlias(model);
  return _modelFeatureFlags[resolved];
}

export function initClaudeModels(
  entries: ClaudeModelEntry[],
  featureFlags?: Partial<ClientFeatureFlagValues>,
  preserveCursorIdentity = false,
): void {
  _cursorMappings = undefined;
  _managedPickerMappings.clear();
  _cursorLabels = undefined;
  if (!preserveCursorIdentity)
    _pickerNativeCatalog.claude = entries
      .filter((entry) => isConfiguredModelEntryEnabled(entry, featureFlags))
      .map((entry) => ({ ...entry }));
  if (entries.length > 0) _modelRegistryHydrated = true;
  releaseCodexAccountModels(new Set(entries.map((entry) => entry.id)));
  for (const id of CLAUDE_MODELS) delete _configuredGatewayIds[id];
  const codexSet = new Set([
    ...CODEX_MODELS,
    ...CODEX_ACCOUNT_MODELS,
    ...AI_GATEWAY_MODELS,
  ]);
  for (const k of Object.keys(_displayNames)) {
    if (!codexSet.has(k)) {
      delete _displayNames[k];
    }
  }
  for (const k of Object.keys(_billingMetadata)) {
    if (!codexSet.has(k)) {
      delete _billingMetadata[k];
    }
  }
  for (const k of Object.keys(_modelFeatureFlags)) {
    if (!codexSet.has(k)) {
      delete _modelFeatureFlags[k];
    }
  }
  for (const k of Object.keys(_supportedThinkingLevels)) {
    if (!codexSet.has(k)) {
      delete _supportedThinkingLevels[k];
    }
  }
  for (const k of Object.keys(_modelDescriptions)) {
    if (!codexSet.has(k)) {
      delete _modelDescriptions[k];
    }
  }
  for (const k of Object.keys(_showMoreOnly)) {
    if (!codexSet.has(k)) delete _showMoreOnly[k];
  }

  for (const id of CLAUDE_MODELS) delete _contextWindows[id];
  CLAUDE_MODELS.length = 0;
  for (const entry of entries) {
    if (!isConfiguredModelEntryEnabled(entry, featureFlags)) {
      continue;
    }
    if (entry.gatewayId) _configuredGatewayIds[entry.id] = entry.gatewayId;
    if (entry.selectable === false) {
      continue;
    }
    CLAUDE_MODELS.push(entry.id);
    _displayNames[entry.id] = entry.label;
    if (typeof entry.description === 'string' && entry.description.length > 0) {
      _modelDescriptions[entry.id] = entry.description;
    } else {
      delete _modelDescriptions[entry.id];
    }
    if (typeof entry.contextWindow === 'number' && entry.contextWindow > 0) {
      _contextWindows[entry.id] = entry.contextWindow;
    }
    syncBillingMetadata(entry);
    syncShowMoreOnly(entry);
    syncModelFeatureFlag(entry);
    syncSupportedThinkingLevels(entry);
  }
  rebuildAllModels();
}

const CONTEXT_WINDOW_LABEL_SUFFIX = /\s+\d+(?:\.\d+)?[km]$/i;

export function findClaudeModelByLabel(label: string): string | undefined {
  const trimmed = label.trim();
  if (!trimmed) return undefined;
  const resolved = resolveKnownModel(trimmed);
  if (resolved && CLAUDE_MODELS.includes(resolved)) return resolved;
  const normalized = trimmed.toLowerCase();
  const withoutContextWindow = normalized
    .replace(CONTEXT_WINDOW_LABEL_SUFFIX, '')
    .trim();
  for (const id of CLAUDE_MODELS) {
    if (id.toLowerCase() === normalized) return id;
    const display = _displayNames[id]?.toLowerCase();
    if (display && display === normalized) return id;
  }
  if (!withoutContextWindow || withoutContextWindow === normalized) {
    return undefined;
  }
  for (const id of CLAUDE_MODELS) {
    if (_displayNames[id]?.toLowerCase() === withoutContextWindow) return id;
  }
  return undefined;
}

export function initCodexModels(
  entries: CodexModelEntry[],
  featureFlags?: Partial<ClientFeatureFlagValues>,
  preserveCursorIdentity = false,
): void {
  _cursorMappings = undefined;
  _managedPickerMappings.clear();
  _cursorLabels = undefined;
  if (!preserveCursorIdentity) {
    _pickerNativeCatalog.codex = entries
      .filter((entry) => isConfiguredModelEntryEnabled(entry, featureFlags))
      .map((entry) => ({ ...entry }));
    _configuredCodexCatalogIds.clear();
    for (const entry of entries) _configuredCodexCatalogIds.add(entry.id);
  }
  releaseCodexAccountModels(_configuredCodexCatalogIds);
  if (entries.length > 0) _modelRegistryHydrated = true;
  for (const id of CODEX_MODELS) delete _configuredGatewayIds[id];
  for (const id of Object.keys(_listedContextWindows)) {
    delete _listedContextWindows[id];
  }
  const claudeSet = new Set([
    ...CLAUDE_MODELS,
    ...CODEX_ACCOUNT_MODELS,
    ...AI_GATEWAY_MODELS,
  ]);
  for (const k of Object.keys(_displayNames)) {
    if (!claudeSet.has(k)) {
      delete _displayNames[k];
    }
  }
  for (const k of Object.keys(_billingMetadata)) {
    if (!claudeSet.has(k)) {
      delete _billingMetadata[k];
    }
  }
  for (const k of Object.keys(_modelFeatureFlags)) {
    if (!claudeSet.has(k)) {
      delete _modelFeatureFlags[k];
    }
  }
  for (const k of Object.keys(_supportedThinkingLevels)) {
    if (!claudeSet.has(k)) {
      delete _supportedThinkingLevels[k];
    }
  }
  for (const k of Object.keys(_modelDescriptions)) {
    if (!claudeSet.has(k)) {
      delete _modelDescriptions[k];
    }
  }
  for (const k of Object.keys(_showMoreOnly)) {
    if (!claudeSet.has(k)) delete _showMoreOnly[k];
  }

  CODEX_MODELS.length = 0;
  for (const entry of entries) {
    if (!isConfiguredModelEntryEnabled(entry, featureFlags)) {
      continue;
    }
    if (entry.gatewayId) _configuredGatewayIds[entry.id] = entry.gatewayId;
    if (entry.selectable === false) {
      continue;
    }
    CODEX_MODELS.push(entry.id);
    _displayNames[entry.id] = entry.label;
    if (typeof entry.description === 'string' && entry.description.length > 0) {
      _modelDescriptions[entry.id] = entry.description;
    } else {
      delete _modelDescriptions[entry.id];
    }
    if (typeof entry.contextWindow === 'number' && entry.contextWindow > 0) {
      _listedContextWindows[entry.id] = entry.contextWindow;
    }
    syncBillingMetadata(entry);
    syncShowMoreOnly(entry);
    syncModelFeatureFlag(entry);
    syncSupportedThinkingLevels(entry);
  }
  rebuildAllModels();
}

export function initAiGatewayModels(
  entries: AiGatewayModelEntry[],
  routes: GatewayRouteEntry[],
  preserveCursorIdentity = false,
): void {
  _cursorMappings = undefined;
  _managedPickerMappings.clear();
  _cursorLabels = undefined;
  if (!preserveCursorIdentity) {
    _pickerNativeCatalog.gateway = entries
      .filter(
        (entry) =>
          !routes.some(
            (route) =>
              route.modelId === entry.id && route.origin === 'org-gateway',
          ),
      )
      .map((entry) => ({
        id: entry.id,
        label: entry.label,
        cursorModelId: entry.cursorModelId,
        gatewayId: routes.find((route) => route.modelId === entry.id)
          ?.gatewayId,
      }));
  }
  if (entries.length > 0 || routes.length > 0) _gatewayCatalogHydrated = true;
  const nextIds = new Set(entries.map((entry) => entry.id));
  releaseCodexAccountModels(nextIds);
  for (const id of AI_GATEWAY_MODELS) {
    if (nextIds.has(id)) continue;
    delete _displayNames[id];
    delete _contextWindows[id];
    delete _billingMetadata[id];
    delete _showMoreOnly[id];
    delete _supportedThinkingLevels[id];
    delete _aiGatewayModels[id];
  }

  const nextRouteIds = new Set(routes.map((route) => route.modelId));
  for (const [id, route] of Object.entries(_gatewayModelEntries)) {
    if (!nextRouteIds.has(id) && route.gatewayOnly) {
      _removedGatewayOnlyModelHarnesses[id] = route.recommendedHarness;
    }
  }
  for (const id of Object.keys(_gatewayModelEntries)) {
    delete _gatewayModelEntries[id];
  }
  for (const route of routes) {
    _gatewayModelEntries[route.modelId] = {
      ...route,
      supportedThinkingLevels: [...route.supportedThinkingLevels],
    };
    delete _removedGatewayOnlyModelHarnesses[route.modelId];
  }

  AI_GATEWAY_MODELS.length = 0;
  for (const entry of entries) {
    AI_GATEWAY_MODELS.push(entry.id);
    _aiGatewayModels[entry.id] = {
      ...entry,
      supportedThinkingLevels: [...entry.supportedThinkingLevels],
    };
    _displayNames[entry.id] = entry.label;
    _contextWindows[entry.id] = entry.contextWindow;
    syncBillingMetadata(entry);
    syncShowMoreOnly(entry);
    syncSupportedThinkingLevels(entry);
  }
  rebuildAllModels();
}

export function initOllamaModels(entries: OllamaModelEntry[]): void {
  const keepSet = new Set([
    ...CLAUDE_MODELS,
    ...CODEX_MODELS,
    ...CODEX_ACCOUNT_MODELS,
    ...AI_GATEWAY_MODELS,
  ]);
  for (const k of Object.keys(_displayNames)) {
    if (!keepSet.has(k)) {
      delete _displayNames[k];
    }
  }
  for (const k of Object.keys(_billingMetadata)) {
    if (!keepSet.has(k)) {
      delete _billingMetadata[k];
    }
  }
  for (const k of Object.keys(_showMoreOnly)) {
    if (!keepSet.has(k)) delete _showMoreOnly[k];
  }
  for (const k of Object.keys(_modelFeatureFlags)) {
    if (!keepSet.has(k)) {
      delete _modelFeatureFlags[k];
    }
  }

  OLLAMA_MODELS.length = 0;
  for (const entry of entries) {
    _displayNames[entry.id] = entry.label;
    if (isSupportedOllamaModelEntry(entry)) {
      OLLAMA_MODELS.push(entry.id);
    }
  }
  rebuildAllModels();
}

export function isOllamaModel(model?: string | null): model is string {
  return typeof model === 'string' && model.startsWith(OLLAMA_MODEL_PREFIX);
}

export function hasRequiredOllamaCapabilities(
  capabilities: readonly string[] | undefined,
): boolean {
  if (!capabilities || capabilities.length === 0) {
    return false;
  }

  const capabilitySet = new Set(capabilities);
  return REQUIRED_OLLAMA_CAPABILITIES.every((capability) =>
    capabilitySet.has(capability),
  );
}

export function isSupportedOllamaModelEntry(entry: OllamaModelEntry): boolean {
  return hasRequiredOllamaCapabilities(entry.show?.capabilities);
}

export function stripOllamaModelPrefix(model: string): string {
  return isOllamaModel(model) ? model.slice(OLLAMA_MODEL_PREFIX.length) : model;
}

export function getProviderForModel(
  model: ChatModel,
): AgentProviderType | undefined {
  const agent = lookupAgentModelEntry(model);
  if (agent) {
    if (agent.available) {
      return getProviderForModel(agent.baseModel);
    }
    return undefined;
  }
  const resolved = resolveModelAlias(model);
  if (isCursorModel(resolved)) return 'cursor';
  if (isAntigravityModel(resolved)) return 'antigravity';
  if (isCopilotModel(resolved)) return 'copilot';
  if (isOpenCodeModel(resolved)) return 'opencode';
  if (isOllamaModel(resolved)) return 'ollama';
  if (CLAUDE_MODELS.includes(resolved)) return 'claude';
  if (isCodexHarnessModelId(resolved)) return 'codex';
  const assignment = resolveHydratedModelHarnessAssignment(
    resolved,
    _modelAliases,
  );
  return assignment?.overridden &&
    (assignment.harness === 'claude' ||
      assignment.harness === 'codex' ||
      assignment.harness === 'opencode')
    ? assignment.harness
    : _gatewayModelEntries[resolved]?.recommendedHarness;
}

export function requireProviderForModel(model: ChatModel): AgentProviderType {
  const provider = getProviderForModel(model);
  if (!provider) {
    throw new Error(`Unknown model provider: ${model}`);
  }
  return provider;
}

export function getCurrentModelHarnessCatalog(): ModelHarnessCatalog {
  const agentBaseModels = Object.fromEntries(
    Object.entries(_agentModels).map(([id, entry]) => [id, entry.baseModel]),
  );
  return {
    claudeModels: CLAUDE_MODELS,
    codexModels:
      CODEX_ACCOUNT_MODELS.length > 0
        ? [...CODEX_MODELS, ...CODEX_ACCOUNT_MODELS]
        : CODEX_MODELS,
    cursorModels: CURSOR_MODELS,
    copilotModels: COPILOT_MODELS,
    antigravityModels: ANTIGRAVITY_MODELS,
    opencodeModels: OPENCODE_MODELS,
    cursorModelMappings: getCursorModelMappings(),
    aiGatewayModels: getAiGatewayModelEntries(),
    ollamaModels: OLLAMA_MODELS,
    modelAliases: _modelAliases,
    agentBaseModels,
  };
}

export function getModelSource(
  model: ChatModel,
): ModelHarnessSource | undefined {
  return resolveHarnessSource(model, getCurrentModelHarnessCatalog());
}

export function getExecutionHarnessForModel(
  model: ChatModel,
  capturedHarness?: ModelHarness,
): ModelHarness | undefined {
  if (capturedHarness) return capturedHarness;
  const resolved = resolveModelAlias(model);
  if (CLAUDE_MODELS.includes(resolved)) return 'claude';
  if (isCodexHarnessModelId(resolved)) return 'codex';
  const agentBaseModels = Object.fromEntries(
    Object.entries(_agentModels).map(([id, entry]) => [id, entry.baseModel]),
  );
  const harness =
    resolveHydratedModelHarnessAssignment(model, _modelAliases, agentBaseModels)
      ?.harness ??
    resolveEffectiveModelHarness(model, getCurrentModelHarnessCatalog()) ??
    (isOllamaModel(resolved) ? DEFAULT_OLLAMA_HARNESS : undefined);
  return harness === 'cursor' && _aiGatewayModels[resolved]
    ? _aiGatewayModels[resolved].recommendedHarness
    : harness;
}

export function getChatHarnessOptions(
  model: ChatModel,
): readonly ModelHarness[] {
  const agentBaseModels = Object.fromEntries(
    Object.entries(_agentModels).map(([id, entry]) => [id, entry.baseModel]),
  );
  const assignment = resolveHydratedModelHarnessAssignment(
    model,
    _modelAliases,
    agentBaseModels,
  );
  if (assignment?.chatHarnesses) return assignment.chatHarnesses;
  const source = getModelSource(model);
  return source === 'ai-gateway' || source === 'ollama'
    ? ['claude', 'codex']
    : [];
}

export function inferLegacyExecutionHarness(input: {
  model?: ChatModel;
  providerType?: AgentProviderType;
  hasStarted: boolean;
}): ModelHarness | undefined {
  if (!input.hasStarted) return undefined;
  if (input.providerType === 'antigravity') return 'antigravity';
  if (input.providerType === 'opencode') return 'opencode';
  if (input.model) {
    const source = getModelSource(input.model);
    if (source === 'ollama') return 'claude';
    if (source === 'claude-managed') return 'claude';
    if (source === 'codex-managed') return 'codex';
    if (source === 'cursor-managed') return 'cursor';
    if (source === 'antigravity-managed') return 'antigravity';
    if (source === 'copilot-managed') return 'copilot';
    if (source === 'opencode-managed') return 'opencode';
    if (source === 'ai-gateway') {
      if (input.providerType === 'claude' || input.providerType === 'codex') {
        return input.providerType;
      }
      const canonical = resolveModelAlias(input.model);
      const runtimeModel =
        lookupAgentModelEntry(canonical)?.baseModel ?? canonical;
      const resolvedRuntimeModel = resolveModelAlias(runtimeModel);
      return (
        _gatewayModelEntries[resolvedRuntimeModel]?.recommendedHarness ??
        _removedGatewayOnlyModelHarnesses[resolvedRuntimeModel] ??
        getExecutionHarnessForModel(input.model)
      );
    }
  }
  if (input.providerType === 'copilot' || input.providerType === 'cursor')
    return input.providerType;
  return input.providerType === 'codex' ? 'codex' : 'claude';
}

export function isCodexModel(model: string): boolean {
  return isCodexHarnessModelId(resolveModelAlias(model));
}

export interface CodexAccountModelListEntry {
  id: string;
  model: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  reasoningEfforts?: readonly string[];
}

const CODEX_REASONING_EFFORT_LEVELS: Readonly<Record<string, ThinkingLevel>> = {
  none: 'off',
  minimal: 'low',
};

function codexAccountThinkingLevels(
  efforts: readonly string[] | undefined,
): ThinkingLevel[] | undefined {
  if (!efforts) return undefined;
  const mapped = new Set<ThinkingLevel>();
  for (const effort of efforts) {
    const level = CODEX_REASONING_EFFORT_LEVELS[effort] ?? effort;
    if (isThinkingLevel(level)) mapped.add(level);
  }
  const levels = THINKING_LEVELS.filter((level) => mapped.has(level));
  return levels.length > 0 ? levels : undefined;
}

function releaseCodexAccountModels(owned: ReadonlySet<string>): void {
  for (let i = CODEX_ACCOUNT_MODELS.length - 1; i >= 0; i--) {
    if (owned.has(CODEX_ACCOUNT_MODELS[i])) CODEX_ACCOUNT_MODELS.splice(i, 1);
  }
}

function removeCodexAccountModelMetadata(): void {
  for (const id of CODEX_ACCOUNT_MODELS) {
    delete _displayNames[id];
    delete _supportedThinkingLevels[id];
  }
  CODEX_ACCOUNT_MODELS.length = 0;
}

export function setCodexAccountModels(
  entries: readonly CodexAccountModelListEntry[],
): void {
  removeCodexAccountModelMetadata();
  rebuildAllModels();
  const configuredElsewhere = new Set(
    [..._pickerNativeCatalog.claude, ..._pickerNativeCatalog.gateway].map(
      (entry) => entry.id,
    ),
  );
  const ordered = [
    ...entries.filter((entry) => entry.isDefault === true),
    ...entries.filter((entry) => entry.isDefault !== true),
  ];
  for (const entry of ordered) {
    if (entry.hidden === true) continue;
    const id = entry.model || entry.id;
    if (!id || CODEX_ACCOUNT_MODELS.includes(id)) continue;
    if (
      _configuredCodexCatalogIds.has(entry.id) ||
      _configuredCodexCatalogIds.has(entry.model) ||
      configuredElsewhere.has(entry.id) ||
      configuredElsewhere.has(entry.model) ||
      resolveKnownModel(entry.id) !== undefined ||
      resolveKnownModel(entry.model) !== undefined
    ) {
      continue;
    }
    CODEX_ACCOUNT_MODELS.push(id);
    _displayNames[id] = entry.displayName ?? id;
    const levels = codexAccountThinkingLevels(entry.reasoningEfforts);
    if (levels) _supportedThinkingLevels[id] = levels;
  }
  rebuildAllModels();
}

export function clearCodexAccountModels(): void {
  if (CODEX_ACCOUNT_MODELS.length === 0) return;
  removeCodexAccountModelMetadata();
  rebuildAllModels();
}

export { isAgentModel };

export function resolveAgentModelDefinition(
  model: string,
): AgentModelRegistryEntry | null {
  return lookupAgentModelEntry(model) ?? null;
}

export function isInheritingAgentModel(model: string): boolean {
  const agent = _agentModels[model];
  return agent !== undefined && isAgentDefaultBaseModel(agent.baseModel);
}

export function resolveRuntimeModel(model: string): ChatModel | undefined {
  const agent = lookupAgentModelEntry(model);
  if (agent) {
    return agent.baseModel;
  }
  return resolveKnownModel(model);
}

export function isBaseModelSelectableForAgent(model: string): boolean {
  if (isAgentModel(model)) {
    return false;
  }
  const resolved = resolveModelAlias(model);
  return (
    CLAUDE_MODELS.includes(resolved) ||
    CODEX_MODELS.includes(resolved) ||
    isCursorModel(resolved) ||
    isCopilotModel(resolved) ||
    isOpenCodeModel(resolved) ||
    AI_GATEWAY_MODELS.includes(resolved) ||
    OLLAMA_MODELS.includes(resolved)
  );
}

export function isSelectableAgentOverrideModel(model: string): boolean {
  if (isAgentModel(model)) {
    return false;
  }
  const resolved = resolveModelAlias(model);
  return (
    CLAUDE_MODELS.includes(resolved) ||
    CODEX_MODELS.includes(resolved) ||
    CODEX_ACCOUNT_MODELS.includes(resolved) ||
    ANTIGRAVITY_MODELS.includes(resolved) ||
    (isCursorModel(resolved) &&
      (!hasDiscoveredAccountModelCatalog('cursor') ||
        CURSOR_MODELS.includes(resolved))) ||
    (isCopilotModel(resolved) &&
      (!hasDiscoveredAccountModelCatalog('copilot') ||
        COPILOT_MODELS.includes(resolved))) ||
    (isOpenCodeModel(resolved) &&
      (!hasDiscoveredAccountModelCatalog('opencode') ||
        OPENCODE_MODELS.includes(resolved))) ||
    AI_GATEWAY_MODELS.includes(resolved) ||
    OLLAMA_MODELS.includes(resolved)
  );
}

export function getAgentModelAvailability(model: string): {
  available: boolean;
  reason?: string;
} {
  const agent = lookupAgentModelEntry(model);
  if (!agent) {
    return { available: false, reason: 'not_found' };
  }
  return agent.available
    ? { available: true }
    : { available: false, reason: agent.unavailableReason };
}

export function initAgentModels(entries: AgentModelRegistryEntry[]): void {
  for (const id of Object.keys(_agentModels)) {
    delete _agentModels[id];
  }
  AGENT_MODELS.length = 0;

  for (const entry of entries) {
    if (
      !entry ||
      typeof entry.id !== 'string' ||
      !entry.id.startsWith(AGENT_MODEL_PREFIX)
    ) {
      continue;
    }
    if (typeof entry.baseModel !== 'string' || entry.baseModel.length === 0) {
      continue;
    }
    if (isAgentModel(entry.baseModel)) {
      continue;
    }

    const available =
      isAgentDefaultBaseModel(entry.baseModel) ||
      isBaseModelSelectableForAgent(entry.baseModel);
    const normalized: AgentModelRegistryEntry = {
      id: entry.id,
      name: entry.name,
      baseModel: entry.baseModel,
      instructions: entry.instructions,
      pluginSelections: entry.pluginSelections,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      available,
      ...(available
        ? {}
        : { unavailableReason: 'base_model_unavailable' as const }),
    };
    _agentModels[entry.id] = normalized;
    AGENT_MODELS.push(entry.id);
  }

  rebuildAllModels();
}
