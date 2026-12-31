import type { GatewayModelEntry } from '@canopy/protocol';
import { parseAgentRouteModelId } from '@canopy/protocol/agents';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  ownerGatewayModelId,
  parseOrgGatewayModelId,
} from '@canopy/protocol/model-gateway/owner-model';
import type {
  AiGatewayHarness,
  AiGatewayToolSchemaProfile,
} from '@canopy/protocol/ai-gateway-models';
import {
  getGatewayModelEntries,
  getGatewayModelEntry,
  getRemovedGatewayOnlyModelHarness,
  isAgentModel,
  getModelSource,
  resolveKnownModel,
  resolveRuntimeModel,
  stripOllamaModelPrefix,
} from '../model-catalog';
import { isCursorModel } from './cursor-models';
import { normalizeUuid } from './workspace-owner';

export {
  orgGatewayModelId,
  parseOrgGatewayModelId,
} from '@canopy/protocol/model-gateway/owner-model';

export type OrgGatewayModelAliases = Readonly<
  Record<string, Readonly<Record<string, string>>>
>;

let orgGatewayModelAliases: OrgGatewayModelAliases = {};
let personalGatewayOrganizationId: string | null = null;

export function initOrgGatewayModelAliases(
  aliases: OrgGatewayModelAliases,
  personalOrganizationId?: string,
): void {
  personalGatewayOrganizationId = normalizeUuid(personalOrganizationId);
  orgGatewayModelAliases = Object.fromEntries(
    Object.entries(aliases).map(([modelId, byOrganization]) => [
      modelId,
      { ...byOrganization },
    ]),
  );
}

export function resolveOwnerScopedModelId(
  modelId: string,
  owner?: WorkOwner,
): string {
  if (!owner) return modelId;
  const organizationId =
    owner.kind === 'personal'
      ? personalGatewayOrganizationId
      : normalizeUuid(owner.organizationId);
  return organizationId
    ? (orgGatewayModelAliases[modelId]?.[organizationId] ?? modelId)
    : modelId;
}

export function resolveOwnerGatewayModelId(
  modelId: string,
  owner: WorkOwner | undefined,
): string {
  return ownerGatewayModelId(modelId, owner, {
    known: resolveKnownModel,
    listed: (name, organizationId) => {
      const listed = orgGatewayModelAliases[name]?.[organizationId];
      return parseOrgGatewayModelId(listed) &&
        resolveGatewayModelEntry(listed) !== undefined
        ? listed
        : undefined;
    },
    personalOrganizationId: personalGatewayOrganizationId,
  });
}

export function needsOwnerGatewayModelId(modelId: string | undefined): boolean {
  if (!modelId) return false;
  const route = parseAgentRouteModelId(modelId);
  const model = route ? route.baseModel : modelId;
  const known = resolveKnownModel(model);
  return (
    known !== model &&
    (known === undefined || parseOrgGatewayModelId(known) !== undefined) &&
    orgGatewayModelAliases[model] !== undefined
  );
}

export function resolveGatewayModelEntry(
  modelId: string | undefined,
): GatewayModelEntry | undefined {
  if (!modelId) {
    return undefined;
  }
  const unwrappedId = isAgentModel(modelId)
    ? resolveRuntimeModel(modelId)
    : modelId;
  if (!unwrappedId) {
    return undefined;
  }
  return getGatewayModelEntry(unwrappedId);
}

export function resolveModelIdForGatewayId(
  gatewayId: string,
): string | undefined {
  let best: { modelId: string; rank: number } | undefined;
  for (const entry of getGatewayModelEntries()) {
    if (entry.gatewayId !== gatewayId) continue;
    const rank = gatewayRouteOwnerRank(entry.modelId);
    if (!best || rank < best.rank) best = { modelId: entry.modelId, rank };
  }
  return best?.modelId;
}

function gatewayRouteOwnerRank(modelId: string): number {
  const source = getModelSource(modelId);
  if (source === 'claude-managed' || source === 'codex-managed') return 0;
  if (source === 'cursor-managed' || isCursorModel(modelId)) return 2;
  return 1;
}

export function isGatewayRoutableModel(modelId: string | undefined): boolean {
  return resolveGatewayModelEntry(modelId) !== undefined;
}

export function isGatewayOnlyModel(modelId: string | undefined): boolean {
  return resolveGatewayModelEntry(modelId)?.gatewayOnly === true;
}

