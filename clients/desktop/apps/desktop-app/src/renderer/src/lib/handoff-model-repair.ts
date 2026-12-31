import {
  getModelDisplayName,
  isOllamaModel,
  resolveModelAlias,
  type HandoffSummaryKind,
  type HandoffSummaryModelUnavailable,
} from '@canopy/desktop-shared/types';

/**
 * Where the conversation handoff model is chosen: the one place copy and the
 * "Choose a model" repair point at. Handoff summaries run on the Small tasks
 * model (Settings, Models), so the repair opens that row; `scrollTo` is the
 * `data-testid` of its dropdown in `ChatTab`. No store imports: chat store
 * slices throw this module's error.
 */
export const HANDOFF_MODEL_SETTING = {
  section: 'chat',
  scrollTo: 'settings-models-small-tasks-select',
  place: 'Settings → Models → Small tasks model',
  // What the model does, not the row's name: on Automatic the row names no
  // model, and the one that could not run is the handoff's built-in one.
  noun: 'conversation handoff model',
} as const;

/** The repair that opens the setting; matches the sibling model warnings. */
export const HANDOFF_MODEL_CHOOSE_LABEL = 'Choose a model';

/**
 * Whether the stopped action stays offered as the retry. Only a local model
 * can come back without a settings change (start Ollama); any other refusal
 * would repeat.
 */
export function handoffModelRepairOffersRetry(
  reason: HandoffSummaryModelUnavailable['reason'],
): boolean {
  return reason === 'local-unavailable';
}

export interface HandoffModelRepairCopy {
  /** What happened to the user's action. */
  readonly title: string;
  /** Why, and the next step. */
  readonly message: string;
  /** `Use {Default} this time`, when the default can run. */
  readonly useDefaultLabel?: string;
}

/** A handoff refusal in display names, for copy and the notice gallery. */
export interface HandoffModelRepairFacts {
  readonly modelName: string;
  /** `modelName` is the raw id: the model has no display name. */
  readonly modelNameIsId?: boolean;
  readonly reason: HandoffSummaryModelUnavailable['reason'];
  /** The one-time default, when it can run. */
  readonly defaultName?: string;
  /** The default runs online while the chosen model runs on this computer. */
  readonly defaultLeavesComputer?: boolean;
}

/**
 * Copy for a handoff whose model can't run. It claims only what the app
 * knows: a missing Ollama model may just mean Ollama is stopped. The
 * one-time default is the ask before the conversation goes to another
 * model, so the copy says when that model runs online.
 */
export function handoffModelRepairCopyFor(
  facts: HandoffModelRepairFacts,
  kind: HandoffSummaryKind,
  options: { readonly forText?: boolean } = {},
): HandoffModelRepairCopy {
  const { modelName, reason } = facts;
  const local = handoffModelRepairOffersRetry(reason);
  const title =
    kind === 'stale-session'
      ? "The session wasn't handed off"
      : "The new chat wasn't started";
  // A raw id is only a fallback, so the row's name leads the sentence.
  const subject = facts.modelNameIsId
    ? `Your ${HANDOFF_MODEL_SETTING.noun} (${modelName})`
    : `${modelName}, your ${HANDOFF_MODEL_SETTING.noun},`;
  const why =
    reason === 'unsupported'
      ? `${subject} can't hand off conversations.`
      : local
        ? `${subject} isn't available on this computer right now.`
        : `${subject} isn't available right now.`;
  // Without buttons (an agent reads it), name the row and leave out the
  // one-time default, which only a button can run.
  const defaultName = options.forText ? undefined : facts.defaultName;
  if (defaultName === undefined) {
    const choose = options.forText
      ? `choose another model in ${HANDOFF_MODEL_SETTING.place}`
      : 'choose another model';
    const step = local
      ? `Start Ollama and try again, or ${choose}.`
      : `To continue, ${choose}.`;
    return { title, message: `${why} ${step}` };
  }
  const step = local
    ? `Start Ollama and try again, or use ${defaultName} this time.`
    : `Use ${defaultName} this time, or choose another model.`;
  const leaves = facts.defaultLeavesComputer
    ? ` ${defaultName} runs online, so your conversation would leave this computer.`
    : '';
  return {
    title,
    message: `${why} ${step}${leaves}`,
    useDefaultLabel: `Use ${defaultName} this time`,
  };
}

/**
 * `getModelDisplayName` fell back to the id: a model off the list, alias or
 * not, or a gone organization gateway row (`<id>@<organizationId>`). An
 * Ollama tag (`ollama-llama3` as `llama3`) is the name Ollama shows, so it
 * counts as a display name.
 */
function modelNameIsRawId(model: string, name: string): boolean {
  return (
    name === model ||
    name === resolveModelAlias(model) ||
    resolveModelAlias(model).startsWith(`${name}@`)
  );
}

/** {@link handoffModelRepairCopyFor}, naming models as the pickers do. */
export function handoffModelRepairCopy(
  unavailable: HandoffSummaryModelUnavailable,
  kind: HandoffSummaryKind,
  options: { readonly forText?: boolean } = {},
): HandoffModelRepairCopy {
  const fallback = unavailable.defaultModel;
  const modelName = getModelDisplayName(unavailable.model);
  return handoffModelRepairCopyFor(
    {
      modelName,
      modelNameIsId: modelNameIsRawId(unavailable.model, modelName),
      reason: unavailable.reason,
      ...(fallback !== undefined
        ? {
            defaultName: getModelDisplayName(fallback),
            defaultLeavesComputer:
              isOllamaModel(unavailable.model) && !isOllamaModel(fallback),
          }
        : {}),
    },
    kind,
    options,
  );
}

/**
 * A handoff summary refused because its model can't run. The message reads
 * on its own for callers without a repair (agent actions, archive
 * Summarize); a surface with one reads `unavailable` instead.
 */
export class HandoffModelUnavailableError extends Error {
  public constructor(
    public readonly unavailable: HandoffSummaryModelUnavailable,
    kind: HandoffSummaryKind,
  ) {
    const copy = handoffModelRepairCopy(unavailable, kind, { forText: true });
    super(`${copy.title}. ${copy.message}`);
    this.name = 'HandoffModelUnavailableError';
  }
}
