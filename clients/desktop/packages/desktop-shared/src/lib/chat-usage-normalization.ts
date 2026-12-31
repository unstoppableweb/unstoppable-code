import { isNativeOpenCodeSelection } from './chat-model-selection';
import { resolveGatewayModelEntry } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  getEffectiveModelContextWindow,
  getListedModelContextWindow,
  type ChatModel,
  type ModelHarness,
  type ChatTabUsage,
} from '../types';

function effectiveContextWindow(
  model: ChatModel,
  aiCreditsRouted: boolean,
  executionHarness?: ModelHarness,
): number | undefined {
  if (executionHarness === 'opencode' && !isNativeOpenCodeSelection(model)) {
    return resolveGatewayModelEntry(model)?.contextWindow;
  }
  return getEffectiveModelContextWindow(model, aiCreditsRouted);
}

export function normalizePersistedUsage(
  usage: ChatTabUsage | undefined,
  model: ChatModel | undefined,
  aiCreditsRouted = false,
  executionHarness?: ModelHarness,
): ChatTabUsage | undefined {
  if (!usage || !model) {
    return usage;
  }

  const configuredContextWindow = effectiveContextWindow(
    model,
    aiCreditsRouted,
    executionHarness,
  );
  if (
    typeof configuredContextWindow !== 'number' ||
    usage.contextWindow === configuredContextWindow
  ) {
    return usage;
  }

  return {
    ...usage,
    contextWindow: configuredContextWindow,
  };
}

function startingContextWindow(
  model: ChatModel,
  aiCreditsRouted: boolean,
  executionHarness?: ModelHarness,
): number | undefined {
  const configured = effectiveContextWindow(
    model,
    aiCreditsRouted,
    executionHarness,
  );
  if (executionHarness === 'opencode' && !isNativeOpenCodeSelection(model))
    return configured;
  return configured ?? getListedModelContextWindow(model);
}

export function createSeededTabUsage(
  model: ChatModel | undefined,
  aiCreditsRouted = false,
  executionHarness?: ModelHarness,
): ChatTabUsage | undefined {
  if (!model) {
    return undefined;
  }
  const contextWindow = startingContextWindow(
    model,
    aiCreditsRouted,
    executionHarness,
  );
  if (typeof contextWindow !== 'number' || contextWindow <= 0) {
    return undefined;
  }
  return {
    contextTokens: 0,
    contextWindow,
    maxOutputTokens: 0,
    totalCostUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    durationMs: 0,
    durationApiMs: 0,
    numTurns: 0,
    model,
  };
}

export function resolveTabUsageForModel(
  usage: ChatTabUsage | undefined,
  model: ChatModel,
  aiCreditsRouted = false,
  executionHarness?: ModelHarness,
): ChatTabUsage | undefined {
  if (!usage) {
    return createSeededTabUsage(model, aiCreditsRouted, executionHarness);
  }
  const configuredContextWindow = startingContextWindow(
    model,
    aiCreditsRouted,
    executionHarness,
  );
  const contextWindow =
    typeof configuredContextWindow === 'number' && configuredContextWindow > 0
      ? configuredContextWindow
      : 0;
  if (usage.contextWindow === contextWindow && usage.model === model) {
    return usage;
  }
  return { ...usage, contextWindow, model };
}
