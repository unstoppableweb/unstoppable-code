import type {
  PreferencesModelFacts,
  PreferencesModelHarness,
} from '@canopy/protocol/preferences';
import { toShortcutPlatform } from '@canopy/protocol/shortcuts';
import {
  clampModelThinkingLevel,
  providerFallbackThinkingLevels,
  type ThinkingLevel,
} from '@canopy/protocol/thinking';
import { DAEMON_PREFERENCE_MODEL_PINS } from './preference-model-pins.generated';

export interface DaemonPreferenceModelPin {
  readonly id: string;
  readonly label: string;
  readonly harness: 'claude' | 'codex';
  readonly thinkingLevels?: readonly ThinkingLevel[];
  readonly gatewayRoutable: boolean;
  readonly gatewayId?: string;
  readonly description?: string;
  readonly contextWindow?: number;
}

export interface DaemonPreferenceModelPins {
  readonly models: readonly DaemonPreferenceModelPin[];
  readonly aliases: Readonly<Record<string, string>>;
}

const OLLAMA_MODEL_PREFIX = 'ollama-';
const DEFAULT_OLLAMA_HARNESS: PreferencesModelHarness = 'codex';

export function isOllamaModel(model: string): boolean {
  return model.startsWith(OLLAMA_MODEL_PREFIX);
}

export function ollamaModelName(model: string): string {
  return isOllamaModel(model) ? model.slice(OLLAMA_MODEL_PREFIX.length) : model;
}

export interface DaemonPreferenceModelFactsOptions {
  readonly pins?: DaemonPreferenceModelPins;
  readonly platform: string;
  readonly ollamaEnabled?: boolean;
}

export function createDaemonPreferenceModelFacts(
  options: DaemonPreferenceModelFactsOptions,
): PreferencesModelFacts {
  const pins = options.pins ?? DAEMON_PREFERENCE_MODEL_PINS;
  const byId = new Map(pins.models.map((pin) => [pin.id, pin]));
  const aliases = new Map(Object.entries(pins.aliases));
  const shortcutPlatform = toShortcutPlatform(options.platform);
  const ollamaEnabled = options.ollamaEnabled ?? true;
  const alias = (model: string): string => aliases.get(model) ?? model;
  const pinOf = (model: string): DaemonPreferenceModelPin | undefined =>
    byId.get(alias(model));
  return {
    status: (model) => (pinOf(model) ? 'available' : 'unknown'),
    resolveModelAlias: alias,
    resolveKnownModel: (model) => pinOf(model)?.id,
    executionHarness: (model) =>
      pinOf(model)?.harness ??
      (isOllamaModel(alias(model)) ? DEFAULT_OLLAMA_HARNESS : undefined),
    modelSource: (model) => {
      const pin = pinOf(model);
      if (pin)
        return pin.harness === 'claude' ? 'claude-managed' : 'codex-managed';
      return isOllamaModel(alias(model)) ? 'ollama' : undefined;
    },
    provider: (model) =>
      pinOf(model)?.harness ??
      (isOllamaModel(alias(model)) ? 'ollama' : undefined),
    isOllamaModel,
    clampThinkingLevel: (level, model) => {
      const supported = pinOf(model)?.thinkingLevels;
      return supported ? clampModelThinkingLevel(level, supported) : level;
    },
    isGatewayRoutable: (model) => pinOf(model)?.gatewayRoutable === true,
    isNativePreferenceOption: (model) => byId.has(model),
    ollamaEnabled: () => ollamaEnabled,
    shortcutPlatform: () => shortcutPlatform,
  };
}

export function createDaemonPreferenceThinkingLevels(
  pins: DaemonPreferenceModelPins = DAEMON_PREFERENCE_MODEL_PINS,
): (model: string) => readonly ThinkingLevel[] {
  const byId = new Map(pins.models.map((pin) => [pin.id, pin]));
  const aliases = new Map(Object.entries(pins.aliases));
  return (model: string): readonly ThinkingLevel[] => {
    const resolved = aliases.get(model) ?? model;
    const pin = byId.get(resolved);
    if (!pin) return providerFallbackThinkingLevels(undefined);
    return pin.thinkingLevels ?? providerFallbackThinkingLevels(pin.harness);
  };
}

export function daemonModelPin(
  model: string,
): DaemonPreferenceModelPin | undefined {
  const { aliases, models } = DAEMON_PREFERENCE_MODEL_PINS;
  const id = Object.prototype.hasOwnProperty.call(aliases, model)
    ? aliases[model]
    : model;
  return models.find((pin) => pin.id === id);
}

export function daemonModelContextWindow(model: string): number | undefined {
  return daemonModelPin(model)?.contextWindow;
}

export function daemonPinnedThinkingLevels(
  model: string,
): readonly ThinkingLevel[] | undefined {
  return daemonModelPin(model)?.thinkingLevels;
}
