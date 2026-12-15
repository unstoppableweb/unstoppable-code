import {
  getChatHarnessOptions,
  getExecutionHarnessForModel,
  getModelSource,
  type ChatModel,
  type ModelHarness,
  type ModelHarnessSource,
} from '../types';

/*
 * The pure part of helper routing (CAN-9909): which harness and source a
 * background helper runs on once policy has chosen its model. Credential,
 * billing and gateway lookups stay with the host that owns them; this
 * module reads only the model catalog.
 */

export type HelperHarness = Exclude<
  ModelHarness,
  'cursor' | 'copilot' | 'opencode' | 'antigravity'
>;

export interface HelperRouteDecision {
  source: ModelHarnessSource;
  harness: HelperHarness;
}

/**
 * The harness a substituted gateway model runs on: the requested model's,
 * when the substitute can run there. Callers choose their Claude or Codex
 * generator from the requested model, so a gateway model whose recommended
 * harness is the other one must run where that generator expects it. This
 * covers both swaps: the Personal gateway and an enforced organization
 * gateway. Exported for its unit test; callers use {@link decideHelperRoute}.
 */
export function substituteHelperHarness(
  requestedModel: ChatModel | undefined,
  model: ChatModel,
): ModelHarness | undefined {
  if (!requestedModel || requestedModel === model) return undefined;
  const requested = getExecutionHarnessForModel(requestedModel);
  return (requested === 'claude' || requested === 'codex') &&
    getChatHarnessOptions(model).includes(requested)
    ? requested
    : undefined;
}

/**
 * The source and harness a helper runs on. Refuses the harnesses that only
 * run in chats and a model the catalog does not know.
 */
export function decideHelperRoute(
  requestedModel: ChatModel | undefined,
  model: ChatModel | undefined,
): HelperRouteDecision {
  const source = model ? getModelSource(model) : 'claude-managed';
  const harness = model
    ? getExecutionHarnessForModel(
        model,
        substituteHelperHarness(requestedModel, model),
      )
    : 'claude';
  if (harness === 'cursor')
    throw new Error('Cursor is not available for background helpers.');
  if (harness === 'antigravity')
    throw new Error(
      'Google subscription models are available in chats, not background helpers.',
    );
  if (harness === 'opencode')
    throw new Error('OpenCode is not available for background helpers.');
  if (harness === 'copilot')
    throw new Error('Copilot is not available for background helpers.');
  if (!source || !harness) {
    throw new Error(`Unknown model "${model ?? ''}".`);
  }
  return { source, harness };
}
