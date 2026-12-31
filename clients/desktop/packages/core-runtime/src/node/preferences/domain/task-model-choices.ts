import {
  createDefaultTaskModelChoices,
  SAME_AS_DEFAULT_TASK_MODEL,
  type PreferencesData,
  type ProviderModelSelection,
  type TaskModelChoices,
} from '@canopy/protocol/preferences';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import type { DomainPreferencesData } from '../domain-preferences';
import { DEFAULT_PREFERENCES } from './defaults';
import { isRecord } from './field-normalizers';
import {
  isLocalModelChoice,
  normalizePersistableModelSelection,
  normalizeProviderDefaults,
  normalizeThinkingLevel,
} from './model-normalizers';
import { preferencesNormalizationEnvironment } from './normalization-environment';

type ModelKey = {
  [
    K in keyof DomainPreferencesData
  ]-?: DomainPreferencesData[K] extends ChatModel ? K : never;
}[keyof DomainPreferencesData];

type ThinkingKey = {
  [
    K in keyof DomainPreferencesData
  ]-?: DomainPreferencesData[K] extends StandardThinkingLevel ? K : never;
}[keyof DomainPreferencesData];

interface TaskModelKeyPair {
  readonly model: ModelKey;
  readonly thinking: ThinkingKey;
}

export const SMALL_TASK_MODEL_KEYS: readonly TaskModelKeyPair[] = [
  { model: 'summaryModel', thinking: 'summaryThinkingLevel' },
  { model: 'handoffSummaryModel', thinking: 'handoffSummaryThinkingLevel' },
  { model: 'worktreeSummaryModel', thinking: 'worktreeSummaryThinkingLevel' },
  { model: 'planDiagramModel', thinking: 'planDiagramThinkingLevel' },
  { model: 'cronGenerationModel', thinking: 'cronGenerationThinkingLevel' },
  {
    model: 'ifCommandGenerationModel',
    thinking: 'ifCommandGenerationThinkingLevel',
  },
];

const NO_LOCAL_MODEL_KEYS: ReadonlySet<ModelKey> = new Set([
  'cronGenerationModel',
  'ifCommandGenerationModel',
  'codeReviewModel',
]);

export type PerTaskModelChoice = Exclude<keyof TaskModelChoices, 'smallTasks'>;

export const PER_TASK_MODEL_KEYS: Readonly<
  Record<PerTaskModelChoice, readonly TaskModelKeyPair[]>
> = {
  codeReview: [
    { model: 'codeReviewModel', thinking: 'codeReviewThinkingLevel' },
  ],
  gitWriting: [
    { model: 'branchNamingModel', thinking: 'branchNamingThinkingLevel' },
    { model: 'prGenerationModel', thinking: 'prGenerationThinkingLevel' },
    {
      model: 'commitGenerationModel',
      thinking: 'commitGenerationThinkingLevel',
    },
    { model: 'splitPrPlannerModel', thinking: 'splitPrPlannerThinkingLevel' },
  ],
  memory: [{ model: 'localMemoryModel', thinking: 'localMemoryThinkingLevel' }],
  orchestrator: [
    { model: 'appAdvisorModel', thinking: 'appAdvisorThinkingLevel' },
  ],
};

const PER_TASK_MODEL_CHOICES: readonly PerTaskModelChoice[] = [
  'codeReview',
  'gitWriting',
  'memory',
  'orchestrator',
];

export const TASK_MODEL_CHOICE_KEYS: readonly (readonly [
  keyof TaskModelChoices,
  readonly TaskModelKeyPair[],
])[] = [
  ['smallTasks', SMALL_TASK_MODEL_KEYS],
  ...PER_TASK_MODEL_CHOICES.map(
    (choice) => [choice, PER_TASK_MODEL_KEYS[choice]] as const,
  ),
];

function normalizePerTaskChoice(value: unknown): ChatModel | null {
  return value === SAME_AS_DEFAULT_TASK_MODEL
    ? SAME_AS_DEFAULT_TASK_MODEL
    : normalizePersistableModelSelection(value);
}

export function normalizeTaskModelChoices(value: unknown): TaskModelChoices {
  const choices = createDefaultTaskModelChoices();
  if (!isRecord(value)) return choices;
  return {
    smallTasks: normalizePersistableModelSelection(value.smallTasks),
    codeReview: normalizePerTaskChoice(value.codeReview),
    gitWriting: normalizePerTaskChoice(value.gitWriting),
    memory: normalizePerTaskChoice(value.memory),
    orchestrator: normalizePerTaskChoice(value.orchestrator),
  };
}

const GIT_WRITING_MIGRATION_ORDER: readonly ModelKey[] = [
  'commitGenerationModel',
  'prGenerationModel',
  'branchNamingModel',
  'splitPrPlannerModel',
];

