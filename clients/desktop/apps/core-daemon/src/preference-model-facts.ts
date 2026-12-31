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

/*
 * The daemon's preference model facts (CAN-8106, CAN-5722 D2a, plan option
 * b″): a pure adapter over the package pins, until the daemon discovers
 * models itself (CAN-6995). The live registry stays in Electron main, so
 * anything the pins don't list (Ollama, Cursor, gateway-only, agents, a pin
 * behind a feature flag) answers `unknown`, and merge keeps a changed choice
 * of it as sent (T35). No pin answers `unavailable`: the daemon cannot see
 * sign-in or subscription state, so it never substitutes a choice.
 */

export interface DaemonPreferenceModelPin {
  readonly id: string;
  readonly harness: 'claude' | 'codex';
  readonly thinkingLevels?: readonly ThinkingLevel[];
  /** The pin names an AI Gateway route. */
  readonly gatewayRoutable: boolean;
}

/** The package pins, as `scripts/generate-daemon-preference-model-pins.ts` writes them. */
export interface DaemonPreferenceModelPins {
  readonly models: readonly DaemonPreferenceModelPin[];
  readonly aliases: Readonly<Record<string, string>>;
}

/** As execution-engine `OLLAMA_MODEL_PREFIX` and `DEFAULT_OLLAMA_HARNESS`. */
const OLLAMA_MODEL_PREFIX = 'ollama-';
const DEFAULT_OLLAMA_HARNESS: PreferencesModelHarness = 'codex';

export function isOllamaModel(model: string): boolean {
  return model.startsWith(OLLAMA_MODEL_PREFIX);
}

export interface DaemonPreferenceModelFactsOptions {
  readonly pins?: DaemonPreferenceModelPins;
  /** The host platform the saved focus shortcut is validated for. */
  readonly platform: string;
  /** Electron's `__CANOPY_OLLAMA_ENABLED__` default; the pins list no Ollama model. */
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
    // The pins hold only Claude and Codex models; no Ollama model is known.
    isNativePreferenceOption: (model) => byId.has(model),
    ollamaEnabled: () => ollamaEnabled,
    shortcutPlatform: () => shortcutPlatform,
  };
}

/**
 * The thinking levels offered for a pinned model id (or alias), matching the
 * daemon's static model pins (CAN-9905).
 */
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
