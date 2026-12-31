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

/**
 * Settings, Models (2026-11-23): one default model for new chats, one model
 * for small tasks and four per-task models, each "Automatic" (the job's
 * built-in model and thinking) unless changed; a per-task row can also follow
 * the default model ("Same as default"). The choices live in
 * `PreferencesData.taskModels`; the per-task keys every reader already uses
 * are projected from them here, on every load and every write, so a reader
 * of `codeReviewModel` or `appAdvisorModel` (in main, in workflows through
 * their environment, on the web through Remote Control) follows the tab.
 *
 * The one default replaces the two that earlier releases stored, one for
 * code chats and one for standalone (Cowork) chats. A profile from before it
 * keeps its code default, with one exception: a local (Ollama) standalone
 * default beside a hosted code default becomes the one default
 * (`migratedLocalDefault`), so nothing that started on the local model
 * without showing it moves to a hosted provider.
 */

// Keys of the domain document only: a client-local key with a string value
// (the color mode, say) is not a model (CAN-4472).
type ModelKey = {
  [K in keyof DomainPreferencesData]-?: DomainPreferencesData[K] extends ChatModel
    ? K
    : never;
}[keyof DomainPreferencesData];

type ThinkingKey = {
  [K in keyof DomainPreferencesData]-?: DomainPreferencesData[K] extends StandardThinkingLevel
    ? K
    : never;
}[keyof DomainPreferencesData];

interface TaskModelKeyPair {
  readonly model: ModelKey;
  readonly thinking: ThinkingKey;
}

/** The jobs "Small tasks model" covers, each with its own built-in model. */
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

/**
 * Schedules, If Commands and code review need structured output that local
 * models do not give reliably (their pickers never offered Ollama), so they
 * keep their built-in model when the model they would follow is an Ollama
 * one.
 */
const NO_LOCAL_MODEL_KEYS: ReadonlySet<ModelKey> = new Set([
  'cronGenerationModel',
  'ifCommandGenerationModel',
  'codeReviewModel',
]);

export type PerTaskModelChoice = Exclude<keyof TaskModelChoices, 'smallTasks'>;

/** The per-task rows and the keys each one sets. */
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

/** Every choice, with the keys a direct write of which chooses it. */
export const TASK_MODEL_CHOICE_KEYS: readonly (readonly [
  keyof TaskModelChoices,
  readonly TaskModelKeyPair[],
])[] = [
  ['smallTasks', SMALL_TASK_MODEL_KEYS],
  ...PER_TASK_MODEL_CHOICES.map(
    (choice) => [choice, PER_TASK_MODEL_KEYS[choice]] as const,
  ),
];

/** A per-task row's stored choice: Automatic, Same as default or a model. */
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

/**
 * Git writing's four model keys, in the order whose saved local (Ollama)
 * model a profile from before the Models tab keeps: the text people read most
 * comes first.
 */
const GIT_WRITING_MIGRATION_ORDER: readonly ModelKey[] = [
  'commitGenerationModel',
  'prGenerationModel',
  'branchNamingModel',
  'splitPrPlannerModel',
];

/** The model a pre-Models profile chose by hand for one key, if any. */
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

/** The first local (Ollama) model among saved choices, if any. */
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

/**
 * The small tasks model of a profile from before the Models tab. The tab
 * merged the small tasks' own models away and starts on Automatic (hosted
 * built-in models), except for a person who kept one of them on a local
 * model: handoff summaries and chat titles carry conversation text, and
 * their settings were the two that offered Ollama, so that local model stays
 * and their content is not moved to a hosted provider. The handoff model
 * comes first (whole transcripts); the chat title model counts unless it is
 * marked as not chosen by the person.
 */