function handSetModel(
  data: Record<string, unknown>,
  pair: TaskModelKeyPair,
): ChatModel | null {
  const model = normalizePersistableModelSelection(data[pair.model]);
  const builtInThinking = DEFAULT_PREFERENCES[pair.thinking];
  const thinkingChanged =
    data[pair.thinking] !== undefined &&
    normalizeThinkingLevel(data[pair.thinking], builtInThinking) !==
      builtInThinking;
  if (model !== null && model !== DEFAULT_PREFERENCES[pair.model]) {
    return model;
  }
  return thinkingChanged ? (model ?? DEFAULT_PREFERENCES[pair.model]) : null;
}

function firstLocalModel(
  models: readonly (ChatModel | null)[],
): ChatModel | null {
  const facts = preferencesNormalizationEnvironment();
  return (
    models.find(
      (model): model is ChatModel =>
        model !== null && facts.isOllamaModel(model),
    ) ?? null
  );
}

function migratedSmallTasksModel(
  data: Record<string, unknown>,
): ChatModel | null {
  return firstLocalModel([
    normalizePersistableModelSelection(data.handoffSummaryModel),
    data.summaryModelSetByUser !== false
      ? normalizePersistableModelSelection(data.summaryModel)
      : null,
  ]);
}

function migratedGitWritingModel(
  data: Record<string, unknown>,
): ChatModel | null {
  return firstLocalModel(
    GIT_WRITING_MIGRATION_ORDER.map((key) =>
      normalizePersistableModelSelection(data[key]),
    ),
  );
}

function migratedTaskModelChoices(
  data: Record<string, unknown>,
): TaskModelChoices {
  const memoryModel = normalizePersistableModelSelection(data.localMemoryModel);
  return {
    smallTasks: migratedSmallTasksModel(data),
    codeReview: handSetModel(data, {
      model: 'codeReviewModel',
      thinking: 'codeReviewThinkingLevel',
    }),
    gitWriting: migratedGitWritingModel(data),
    memory:
      data.localMemoryModelSetByUser === true && memoryModel !== null
        ? memoryModel
        : null,
    orchestrator: handSetModel(data, {
      model: 'appAdvisorModel',
      thinking: 'appAdvisorThinkingLevel',
    }),
  };
}

function clampedThinking(
  level: StandardThinkingLevel,
  model: string,
): StandardThinkingLevel {
  const facts = preferencesNormalizationEnvironment();
  return facts.resolveKnownModel(model)
    ? facts.clampThinkingLevel(level, model)
    : level;
}

function defaultModelSelection(
  data: Record<string, unknown>,
): ProviderModelSelection {
  const defaults = normalizeProviderDefaults(data, 'persisted');
  const byProvider = defaults.defaultWorktreeModelByProvider;
  return byProvider[defaults.defaultWorktreeProvider] ?? byProvider.claude;
}

function defaultIsAntigravity(data: Record<string, unknown>): boolean {
  const defaults = normalizeProviderDefaults(data, 'persisted');
  return (
    defaults.defaultWorktreeProvider === 'antigravity' &&
    defaults.defaultWorktreeModelByProvider.antigravity != null
  );
}

function migratedLocalDefault(
  data: Record<string, unknown>,
): Pick<
  PreferencesData,
  'defaultWorktreeProvider' | 'defaultWorktreeModelByProvider'
> | null {
  const defaults = normalizeProviderDefaults(data, 'persisted');
  if (defaults.defaultChatProvider !== 'ollama') return null;
  const chatDefault = defaults.defaultChatModelByProvider.ollama;
  if (!chatDefault || !isLocalModelChoice(chatDefault.model)) return null;
  if (isLocalModelChoice(defaultModelSelection(data).model)) return null;
  return {
    defaultWorktreeProvider: 'ollama',
    defaultWorktreeModelByProvider: {
      ...defaults.defaultWorktreeModelByProvider,
      ollama: chatDefault,
    },
  };
}

