import {
  getModelSource,
  getProviderForModel,
  resolveKnownModel,
  type ModelDefaultsByProvider,
  type PreferencesData,
  type ProviderModelSelection,
} from '@canopy/desktop-shared/types';

/**
 * The Default Bot model (BOTS-26) as Settings › Models and the Orchestrator
 * settings show and save it, with the `bots` Labs experiment on. This is the
 * renderer's copy of `defaultBotChoicePatch` and `readDefaultBotModel` in
 * `packages/core-runtime/src/node/preferences/domain/default-bot-model.ts`,
 * over the same catalog facts; keep the two in step.
 */

type DefaultBotModelKeys = Pick<
  PreferencesData,
  'defaultBotProvider' | 'defaultBotModelByProvider'
>;

/**
 * The model and thinking level new Bot chats start on: the stored Default
 * Bot model, or until main seeds it the Orchestrator's choice, which is what
 * the seed will write.
 */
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

/**
 * Files `selection` in `map`: a gateway model in the `aiCredits` entry, any
 * other model in its provider's entry with `aiCredits` cleared. Returns false
 * when the catalog cannot name the model's provider.
 */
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

/**
 * The patch that makes `selection` the Default Bot model, from the stored
 * preferences. An unseeded map starts as the seed would (the chat defaults
 * with the Orchestrator's choice filed), so that entry is kept and the seed
 * has nothing left to do. Null: write nothing, the catalog cannot name the
 * model's provider.
 */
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
