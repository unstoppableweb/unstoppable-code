import {
  MODEL_ROUTING_MAX_CANDIDATES,
  MODEL_ROUTING_MAX_PROMPT_CHARACTERS,
  truncateAutoModelRoutingRecentMessages,
  type AutoModelRoutingCandidate,
  type AutoModelRoutingRecentMessage,
  type AutoModelRoutingRequestV1,
  type ModelExecutionLane,
  type ModelRoutingHarness,
} from '@canopy/protocol/model-routing';
import { isThinkingLevel } from '@canopy/protocol/thinking';

/**
 * Shared Auto routing request builders. Live cloud Auto and the routing
 * backtest both build their Jev request here, so a backtest asks exactly the
 * question production asks.
 */

export interface RoutingCatalogModel {
  id: string;
  gatewayId?: string;
  label: string;
  description?: string;
  harness?: ModelRoutingHarness;
  thinkingLevels?: readonly string[];
  fastModeSupported?: boolean;
}

/** A catalog model that can be offered to the evaluator. */
export type RoutableCatalogModel<T extends RoutingCatalogModel> = T & {
  description: string;
  harness: ModelRoutingHarness;
};

/** The id the evaluator, pricing, and policy see for a catalog model. */
export function routingModelId(model: RoutingCatalogModel): string {
  return model.gatewayId ?? model.id;
}

export function boundedRoutingPrompt(prompt: string): string {
  return prompt.slice(0, MODEL_ROUTING_MAX_PROMPT_CHARACTERS);
}

function supportsTurnSettings(
  model: RoutingCatalogModel,
  thinkingLevel: string | null | undefined,
  fast: boolean,
): boolean {
  if (fast && model.fastModeSupported !== true) return false;
  return (
    !isThinkingLevel(thinkingLevel) ||
    model.thinkingLevels === undefined ||
    model.thinkingLevels.includes(thinkingLevel)
  );
}

function isRoutable<T extends RoutingCatalogModel>(
  model: T,
): model is RoutableCatalogModel<T> {
  return (
    model.harness !== undefined &&
    model.description !== undefined &&
    model.description.trim().length > 0
  );
}

/**
 * Catalog models Auto may choose for one turn: described, harness-tagged,
 * compatible with the turn's thinking/fast settings, and (once a chat has
 * captured a harness) on that harness.
 */
export function eligibleRoutingModels<T extends RoutingCatalogModel>(
  models: readonly T[],
  options: {
    capturedHarness?: ModelRoutingHarness;
    thinkingLevel?: string | null;
    fast: boolean;
  },
): RoutableCatalogModel<T>[] {
  return models
    .filter(isRoutable)
    .filter(
      (model) =>
        supportsTurnSettings(model, options.thinkingLevel, options.fast) &&
        (options.capturedHarness === undefined ||
          model.harness === options.capturedHarness),
    );
}

/** Keep at most the protocol's candidate count, retaining pinned ids first. */
export function capRoutingCandidates<T extends RoutingCatalogModel>(
  models: readonly T[],
  pinnedIds: readonly (string | null | undefined)[],
): T[] {
  if (models.length <= MODEL_ROUTING_MAX_CANDIDATES) return [...models];
  const eligibleIds = new Set(models.map((model) => model.id));
  const retained = new Set(
    pinnedIds.filter(
      (id): id is string =>
        id !== undefined && id !== null && eligibleIds.has(id),
    ),
  );
  for (const model of models) {
    if (retained.size >= MODEL_ROUTING_MAX_CANDIDATES) break;
    retained.add(model.id);
  }
  return models.filter((model) => retained.has(model.id));
}

export function buildRoutingCandidates(
  models: readonly RoutableCatalogModel<RoutingCatalogModel>[],
  defaultModelId: string | null | undefined,
  executionLane: ModelExecutionLane,
): AutoModelRoutingCandidate[] {
  return models.map((model) => ({
    modelId: routingModelId(model),
    label: model.label,
    description: model.description,
    harness: model.harness,
    executionLane,
    ...(model.id === defaultModelId ? { isDefault: true } : {}),
  }));
}

export function buildRoutingState(input: {
  prompt: string;
  recentMessages: readonly AutoModelRoutingRecentMessage[];
  attachmentCounts: { files: number; images: number; documents: number };
  task?: 'execute' | 'plan';
  thinkingLevel?: string | null;
  fast: boolean;
  workspace: AutoModelRoutingRequestV1['state']['mode']['workspace'];
}): AutoModelRoutingRequestV1['state'] {
  return {
    prompt: boundedRoutingPrompt(input.prompt),
    recentMessages: truncateAutoModelRoutingRecentMessages(
      input.recentMessages,
    ),
    attachmentCounts: input.attachmentCounts,
    mode: {
      task: input.task ?? 'execute',
      ...(isThinkingLevel(input.thinkingLevel)
        ? { thinkingLevel: input.thinkingLevel }
        : {}),
      fast: input.fast,
      workspace: input.workspace,
    },
  };
}
