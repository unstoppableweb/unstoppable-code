import {
  getModelDisplayName,
  isOllamaModel,
  resolveModelAlias,
  type HandoffSummaryKind,
  type HandoffSummaryModelUnavailable,
} from '@canopy/desktop-shared/types';

export const HANDOFF_MODEL_SETTING = {
  section: 'chat',
  scrollTo: 'settings-models-small-tasks-select',
  place: 'Settings → Models → Small tasks model',
  noun: 'conversation handoff model',
} as const;

export const HANDOFF_MODEL_CHOOSE_LABEL = 'Choose a model';

export function handoffModelRepairOffersRetry(
  reason: HandoffSummaryModelUnavailable['reason'],
): boolean {
  return reason === 'local-unavailable';
}

export interface HandoffModelRepairCopy {
  readonly title: string;
  readonly message: string;
  readonly useDefaultLabel?: string;
}

export interface HandoffModelRepairFacts {
  readonly modelName: string;
  readonly modelNameIsId?: boolean;
  readonly reason: HandoffSummaryModelUnavailable['reason'];
  readonly defaultName?: string;
  readonly defaultLeavesComputer?: boolean;
}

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
  const subject = facts.modelNameIsId
    ? `Your ${HANDOFF_MODEL_SETTING.noun} (${modelName})`
    : `${modelName}, your ${HANDOFF_MODEL_SETTING.noun},`;
  const why =
    reason === 'unsupported'
      ? `${subject} can't hand off conversations.`
      : local
        ? `${subject} isn't available on this computer right now.`
        : `${subject} isn't available right now.`;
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

function modelNameIsRawId(model: string, name: string): boolean {
  return (
    name === model ||
    name === resolveModelAlias(model) ||
    resolveModelAlias(model).startsWith(`${name}@`)
  );
}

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
