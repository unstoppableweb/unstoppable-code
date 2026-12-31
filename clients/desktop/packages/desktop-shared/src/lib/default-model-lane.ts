import {
  AI_GATEWAY_MODELS,
  ANTIGRAVITY_MODELS,
  CLAUDE_MODELS,
  CODEX_MODELS,
  getExecutionHarnessForModel,
  clampThinkingLevelForModel,
  getProviderForModel,
  isSelectableOllamaModel,
  type ChatModel,
  type ModelDefaultsByProvider,
  type ProviderModelSelection,
} from '../types';
import {
  decideDefaultModelLane,
  type BillingLaneAvailability,
  type PersonalGatewayLane,
  type DefaultModelLaneInput,
  type DefaultModelLaneResolution,
  isGuestAllowedModelId,
} from '@canopy/protocol/models';
import {
  isGatewayOnlyModel,
  isGatewayRoutableModel,
  resolveGatewayModelEntry,
  resolveModelIdForGatewayId,
  resolveOrgGatewayOrganizationId,
} from '@canopy/execution-engine/lib/gateway-model-availability';

import { findEquivalentModel } from './model-identity';

export {
  ANTIGRAVITY_DEFAULT_WRITE_APPROVAL_VERIFIED,
  CREDITS_LANE_DEFAULT_CANDIDATES,
  isCodexModelAvailableToAccount,
  repairLaneDefaults,
  personalGatewayStandsIn,
  type DefaultModelLaneResolution,
  type BillingLaneAvailability,
  type EnforcedOrgGatewayLane,
  type PersonalGatewayLane,
  type LaneDefaultRepairHooks,
  type LaneModelDefaults,
} from '@canopy/protocol/models';

export { BILLING_LANES, isBillingLane } from '@canopy/protocol/preferences';
export type { BillingLane } from '@canopy/protocol/preferences';

export function isHostedCreditsRoute(model?: ChatModel): boolean {
  return (
    isGatewayRoutableModel(model) &&
    resolveOrgGatewayOrganizationId(model) === undefined
  );
}

export function isCreditsRoutableNativeModel(model?: ChatModel): boolean {
  return isHostedCreditsRoute(model) && !isGatewayOnlyModel(model);
}

export function listCreditsLaneModels(): ChatModel[] {
  const candidates = new Set<ChatModel>(AI_GATEWAY_MODELS);
  for (const catalog of [CLAUDE_MODELS, CODEX_MODELS]) {
    for (const model of catalog) {
      if (!candidates.has(model) && isCreditsRoutableNativeModel(model)) {
        candidates.add(model);
      }
    }
  }
  return [...candidates];
}

export function isAiCreditsOnlyBilling(a: BillingLaneAvailability): boolean {
  return (
    a.creditsEligible === true &&
    a.claudeNativeAuth === false &&
    a.codexNativeAuth === false
  );
}

export function unbillableBuiltInProvider(
  model: ChatModel,
  lanes: BillingLaneAvailability,
): 'claude' | 'codex' | undefined {
  if (isGatewayOnlyModel(model) || lanes.creditsEligible === true) {
    return undefined;
  }
  if (
    lanes.creditsEligible === undefined &&
    (lanes.claudeNativeAuth !== false || lanes.codexNativeAuth !== false)
  ) {
    return undefined;
  }
  const provider = getProviderForModel(model);
  if (provider === 'claude' && lanes.claudeNativeAuth === false)
    return 'claude';
  if (provider === 'codex' && lanes.codexNativeAuth === false) return 'codex';
  return undefined;
}

export function selectableOllamaModels(
  installed: readonly { id: string }[],
  isModelInRegistry: (model: ChatModel) => boolean,
): ChatModel[] {
  return installed
    .map((entry) => entry.id)
    .filter((id) => isSelectableOllamaModel(id) && isModelInRegistry(id))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function isGuestAllowedCreditsModel(model: ChatModel): boolean {
  return (
    isGuestAllowedModelId(model) ||
    isGuestAllowedModelId(resolveGatewayModelEntry(model)?.gatewayId)
  );
}

export function personalGatewayEquivalentModel(
  model: ChatModel,
  personalGateway: PersonalGatewayLane | undefined,
  options: { readonly allowVariantFallback?: boolean } = {},
): ChatModel | undefined {
  if (!personalGateway || personalGateway.models.length === 0) return undefined;
  if (personalGateway.models.includes(model)) return model;
  return findEquivalentModel(
    model,
    personalGateway.models.map((id) => ({ id })),
    options,
  )?.id;
}

export function botStartThinkingLevel(
  configured: ProviderModelSelection,
  model: ChatModel,
  savedForBots: ModelDefaultsByProvider | undefined,
): ProviderModelSelection['thinkingLevel'] {
  if (model === configured.model) return configured.thinkingLevel;
  const provider = getProviderForModel(model);
  const ownDefault =
    provider === undefined || provider === getProviderForModel(configured.model)
      ? undefined
      : savedForBots?.[provider];
  return clampThinkingLevelForModel(
    ownDefault?.thinkingLevel ?? configured.thinkingLevel,
    model,
  );
}

export function resolveDefaultModelLane(
  input: DefaultModelLaneInput,
): DefaultModelLaneResolution {
  return decideDefaultModelLane(input, {
    executionHarness: getExecutionHarnessForModel,
    isAntigravity: (model) => ANTIGRAVITY_MODELS.includes(model),
    isSelectableOllama: isSelectableOllamaModel,
    isGatewayRoutable: isGatewayRoutableModel,
    isGuestAllowed: isGuestAllowedCreditsModel,
    modelForGateway: resolveModelIdForGatewayId,
    equivalentModel: personalGatewayEquivalentModel,
  });
}
