import { AGENT_MODEL_PREFIX } from '@canopy/protocol/agents';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type {
  ModelDefaultsByProvider,
  ModelFallbackRow,
  ModelFallbackStatus,
  ModelPreferenceFallback,
  ModelSourceHydration,
  PreferencesModelFacts,
  TaskModelChoices,
} from '@canopy/protocol/preferences';
import type { DomainPreferencesData } from '../domain-preferences';
import { readDefaultBotModel } from './default-bot-model';
import { DEFAULT_PREFERENCES } from './defaults';
import { TASK_MODEL_CHOICE_KEYS } from './task-model-choices';

/**
 * Never replaced, so never listed: a handoff keeps its stored model in both
 * views and offers "Use {Default} this time" when it fails (CAN-8112), and
 * local memory skips with a reason.
 */
const NOT_REPLACED_MODEL_KEYS: ReadonlySet<string> = new Set([
  'handoffSummaryModel',
  'localMemoryModel',
]);

function rowOfTaskChoice(
  choice: keyof TaskModelChoices,
): ModelFallbackRow | null {
  return choice === 'memory' ? null : choice;
}

type FlatModelKey = (typeof TASK_MODEL_CHOICE_KEYS)[number][1][number]['model'];

const FLAT_MODEL_KEYS: readonly {
  readonly key: FlatModelKey | 'pipelineAdvisorModel';
  readonly row: ModelFallbackRow;
}[] = [
  ...TASK_MODEL_CHOICE_KEYS.flatMap(([choice, pairs]) => {
    const row = rowOfTaskChoice(choice);
    if (row === null) return [];
    return pairs
      .filter((pair) => !NOT_REPLACED_MODEL_KEYS.has(pair.model))
      .map((pair) => ({ key: pair.model, row }));
  }),
  { key: 'pipelineAdvisorModel', row: 'workflowMonitor' },
];

/** The slots the domain normalizer keeps; the chat map mirrors these. */
const DEFAULT_MODEL_SLOTS: readonly (keyof ModelDefaultsByProvider)[] = [
  'claude',
  'codex',
  'ollama',
  'antigravity',
  'aiCredits',
];

function statusOf(
  model: ChatModel,
  slot: keyof ModelDefaultsByProvider | null,
  facts: PreferencesModelFacts,
  hydration: ModelSourceHydration,
): ModelFallbackStatus {
  if (facts.status(model) === 'unknown') return 'checking';
  if (model.startsWith(AGENT_MODEL_PREFIX)) {
    return hydration.agentModels ? 'unavailable' : 'checking';
  }
  if (facts.isOllamaModel(model)) {
    return hydration.ollama || !facts.ollamaEnabled()
      ? 'unavailable'
      : 'checking';
  }
  if (slot === 'aiCredits') {
    return hydration.gatewayCatalog ? 'unavailable' : 'checking';
  }
  // The gateway catalog also delivers Claude and Codex models, so a model the
  // registry does not know yet may arrive with it.
  const sourceLoaded =
    facts.resolveKnownModel(model) === undefined
      ? hydration.modelRegistry && hydration.gatewayCatalog
      : hydration.modelRegistry;
  return sourceLoaded ? 'unavailable' : 'checking';
}

function slotModel(
  byProvider: ModelDefaultsByProvider,
  slot: keyof ModelDefaultsByProvider,
): ChatModel | null {
  return byProvider[slot]?.model ?? null;
}

