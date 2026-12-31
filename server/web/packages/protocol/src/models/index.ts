import { resolveModelSelectionMetadata } from './selection-metadata';
export * from './selection-metadata';

import type { AiGatewayHarness } from '../ai-gateway-models';

import {
  THINKING_UI_LEVELS,
  type ThinkingLevel,
  type ThinkingUiLevel,
} from '../thinking/index';

export * from './agent-selection';
import type { AgentCatalogSelection } from './agent-selection';
export * from './cloud-model-catalog';
export * from './guest-model-access';
export * from './default-model-lane';
export * from './model-library-access';
export * from './model-id';
export * from './read-model-catalog';

export type AgentExecutionHarness =
  | AiGatewayHarness
  | 'cursor'
  | 'opencode'
  | 'copilot'
  | 'antigravity';

export type ModelCatalogProvider =
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'cursor'
  | 'opencode'
  | 'copilot'
  | 'antigravity'
  | 'unknown';

export type ModelCatalogSource =
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'cursor'
  | 'opencode'
  | 'copilot'
  | 'antigravity'
  | 'ai-gateway';

export const MODEL_CATALOG_PROVIDERS: readonly ModelCatalogProvider[] = [
  'claude',
  'codex',
  'ollama',
];

export type ModelCatalogOptionKind = 'model' | 'agent';

export type ModelCatalogThinkingLevel = ThinkingUiLevel;

export const MODEL_CATALOG_THINKING_LEVELS: readonly ModelCatalogThinkingLevel[] =
  THINKING_UI_LEVELS;

export interface ModelCatalogHarnessChoice {
  harness: AgentExecutionHarness;
  provider: ModelCatalogProvider;
  supportedThinkingLevels?: readonly ThinkingLevel[];
  contextWindow?: number;
  supportsImages?: boolean;
  supportsFastMode?: boolean;
  funding?: 'ai-credits' | 'org-gateway';
}

export interface ModelCatalogOption {
  id: string;
  aliases?: readonly string[];
  canonicalModelId?: string;
  label: string;
  description?: string;
  showMoreOnly?: boolean;
  provider: ModelCatalogProvider;
  source?: ModelCatalogSource;
  harness?: AgentExecutionHarness;
  harnessChoices?: readonly ModelCatalogHarnessChoice[];
  codexPersistentAvailable?: boolean;
  supportsImages?: boolean;
  funding?: 'ai-credits' | 'org-gateway' | 'provider-key';
  gatewayPresetId?: string;
  aiGatewayId?: string;
  defaultAiGateway?: boolean;
  supportsFastMode?: boolean;
  kind: ModelCatalogOptionKind;
  agentSelection?: AgentCatalogSelection;
  available: boolean;
  libraryEligibility?: 'available' | 'locked';
  isDefault?: boolean;
  supportedThinkingLevels?: readonly ThinkingLevel[];
  family?: string;
  familyLabel?: string;
  vendor?: string;
  contextWindow?: number;
  sortOrder?: number;
  unavailableReason?: 'base_model_unavailable';
  thinkingLevels?: ModelCatalogThinkingLevel[];
  extraChargeOnly?: boolean;
  extraChargeMessage?: string;
}

export type ModelCatalog = ModelCatalogOption[];

export function resolveModelCatalogHarnessChoice(
  option: ModelCatalogOption,
  harness: string | undefined,
): ModelCatalogOption {
  const choice = harness
    ? option.harnessChoices?.find((item) => item.harness === harness)
    : undefined;
  if (!choice) return option;
  return {
    ...option,
    provider: option.provider === 'ollama' ? option.provider : choice.provider,
    harness: choice.harness,
    ...(choice.funding ? { funding: choice.funding } : {}),
    ...(choice.supportedThinkingLevels !== undefined
      ? { supportedThinkingLevels: choice.supportedThinkingLevels }
      : {}),
    ...(choice.contextWindow !== undefined
      ? { contextWindow: choice.contextWindow }
      : {}),
    ...(choice.supportsImages !== undefined
      ? { supportsImages: choice.supportsImages }
      : {}),
    ...(choice.supportsFastMode !== undefined
      ? { supportsFastMode: choice.supportsFastMode }
      : {}),
  };
}

export function resolveModelCatalogThinkingLevels(
  catalog: ModelCatalog | undefined,
  modelId: string | undefined,
  providerHint: string | undefined,
): readonly ThinkingLevel[] {
  return resolveModelSelectionMetadata({
    catalog,
    selection: modelId,
    executionHarness: providerHint,
    providerHint,
  }).thinkingLevels;
}

export function clampThinkingLevelToSupported(
  level: ModelCatalogThinkingLevel,
  supported: readonly ModelCatalogThinkingLevel[],
): ModelCatalogThinkingLevel {
  if (supported.includes(level)) {
    return level;
  }
  const ceiling = MODEL_CATALOG_THINKING_LEVELS.indexOf(level);
  for (let i = ceiling - 1; i >= 0; i -= 1) {
    const candidate = MODEL_CATALOG_THINKING_LEVELS[i];
    if (candidate && supported.includes(candidate)) {
      return candidate;
    }
  }
  return (
    MODEL_CATALOG_THINKING_LEVELS.find((candidate) =>
      supported.includes(candidate),
    ) ?? 'off'
  );
}

export function advanceThinkingLevelIn(
  current: ModelCatalogThinkingLevel,
  supported: readonly ModelCatalogThinkingLevel[],
): ModelCatalogThinkingLevel {
  if (supported.length === 0) {
    return 'off';
  }
  const ordered = MODEL_CATALOG_THINKING_LEVELS.filter((level) =>
    supported.includes(level),
  );
  const from = clampThinkingLevelToSupported(current, ordered);
  const index = ordered.indexOf(from);
  return ordered[(index + 1) % ordered.length] ?? 'off';
}

const MODEL_VENDOR_LABELS: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic',
  claude: 'Anthropic',
  openai: 'OpenAI',
  codex: 'OpenAI',
  ollama: 'Ollama',
  deepseek: 'DeepSeek',
  moonshotai: 'Moonshot AI',
  zai: 'Z.ai',
  minimax: 'MiniMax',
  google: 'Google',
  meta: 'Meta',
  mistral: 'Mistral',
  xai: 'xAI',
  qwen: 'Qwen',
};

export function getModelVendorLabel(vendor: string): string {
  const normalized = vendor.trim().toLowerCase();
  if (!normalized) return 'Other';
  const known = Object.prototype.hasOwnProperty.call(
    MODEL_VENDOR_LABELS,
    normalized,
  )
    ? MODEL_VENDOR_LABELS[normalized]
    : undefined;
  if (known) return known;
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

export function formatModelContextWindow(
  tokens: number | undefined,
): string | undefined {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) {
    return undefined;
  }
  const format = (value: number, unit: string): string => {
    const rounded = Math.round(value * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}${unit}`;
  };
  if (tokens >= 1_000_000) return format(tokens / 1_000_000, 'M');
  if (tokens >= 1_000) return format(tokens / 1_000, 'K');
  return String(Math.round(tokens));
}

export function getModelCatalogProviderLabel(
  provider: ModelCatalogProvider,
): string {
  switch (provider) {
    case 'claude':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 'ollama':
      return 'Ollama';
    case 'cursor':
      return 'Cursor';
    case 'opencode':
      return 'OpenCode';
    case 'copilot':
      return 'GitHub Copilot';
    case 'antigravity':
      return 'Antigravity';
    case 'unknown':
      return 'Model';
  }
}
export * from './provider-setup';