function migratedSmallTasksModel(
  data: Record<string, unknown>,
): ChatModel | null {
  return firstLocalModel([
    normalizePersistableModelSelection(data.handoffSummaryModel),
    // A profile from before the marker has none. `firstLocalModel` keeps
    // only an Ollama model, which was never a seeded default, so there it
    // is the person's choice too; only an explicit "not chosen" drops it.
    data.summaryModelSetByUser !== false
      ? normalizePersistableModelSelection(data.summaryModel)
      : null,
  ]);
}

/**
 * The Git writing model of a profile from before the Models tab. Branch
 * names, pull requests, commit messages and split planning each had their own
 * model, and the row sets all four, so a hosted model chosen for one of them
 * is not carried: it would become the model of tasks it was never chosen for.
 * The row starts on Automatic, except for a person who kept one of the four
 * on a local model: diffs go to these tasks, so that local model stays (the
 * first in `GIT_WRITING_MIGRATION_ORDER`) and none of them moves to a hosted
 * provider. Each task keeps its own saved thinking level under it.
 */
function migratedGitWritingModel(
  data: Record<string, unknown>,
): ChatModel | null {
  return firstLocalModel(
    GIT_WRITING_MIGRATION_ORDER.map((key) =>
      normalizePersistableModelSelection(data[key]),
    ),
  );
}

/**
 * The choices of a profile from before the Models tab (no `taskModels` yet).
 * A row with one task of its own (code review, memory, the Orchestrator)
 * keeps the model set by hand for that task. The rows the tab merged several
 * models into (small tasks, Git writing) start on Automatic, unless one of
 * those models is local (Ollama): that one is kept, so no task a person kept
 * on a local model moves to a hosted one.
 */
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

/** The model and thinking new chats start with: the one default. */
function defaultModelSelection(
  data: Record<string, unknown>,
): ProviderModelSelection {
  const defaults = normalizeProviderDefaults(data, 'persisted');
  const byProvider = defaults.defaultWorktreeModelByProvider;
  return byProvider[defaults.defaultWorktreeProvider] ?? byProvider.claude;
}

/**
 * Whether the one default is an Antigravity (Gemini) model. Background tasks
 * never run on one: their runners are the Claude, Codex and Ollama helpers,
 * and new chats themselves are routed off it until its write approvals are
 * verified (`ANTIGRAVITY_DEFAULT_WRITE_APPROVAL_VERIFIED`). A row on "Same as
 * default" keeps its built-in model while the default is one.
 */
function defaultIsAntigravity(data: Record<string, unknown>): boolean {
  const defaults = normalizeProviderDefaults(data, 'persisted');
  return (
    defaults.defaultWorktreeProvider === 'antigravity' &&
    defaults.defaultWorktreeModelByProvider.antigravity != null
  );
}

/**
 * The local (Ollama) standalone chat default that becomes the one default of
 * a profile from before it, or null.
 *
 * Earlier releases stored two defaults, and the one default is the code
 * default: the stored standalone default is gone after the first save. What
 * starts a Cowork chat without showing its model (a saved schedule that
 * names none, a chat an agent or a workflow starts, skill suggestion scans
 * while local memory is off) took the standalone default, so replacing a
 * local one with a hosted code default would send that content to a hosted
 * provider nobody chose for it. For that profile the local model becomes the
 * one default instead: new chats on every surface start on it, and Settings,
 * Models shows it. The code default's other models stay in the map, so they
 * are still there when the person chooses a hosted default again.
 *
 * Decided once, while the profile stores no `taskModels`: a hosted default
 * chosen later stands. A local model that cannot run right now is kept as
 * chosen; the migration never falls back to a hosted one. Every other pair
 * keeps the code default: both hosted, both local, or a local code default
 * beside a hosted standalone one.
 */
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

/**
 * Raw preferences with the Models choices applied: the cowork default follows
 * the one default, and every per-task model key holds what its row says.
 * Runs before field normalization, which then validates the projected models
 * as it validates stored ones. At runtime an unavailable hosted model falls
 * back to the key's built-in default; an unavailable local (Ollama) one is
 * kept, so the task refuses to run rather than send its content to a hosted
 * model the person never chose (see `normalizeTaskModelSelectionOrDefault`).
 */
