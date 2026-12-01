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
 * `appAdvisorModel` and `appAdvisorThinkingLevel`.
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
 * Until Bots get their own Default Bot model setting (BOTS-26), the
 * Orchestrator's model is the only way to change it: once seeded, a save
 * that changes the effective `appAdvisorModel` or `appAdvisorThinkingLevel`
 * is mirrored into the Bot map. Those keys are projected from
 * `taskModels.orchestrator`, so this compares the projected values, whatever
 * key the save named (the Models tab writes `taskModels`; "Same as default"
 * follows the default model). An unseeded map stays unseeded (the seed reads
 * the saved value later).
 */
export function mirrorOrchestratorChoiceIntoDefaultBot(
  existing: DefaultBotModelSource,
  normalized: DefaultBotModelSource & DefaultBotModelKeys,
): void {
  const map = normalized.defaultBotModelByProvider;
  if (existing.defaultBotModelByProvider === undefined || map === undefined)
    return;
  if (
    normalized.appAdvisorModel === existing.appAdvisorModel &&
    normalized.appAdvisorThinkingLevel === existing.appAdvisorThinkingLevel
  )
    return;
  const provider = placeDefaultBotChoice(map, {
    model: normalized.appAdvisorModel,
    thinkingLevel: normalized.appAdvisorThinkingLevel,
  });
  if (provider !== undefined) normalized.defaultBotProvider = provider;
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
