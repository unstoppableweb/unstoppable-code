import {
  getChatHarnessOptions,
  getExecutionHarnessForModel,
  getModelSource,
  type ChatModel,
  type ModelHarness,
  type ModelHarnessSource,
} from '../types';

export type HelperHarness = Exclude<
  ModelHarness,
  'cursor' | 'copilot' | 'opencode' | 'antigravity'
>;

export interface HelperRouteDecision {
  source: ModelHarnessSource;
  harness: HelperHarness;
}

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
