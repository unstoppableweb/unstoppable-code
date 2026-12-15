import {
  DEFAULT_HANDOFF_SUMMARY_MODEL,
  type GenerateHandoffSummaryResponse,
  getExecutionHarnessForModel,
  getModelSource,
  type HandoffModelUnavailableReason,
  isOllamaModel,
} from '@canopy/desktop-shared/types';

/**
 * Why `model` can't write a handoff summary on this computer now, from the
 * model list alone. Ollama models are listed only while Ollama answers, so a
 * missing one may just be stopped.
 */
export function findHandoffModelProblem(
  model: string,
): HandoffModelUnavailableReason | undefined {
  if (!getModelSource(model)) {
    return isOllamaModel(model) ? 'local-unavailable' : 'unavailable';
  }
  const harness = getExecutionHarnessForModel(model);
  return harness === 'claude' || harness === 'codex'
    ? undefined
    : 'unsupported';
}

/**
 * The handoff model can't run. Never falls back on its own: another model may
 * send the conversation off this computer, so the caller asks first.
 */
export class HandoffModelUnavailableError extends Error {
  public constructor(
    public readonly model: string,
    public readonly reason: HandoffModelUnavailableReason,
  ) {
    super(
      reason === 'unsupported'
        ? `"${model}" can't write handoff summaries.`
        : `"${model}" isn't available right now.`,
    );
    this.name = 'HandoffModelUnavailableError';
  }
}

/** A model that can't run, with the default offered when it can run. */
export function handoffModelUnavailableResponse(
  error: HandoffModelUnavailableError,
): GenerateHandoffSummaryResponse {
  const offerDefault =
    error.model !== DEFAULT_HANDOFF_SUMMARY_MODEL &&
    findHandoffModelProblem(DEFAULT_HANDOFF_SUMMARY_MODEL) === undefined;
  return {
    modelUnavailable: {
      model: error.model,
      reason: error.reason,
      ...(offerDefault ? { defaultModel: DEFAULT_HANDOFF_SUMMARY_MODEL } : {}),
    },
  };
}

/**
 * The model a handoff summary runs on: the saved choice, or the built-in
 * default when the caller asked for it once. The caller can only ask, never
 * name a model.
 */
export function resolveHandoffSummaryModel(
  useDefaultModel: unknown,
  savedModel: string | undefined,
):
  | { readonly model: string }
  | { readonly refusal: GenerateHandoffSummaryResponse } {
  const model =
    useDefaultModel === true
      ? DEFAULT_HANDOFF_SUMMARY_MODEL
      : (savedModel ?? DEFAULT_HANDOFF_SUMMARY_MODEL);
  const problem = findHandoffModelProblem(model);
  return problem
    ? {
        refusal: handoffModelUnavailableResponse(
          new HandoffModelUnavailableError(model, problem),
        ),
      }
    : { model };
}