export function needsGatewayRoute(modelId: string | undefined): boolean {
  return (
    modelId !== undefined &&
    (modelId.includes('@') ||
      isGatewayOnlyModel(modelId) ||
      isOrgGatewayRoute(modelId) ||
      isRemovedGatewayOnlyModel(modelId) ||
      needsOwnerGatewayModelId(modelId))
  );
}

export function hasLostGatewayRoute(modelId: string | undefined): boolean {
  return (
    needsGatewayRoute(modelId) &&
    !isGatewayOnlyModel(modelId) &&
    !needsOwnerGatewayModelId(modelId)
  );
}

export function resolveGatewayToolSchemaProfile(
  modelId: string | undefined,
  aiCreditsRouted: boolean,
): AiGatewayToolSchemaProfile {
  if (!aiCreditsRouted) {
    return 'standard';
  }
  return resolveGatewayModelEntry(modelId)?.toolSchemaProfile ?? 'standard';
}

export const CODEX_NATIVE_REASONING_ROUTE_FAMILY = 'native';

export const CODEX_OLLAMA_REASONING_ROUTE_FAMILY_PREFIX = 'ollama:';

export const CODEX_GATEWAY_REASONING_ROUTE_FAMILY_PREFIX = 'gateway:';

export type CodexReasoningProviderType = 'codex' | 'ollama';

export function resolveCodexOllamaReasoningRouteFamily(
  modelId: string | undefined,
): string {
  const rawModelId = modelId ? stripOllamaModelPrefix(modelId).trim() : '';
  return `${CODEX_OLLAMA_REASONING_ROUTE_FAMILY_PREFIX}${rawModelId || 'unspecified'}`;
}

export function isGatewayReasoningRouteFamily(
  routeFamily: string | undefined,
): boolean {
  return (
    routeFamily?.startsWith(CODEX_GATEWAY_REASONING_ROUTE_FAMILY_PREFIX) ===
    true
  );
}

export function resolveCodexReasoningRouteFamily(
  modelId: string | undefined,
  aiCreditsRouted: boolean,
  providerType?: CodexReasoningProviderType,
): string {
  if (providerType === 'ollama') {
    return resolveCodexOllamaReasoningRouteFamily(modelId);
  }
  if (!aiCreditsRouted) {
    return CODEX_NATIVE_REASONING_ROUTE_FAMILY;
  }
  const gatewayId = resolveGatewayModelEntry(modelId)?.gatewayId;
  const upstreamSlug = gatewayId?.split('/')[0];
  return upstreamSlug
    ? `${CODEX_GATEWAY_REASONING_ROUTE_FAMILY_PREFIX}${upstreamSlug}`
    : `${CODEX_GATEWAY_REASONING_ROUTE_FAMILY_PREFIX}unknown:${modelId ?? 'unspecified'}`;
}

export function isRemovedGatewayOnlyModel(
  modelId: string | undefined,
  _harness?: AiGatewayHarness,
): boolean {
  void _harness;
  if (!modelId) {
    return false;
  }
  const unwrappedId = isAgentModel(modelId)
    ? resolveRuntimeModel(modelId)
    : modelId;
  return (
    !!unwrappedId &&
    getRemovedGatewayOnlyModelHarness(unwrappedId) !== undefined
  );
}

export function isUnavailableModelSelection(
  modelId: string | undefined,
  harness: AiGatewayHarness,
): boolean {
  if (!modelId) {
    return false;
  }
  const resolvedModel = isAgentModel(modelId)
    ? resolveRuntimeModel(modelId)
    : modelId;
  if (!resolvedModel || resolveKnownModel(resolvedModel) === undefined) {
    return true;
  }
  const source = getModelSource(resolvedModel);
  return (
    isRemovedGatewayOnlyModel(modelId, harness) === true ||
    (source === 'ai-gateway' &&
      resolveGatewayModelEntry(resolvedModel) === undefined)
  );
}

export function isOrgGatewayRoute(modelId: string | undefined): boolean {
  return resolveGatewayModelEntry(modelId)?.origin === 'org-gateway';
}

export function resolveOrgGatewayOrganizationId(
  modelId: string | undefined,
): string | undefined {
  const entry = resolveGatewayModelEntry(modelId);
  return entry?.origin === 'org-gateway' ? entry.organizationId : undefined;
}

export function resolveOrgGatewayAiGatewayId(
  modelId: string | undefined,
): string | undefined {
  const entry = resolveGatewayModelEntry(modelId);
  return entry?.origin === 'org-gateway' && entry.defaultAiGateway === false
    ? entry.aiGatewayId
    : undefined;
}