export function projectTaskModelChoices(
  input: Partial<PreferencesData> | Record<string, unknown> | undefined,
): Record<string, unknown> {
  const data: Record<string, unknown> = isRecord(input) ? { ...input } : {};
  const migrating = !isRecord(data.taskModels);
  const localDefault = migrating ? migratedLocalDefault(data) : null;
  if (localDefault !== null) Object.assign(data, localDefault);
  data.defaultChatProvider = data.defaultWorktreeProvider;
  data.defaultChatModelByProvider = data.defaultWorktreeModelByProvider;

  const choices = migrating
    ? migratedTaskModelChoices(data)
    : normalizeTaskModelChoices(data.taskModels);
  data.taskModels = choices;
  const fallback = defaultModelSelection(data);
  const fallbackIsAntigravity = defaultIsAntigravity(data);
  const facts = preferencesNormalizationEnvironment();

  const smallTasks = choices.smallTasks;
  for (const pair of SMALL_TASK_MODEL_KEYS) {
    const builtIn =
      smallTasks === null ||
      (facts.isOllamaModel(smallTasks) && NO_LOCAL_MODEL_KEYS.has(pair.model));
    if (builtIn) {
      data[pair.model] = DEFAULT_PREFERENCES[pair.model];
      data[pair.thinking] = DEFAULT_PREFERENCES[pair.thinking];
      continue;
    }
    data[pair.model] = smallTasks;
    data[pair.thinking] = clampedThinking(
      normalizeThinkingLevel(
        data[pair.thinking],
        DEFAULT_PREFERENCES[pair.thinking],
      ),
      smallTasks,
    );
  }
  data.summaryModelSetByUser = smallTasks !== null;

  for (const choice of PER_TASK_MODEL_CHOICES) {
    const chosen = choices[choice];
    const followsDefault = chosen === SAME_AS_DEFAULT_TASK_MODEL;
    for (const pair of PER_TASK_MODEL_KEYS[choice]) {
      const builtIn =
        chosen === null ||
        (followsDefault &&
          (fallbackIsAntigravity ||
            (facts.isOllamaModel(fallback.model) &&
              NO_LOCAL_MODEL_KEYS.has(pair.model))));
      if (builtIn) {
        data[pair.model] = DEFAULT_PREFERENCES[pair.model];
        data[pair.thinking] = DEFAULT_PREFERENCES[pair.thinking];
        continue;
      }
      const model = followsDefault || chosen === null ? fallback.model : chosen;
      data[pair.model] = model;
      const thinking = followsDefault
        ? fallback.thinkingLevel
        : normalizeThinkingLevel(
            data[pair.thinking],
            DEFAULT_PREFERENCES[pair.thinking],
          );
      data[pair.thinking] = clampedThinking(thinking, model);
    }
  }
  data.localMemoryModelSetByUser = choices.memory !== null;
  return data;
}

const CHOSEN_MODEL_MARKERS = {
  summaryModel: 'summaryModelSetByUser',
  localMemoryModel: 'localMemoryModelSetByUser',
} as const satisfies Partial<Record<ModelKey, keyof DomainPreferencesData>>;

function chosenModelMarker(
  key: ModelKey,
):
  | (typeof CHOSEN_MODEL_MARKERS)[keyof typeof CHOSEN_MODEL_MARKERS]
  | undefined {
  return key === 'summaryModel' || key === 'localMemoryModel'
    ? CHOSEN_MODEL_MARKERS[key]
    : undefined;
}

function movesUnnamedTaskOffLocalModel(
  existing: DomainPreferencesData,
  patch: Partial<PreferencesData>,
  pairs: readonly TaskModelKeyPair[],
  model: ChatModel,
): boolean {
  if (isLocalModelChoice(model)) return false;
  return pairs.some((pair) => {
    const named = normalizePersistableModelSelection(patch[pair.model]);
    if (isLocalModelChoice(named)) return true;
    if (!isLocalModelChoice(existing[pair.model])) return false;
    return named === null;
  });
}

export function taskModelChoicesAfterPatch(
  existing: DomainPreferencesData,
  patch: Partial<PreferencesData>,
): TaskModelChoices {
  const choices = normalizeTaskModelChoices({
    ...existing.taskModels,
    ...(isRecord(patch.taskModels) ? patch.taskModels : {}),
  });
  for (const [choice, pairs] of TASK_MODEL_CHOICE_KEYS) {
    const automatic =
      existing.taskModels[choice] === null &&
      !(isRecord(patch.taskModels) && choice in patch.taskModels);
    for (const pair of pairs) {
      const modelChanged =
        pair.model in patch &&
        normalizePersistableModelSelection(patch[pair.model]) !==
          existing[pair.model];
      const thinkingChanged =
        pair.thinking in patch &&
        patch[pair.thinking] !== existing[pair.thinking];
      const marker = chosenModelMarker(pair.model);
      const chosen =
        automatic &&
        marker !== undefined &&
        patch[marker] === true &&
        pair.model in patch;
      if (!modelChanged && !thinkingChanged && !chosen) continue;
      const model = normalizePersistableModelSelection(
        modelChanged || chosen ? patch[pair.model] : existing[pair.model],
      );
      if (model === null) continue;
      if (movesUnnamedTaskOffLocalModel(existing, patch, pairs, model)) {
        continue;
      }
      choices[choice] = model;
    }
  }
  return choices;
}
