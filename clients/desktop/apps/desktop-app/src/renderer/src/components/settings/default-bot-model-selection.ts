import {
  getModelSource,
  getProviderForModel,
  resolveKnownModel,
  type ModelDefaultsByProvider,
  type PreferencesData,
  type ProviderModelSelection,
} from '@canopy/desktop-shared/types';

type DefaultBotModelKeys = Pick<
  PreferencesData,
  'defaultBotProvider' | 'defaultBotModelByProvider'
>;

export function readDefaultBotModel(
  prefs: DefaultBotModelKeys &
    Pick<PreferencesData, 'appAdvisorModel' | 'appAdvisorThinkingLevel'>,
): ProviderModelSelection {
  const map = prefs.defaultBotModelByProvider;
  const stored = map
    ? (map.aiCredits ?? map[prefs.defaultBotProvider ?? 'claude'] ?? map.claude)
    : undefined;
  return (
    stored ?? {
      model: prefs.appAdvisorModel,
      thinkingLevel: prefs.appAdvisorThinkingLevel,
    }
  );
}

function place(
  map: ModelDefaultsByProvider,
  selection: ProviderModelSelection,
): DefaultBotModelKeys['defaultBotProvider'] | false {
  const model = resolveKnownModel(selection.model);
  const provider = model === undefined ? undefined : getProviderForModel(model);
  if (model === undefined || provider === undefined) return false;
  const placed = { model, thinkingLevel: selection.thinkingLevel };
  if (getModelSource(model) === 'ai-gateway') {
    map.aiCredits = placed;
    return provider;
  }
  map.aiCredits = null;
  map[provider] = placed;
  return provider;
}

export function defaultBotModelPatch(
  stored: PreferencesData,
  selection: ProviderModelSelection,
): DefaultBotModelKeys | null {
  let map = structuredClone(stored.defaultBotModelByProvider);
  if (map === undefined) {
    map = structuredClone(stored.defaultChatModelByProvider);
    place(map, {
      model: stored.appAdvisorModel,
      thinkingLevel: stored.appAdvisorThinkingLevel,
    });
  }
  const provider = place(map, selection);
  if (provider === false) return null;
  return { defaultBotProvider: provider, defaultBotModelByProvider: map };
}
