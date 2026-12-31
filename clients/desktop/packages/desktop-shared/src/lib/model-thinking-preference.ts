import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import {
  CLAUDE_MODELS,
  CODEX_MODELS,
  OLLAMA_MODELS,
  clampThinkingLevelForModel,
  getEffectiveSupportedThinkingLevelsForModel,
  getProviderForModel,
  normalizeThinkingForProvider,
  requireProviderForModel,
} from '../types';

export function isNativeModelPreferenceOption(
  model: string,
  includeOllama: boolean,
): boolean {
  return (
    CLAUDE_MODELS.includes(model) ||
    CODEX_MODELS.includes(model) ||
    (includeOllama && OLLAMA_MODELS.includes(model))
  );
}

export function getModelPreferenceThinkingLevels(
  model: string,
): readonly StandardThinkingLevel[] {
  const provider = getProviderForModel(model) ?? 'claude';
  return getEffectiveSupportedThinkingLevelsForModel(
    model,
    false,
    provider,
  ).filter((level) => level !== 'persistent');
}

export function thinkingLevelForChosenModel(
  model: string,
  savedThinkingLevel: StandardThinkingLevel,
): StandardThinkingLevel {
  const provider = requireProviderForModel(model);
  return getEffectiveSupportedThinkingLevelsForModel(model, false, provider)
    .length === 0
    ? savedThinkingLevel
    : clampThinkingLevelForModel(
        normalizeThinkingForProvider(savedThinkingLevel, provider),
        model,
        provider,
      );
}
