import {
  DEFAULT_HANDOFF_SUMMARY_MODEL,
  type GenerateHandoffSummaryResponse,
  getExecutionHarnessForModel,
  getModelSource,
  type HandoffModelUnavailableReason,
  isOllamaModel,
} from '@canopy/desktop-shared/types';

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
