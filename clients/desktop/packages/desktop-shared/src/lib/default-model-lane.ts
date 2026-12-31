import {
  AI_GATEWAY_MODELS,
  ANTIGRAVITY_MODELS,
  CLAUDE_MODELS,
  CODEX_MODELS,
  getExecutionHarnessForModel,
  getProviderForModel,
  isSelectableOllamaModel,
  type ChatModel,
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

/**
 * Whether every turn this account can run bills to AI Credits: credits are
 * eligible and neither Claude nor Codex has native access (subscription,
 * Environments credential or ready account proxy). Unknown facts never count
 * as credits-only, so a subscriber keeps cost while a probe is in flight.
 */
export function isAiCreditsOnlyBilling(a: BillingLaneAvailability): boolean {
  return (
    a.creditsEligible === true &&
    a.claudeNativeAuth === false &&
    a.codexNativeAuth === false
  );
}

/**
 * The built-in harness `model` needs when this account can't bill it at all:
 * its Claude or Codex sign-in is confirmed missing and AI Credits are
 * confirmed unavailable (CAN-6444), or unknown while both sign-ins are
 * confirmed missing (the Personal gateway's stand-in rule,
 * `personalGatewayStandsIn`). `undefined` when it can bill, isn't a built-in
 * model, or the facts can't tell, so nothing is refused or flagged on a guess.
 */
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

/**
 * The installed Ollama models this app can select, in the fixed order both
 * hosts use to pick an Ollama-only default: registry members that pass
 * `isSelectableOllamaModel`, sorted by id. One predicate serves readiness and
 * the default candidate, so an install holding only a non-selectable model
 * never passes the billing gate onto a default it cannot run.
 */
export function selectableOllamaModels(
  installed: readonly { id: string }[],
  isModelInRegistry: (model: ChatModel) => boolean,
): ChatModel[] {
  return installed
    .map((entry) => entry.id)
    .filter((id) => isSelectableOllamaModel(id) && isModelInRegistry(id))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * May a guest run this model on the AI Credits lane, where Canopy pays?
 *
 * Tests the model id and its gateway id, the same two spellings the picker's
 * guest gate tests, so the default and the picker agree. The LLM proxy stays
 * authoritative and re-judges the gateway id.
 */
export function isGuestAllowedCreditsModel(model: ChatModel): boolean {
  return (
    isGuestAllowedModelId(model) ||
    isGuestAllowedModelId(resolveGatewayModelEntry(model)?.gatewayId)
  );
}

/**
 * The same model as `model` on the Personal gateway, or `undefined`. A built-in
 * Claude or Codex default and the gateway's route for it are one model under
 * two ids (`gpt-6.1-sol` and `gpt-6.1-sol@<organization>`), so a user whose
 * only route is their own gateway keeps the model they chose and pays for it
 * with their own key. Ambiguous or near-miss matches return nothing; see
 * `findEquivalentModel`.
 */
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
