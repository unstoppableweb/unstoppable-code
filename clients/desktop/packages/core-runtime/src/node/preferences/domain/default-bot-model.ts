import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import type {
  ModelDefaultsByProvider,
  PreferencesData,
  ProviderModelSelection,
} from '@canopy/protocol/preferences';
import { preferencesNormalizationEnvironment } from './normalization-environment';

type DefaultBotModelKeys = Pick<
  PreferencesData,
  'defaultBotProvider' | 'defaultBotModelByProvider'
>;

type DefaultBotModelSource = Pick<
  PreferencesData,
  | 'appAdvisorModel'
  | 'appAdvisorThinkingLevel'
  | 'defaultChatModelByProvider'
  | 'defaultBotModelByProvider'
>;

function placeDefaultBotChoice(
  map: ModelDefaultsByProvider,
  selection: ProviderModelSelection,
): AgentProviderType | undefined {
  const facts = preferencesNormalizationEnvironment();
  const model = facts.resolveKnownModel(selection.model);
  const provider = model === undefined ? undefined : facts.provider(model);
  if (model === undefined || provider === undefined) return undefined;
  const placed = { model, thinkingLevel: selection.thinkingLevel };
  if (facts.modelSource(model) === 'ai-gateway') {
    map.aiCredits = placed;
    return provider;
  }
  map.aiCredits = null;
  map[provider] = placed;
  return provider;
}

export function seedDefaultBotModelPreferences(
  preferences: DefaultBotModelSource,
): DefaultBotModelKeys | null {
  if (preferences.defaultBotModelByProvider !== undefined) return null;
  const map = structuredClone(preferences.defaultChatModelByProvider);
  const provider = placeDefaultBotChoice(map, {
    model: preferences.appAdvisorModel,
    thinkingLevel: preferences.appAdvisorThinkingLevel,
  });
  if (provider === undefined) return null;
  return { defaultBotProvider: provider, defaultBotModelByProvider: map };
}

export function defaultBotChoicePatch(
  preferences: DefaultBotModelSource &
    Pick<PreferencesData, 'defaultBotProvider'>,
  selection: ProviderModelSelection,
): DefaultBotModelKeys | null {
  const map = structuredClone(
    preferences.defaultBotModelByProvider ??
      seedDefaultBotModelPreferences(preferences)?.defaultBotModelByProvider ??
      preferences.defaultChatModelByProvider,
  );
  const provider = placeDefaultBotChoice(map, selection);
  if (provider === undefined) return null;
  return { defaultBotProvider: provider, defaultBotModelByProvider: map };
}

export function readDefaultBotModel(
  preferences: DefaultBotModelSource &
    Pick<PreferencesData, 'defaultBotProvider'>,
): ProviderModelSelection {
  return (
    readSeededDefaultBotSelection(preferences) ?? {
      model: preferences.appAdvisorModel,
      thinkingLevel: preferences.appAdvisorThinkingLevel,
    }
  );
}

export function readSeededDefaultBotSelection(
  preferences: DefaultBotModelKeys,
): ProviderModelSelection | undefined {
  const map = preferences.defaultBotModelByProvider;
  if (map === undefined) return undefined;
  if (map.aiCredits) return map.aiCredits;
  return map[preferences.defaultBotProvider ?? 'claude'] ?? map.claude;
}
