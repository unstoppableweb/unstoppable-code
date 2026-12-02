import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import type {
  ModelDefaultsByProvider,
  PreferencesData,
  ProviderModelSelection,
} from '@canopy/protocol/preferences';
import { preferencesNormalizationEnvironment } from './normalization-environment';

/**
 * The Default Bot model (BOTS-03): what a new Bot chat starts on when it
 * names no model. Stored in `defaultBotProvider` / `defaultBotModelByProvider`
 * with the chat default's shape, and read only while the `bots` Labs
 * experiment is on (decision N1); with it off the Orchestrator keeps
 * `appAdvisorModel` and `appAdvisorThinkingLevel`. It is the person's own
 * setting (BOTS-26): it inherits the Orchestrator's choice once and a later
 * Orchestrator change never reaches it.
 */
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

/**
 * Put an Orchestrator model choice in the Bot map: a gateway model in the
 * `aiCredits` entry, any other model in its provider's entry (and `aiCredits`
 * cleared, so a non-null `aiCredits` always means a chosen gateway model).
 * Returns the provider to prefer, or undefined while the model catalog cannot
 * name the model's provider (a cold registry or a removed model).
 */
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

/**
 * The one-time seed: a copy of the chat defaults with the Orchestrator's
 * `appAdvisorModel` and `appAdvisorThinkingLevel` placed in it. `null` means
 * write nothing: the keys are already seeded (a later change, the person's
 * or the mirror's, always survives), or the catalog cannot name the model's
 * provider yet, so the seed waits rather than file the model wrongly.
 */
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

/**
 * The patch that makes `selection` the Default Bot model (Settings › Models,
 * or the Orchestrator settings with Bots on). An unseeded map starts from
 * what the seed would write, so the Orchestrator's entry is kept beside the
 * choice and the seed then has nothing left to do. `null` means write
 * nothing: the catalog cannot name the model's provider.
 */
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

/**
 * The model and thinking level new Bot chats start on, as the settings show
 * it: the seeded selection, or until the seed runs the Orchestrator's
 * choice, which is what the seed will write.
 */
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

/**
 * The seeded Default Bot selection: the chosen gateway model when there is
 * one, otherwise the preferred provider's entry, falling back to Claude's.
 */
export function readSeededDefaultBotSelection(
  preferences: DefaultBotModelKeys,
): ProviderModelSelection | undefined {
  const map = preferences.defaultBotModelByProvider;
  if (map === undefined) return undefined;
  if (map.aiCredits) return map.aiCredits;
  return map[preferences.defaultBotProvider ?? 'claude'] ?? map.claude;
}