export function projectTaskModelChoices(
  input: Partial<PreferencesData> | Record<string, unknown> | undefined,
): Record<string, unknown> {
  const data: Record<string, unknown> = isRecord(input) ? { ...input } : {};
  const migrating = !isRecord(data.taskModels);
  // Read before the one default replaces the stored standalone chat default.
  const localDefault = migrating ? migratedLocalDefault(data) : null;
  if (localDefault !== null) Object.assign(data, localDefault);
  // One default for new chats on every surface: cowork and standalone chats
  // start where code chats do.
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
  // Automatic keeps the chat title model's provider-aware default.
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
        // Automatic: the task's own built-in model and thinking.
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
  // On Automatic the memory model keeps its provider-aware default. Any other
  // choice names a model, which is kept when unavailable (memory runs then
  // refuse rather than send saved memory to another provider), see
  // normalize-preferences.ts.
  data.localMemoryModelSetByUser = choices.memory !== null;
  return data;
}

/**
 * The models whose Automatic follows provider availability, each with the
 * marker a writer sets beside it to say the person chose the model.
 */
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

/**
 * Whether choosing `model` for a row would take one of its tasks off a local
 * (Ollama) model without the write saying so: a task that runs on a local
 * model now, which the patch does not itself set to a hosted one, or a task
 * the patch itself sets to a local model.
 */
function movesUnnamedTaskOffLocalModel(
  existing: DomainPreferencesData,
  patch: Partial<PreferencesData>,
  pairs: readonly TaskModelKeyPair[],
  model: ChatModel,
): boolean {
  if (isLocalModelChoice(model)) return false;
  return pairs.some((pair) => {
    const named = normalizePersistableModelSelection(patch[pair.model]);
    // The write itself names a local model for this task: the row holds one
    // model, and that task must not end up on the hosted one named beside it.
    if (isLocalModelChoice(named)) return true;
    if (!isLocalModelChoice(existing[pair.model])) return false;
    return named === null;
  });
}

/**
 * The Models choices after a write: a direct write of a per-task key (an
 * Orchestrator action, the Orchestrator settings dialog, a migration, an
 * older paired client) chooses that row's model, as a write of the key always
 * chose it. Keys a whole-object save repeats unchanged choose nothing.
 *
 * A row covers several tasks, and a write of one task's key names only that
 * task (an older client's chat title row, the Orchestrator's handoff model
 * action). Such a write is ignored, and the stored choice stands, when it
 * would move another task of the row from a local (Ollama) model to a hosted
 * one: a title-only edit must not send conversation handoffs to a hosted
 * provider. A write that sets every local task of the row to a hosted model
 * applies, as does the Models tab's own `taskModels` save.
 *
 * A write that names a model with its marker set (`localMemoryModelSetByUser`,
 * `summaryModelSetByUser`: an older client's Memory or chat title row, the
 * Memory settings operation) chooses a row on Automatic even when the model
 * and thinking level equal the stored ones. Automatic follows provider
 * availability for these two, so the same model named by a person is a
 * choice, not a repeat: left on Automatic, the task would move to another
 * provider's model when availability changes. A save that repeats the stored
 * keys carries the stored marker, false on Automatic, and chooses nothing; a
 * row the same save sets in `taskModels`, or one that already holds a choice
 * (Same as default included), is left to that.
 *
 * A write is taken as said, whoever sends it: the load-time migrations write
 * the keys a person's own choice does, so each decides for itself, before it
 * writes, what it may choose (preference-format-migrations.ts). The chat
 * title migration carries only a local model into Small tasks, and the
 * memory-model migration keeps a local Memory model
 * (`replacesLocalMemoryModel`); neither reads a choice back out of a profile
 * that already stores `taskModels`.
 */
export function taskModelChoicesAfterPatch(
  // The domain document: every key this reads is a domain key (CAN-4472).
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