function defaultModelFallbacks(
  stored: DomainPreferencesData,
  runtime: DomainPreferencesData,
  facts: PreferencesModelFacts,
  hydration: ModelSourceHydration,
): ModelPreferenceFallback[] {
  const fallbacks: ModelPreferenceFallback[] = [];
  const storedProvider = stored.defaultWorktreeProvider;
  const inUseProvider = runtime.defaultWorktreeProvider;
  const storedDefault = slotModel(
    stored.defaultWorktreeModelByProvider,
    storedProvider,
  );
  // The built-in Claude default never switches, so a switch is a choice.
  if (storedProvider !== inUseProvider && storedDefault !== null) {
    fallbacks.push({
      key: 'defaultWorktreeProvider',
      row: 'defaultModel',
      storedModel: storedDefault,
      inUseModel: slotModel(
        runtime.defaultWorktreeModelByProvider,
        inUseProvider,
      ),
      status: statusOf(storedDefault, storedProvider, facts, hydration),
    });
  }
  for (const slot of DEFAULT_MODEL_SLOTS) {
    const storedModel = slotModel(stored.defaultWorktreeModelByProvider, slot);
    if (
      storedModel === null ||
      storedModel ===
        slotModel(DEFAULT_PREFERENCES.defaultWorktreeModelByProvider, slot)
    ) {
      continue;
    }
    const inUseModel = slotModel(runtime.defaultWorktreeModelByProvider, slot);
    if (inUseModel === storedModel) continue;
    fallbacks.push({
      key: `defaultWorktreeModelByProvider.${slot}`,
      row: 'defaultModel',
      storedModel,
      inUseModel,
      status: statusOf(storedModel, slot, facts, hydration),
    });
  }
  return fallbacks;
}

/**
 * The Default Bot model new Bot chats start on (BOTS-26), when the in-use
 * view starts them on another. Until it is seeded that is the Orchestrator's
 * model, listed only when a person chose it, as the Orchestrator row is. The
 * shipped Orchestrator model is not a choice anyone made.
 */
function defaultBotModelFallback(
  stored: DomainPreferencesData,
  runtime: DomainPreferencesData,
  facts: PreferencesModelFacts,
  hydration: ModelSourceHydration,
): ModelPreferenceFallback | null {
  if (
    stored.defaultBotModelByProvider === undefined &&
    !isChosenFlatModel(stored, 'appAdvisorModel')
  )
    return null;
  const storedModel = readDefaultBotModel(stored).model;
  if (storedModel === DEFAULT_PREFERENCES.appAdvisorModel) return null;
  const inUseModel = readDefaultBotModel(runtime).model;
  if (inUseModel === storedModel) return null;
  const slot = stored.defaultBotModelByProvider?.aiCredits ? 'aiCredits' : null;
  return {
    key: 'defaultBotModelByProvider',
    row: 'defaultBot',
    storedModel,
    inUseModel,
    status: statusOf(storedModel, slot, facts, hydration),
  };
}

/** Whether the stored value of a flat key is the person's own choice. */
function isChosenFlatModel(
  stored: DomainPreferencesData,
  key: FlatModelKey | 'pipelineAdvisorModel',
): boolean {
  // Automatic chat titles follow a provider-aware default, which differs
  // from the stored built-in one without anyone choosing it.
  if (key === 'summaryModel') return stored.summaryModelSetByUser === true;
  return stored[key] !== DEFAULT_PREFERENCES[key];
}

/**
 * The saved model choices this computer replaces in the in-use (runtime)
 * preferences, from the stored and in-use views of the same document. Lists
 * only choices a person made, never a built-in default the runtime swaps.
 * A replacement whose model source has not answered yet is `checking`, since
 * the model may still appear (KB #5307: claim only what the client knows).
 */
export function modelPreferenceFallbacks(
  stored: DomainPreferencesData,
  runtime: DomainPreferencesData,
  facts: PreferencesModelFacts,
  hydration: ModelSourceHydration,
): ModelPreferenceFallback[] {
  const fallbacks = defaultModelFallbacks(stored, runtime, facts, hydration);
  const defaultBot = defaultBotModelFallback(stored, runtime, facts, hydration);
  if (defaultBot) fallbacks.push(defaultBot);
  for (const { key, row } of FLAT_MODEL_KEYS) {
    const storedModel = stored[key];
    if (storedModel === runtime[key] || !isChosenFlatModel(stored, key)) {
      continue;
    }
    fallbacks.push({
      key,
      row,
      storedModel,
      inUseModel: runtime[key],
      status: statusOf(storedModel, null, facts, hydration),
    });
  }
  return fallbacks;
}
