import { gatewayHostname } from '@canopy/protocol/model-gateway/discovery';
import {
  orderGatewayModelsForDefault,
  type AiGatewayKind,
} from '@canopy/protocol/model-gateway/presets';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { ModelGatewayModel } from '@canopy/protocol/canopy-server';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';
import {
  getChatHarnessOptions,
  getExecutionHarnessForModel,
  type CanopyCloudAccountPublicState,
} from '../types';
import {
  parseOrgGatewayModelId,
  resolveGatewayModelEntry,
  resolveOrgGatewayOrganizationId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import { findEquivalentModel, modelIdentityKey } from './model-identity';

export interface OwnerModelGatewayRoute {
  gatewayId?: string;
  displayName?: string;
  baseUrl: string;
  gatewayKind?: AiGatewayKind;
  models: readonly ModelGatewayModel[];
}

export interface OrganizationModelGateway {
  organizationName: string;
  displayName?: string;
  baseUrl: string;
  gatewayKind?: AiGatewayKind;
  enforced: boolean;
  promptCachePassthrough: boolean;
  models: readonly ModelGatewayModel[];
  unavailable: boolean;
  gateways: readonly OwnerModelGatewayRoute[];
}

function gatewayRoute(policy: {
  gatewayId?: string;
  displayName?: string;
  baseUrl: string;
  gatewayKind?: AiGatewayKind;
  models: readonly ModelGatewayModel[];
}): OwnerModelGatewayRoute {
  return {
    ...(policy.gatewayId ? { gatewayId: policy.gatewayId } : {}),
    ...(policy.displayName ? { displayName: policy.displayName } : {}),
    baseUrl: policy.baseUrl,
    ...(policy.gatewayKind ? { gatewayKind: policy.gatewayKind } : {}),
    models: policy.models,
  };
}

export function findOwnerGatewayForModel(
  gateway: OrganizationModelGateway | undefined,
  modelGatewayId: string,
): OwnerModelGatewayRoute | undefined {
  return gateway?.gateways.find((route) =>
    route.models.some((model) => model.id === modelGatewayId),
  );
}

export interface ModelGatewayIndex {
  byOrganization: ReadonlyMap<string, OrganizationModelGateway>;
  accountUnavailable: boolean;
  accountId?: string;
  personalOrganizationId?: string;
  personalUnavailable?: boolean;
}

export type ModelGatewayRequirement =
  | { kind: 'unrestricted' }
  | { kind: 'enforced'; organizationIds: readonly string[] }
  | {
      kind: 'blocked';
      reason: 'account-unavailable' | 'organization-unavailable';
    };

const UNRESTRICTED: ModelGatewayRequirement = { kind: 'unrestricted' };

export function soleEnforcingOrganizationId(
  requirement: ModelGatewayRequirement,
): string | undefined {
  if (
    requirement.kind !== 'enforced' ||
    requirement.organizationIds.length !== 1
  ) {
    return undefined;
  }
  for (const organizationId of requirement.organizationIds) {
    return organizationId;
  }
  return undefined;
}

export type PersonalModelGatewayProjection = NonNullable<
  CanopyCloudAccountPublicState['personalModelGateway']
>;

export function accountUsesDeviceModelGateway(
  account: { personalOrganizationId?: string | null } | null | undefined,
): boolean {
  return normalizeUuid(account?.personalOrganizationId) === null;
}

export function localModelGatewayProjection(
  config: PersonalAiGatewayConfig | null | undefined,
  gatewayKind?: AiGatewayKind | null,
): PersonalModelGatewayProjection | null {
  const organizationId = normalizeUuid(config?.organizationId);
  if (!config?.enabled || !config.baseUrl || !organizationId) return null;
  return {
    kind: 'model-gateway',
    organizationId,
    baseUrl: config.baseUrl,
    models: config.models,
    enforced: config.onlyThisGateway,
    promptCachePassthrough: config.promptCachePassthrough,
    ...(gatewayKind ? { gatewayKind } : {}),
    ...(config.displayName ? { displayName: config.displayName } : {}),
  };
}

export type ModelGatewayDeviceOptOuts = ReadonlySet<string>;

export function effectivePersonalModelGateway(
  account: Pick<
    CanopyCloudAccountPublicState,
    'personalOrganizationId' | 'personalModelGateway'
  > | null,
  localGateway?: PersonalModelGatewayProjection | null,
  deviceOptOuts?: ModelGatewayDeviceOptOuts,
): {
  personalOrganizationId?: string;
  personalModelGateway?: PersonalModelGatewayProjection;
} {
  if (accountUsesDeviceModelGateway(account)) {
    return localGateway
      ? {
          personalOrganizationId: localGateway.organizationId,
          personalModelGateway: localGateway,
        }
      : {};
  }
  const gateway = account?.personalModelGateway;
  const optedOut =
    gateway !== undefined &&
    !gateway.enforced &&
    deviceOptOuts?.has(normalizeUuid(gateway.organizationId) ?? '') === true;
  return {
    personalOrganizationId:
      normalizeUuid(account?.personalOrganizationId) ?? undefined,
    ...(gateway && !optedOut ? { personalModelGateway: gateway } : {}),
  };
}

export function resolveModelGatewayIndex(
  account: Pick<
    CanopyCloudAccountPublicState,
    | 'account'
    | 'enforcedSettings'
    | 'modelGatewayEnforcementUnavailable'
    | 'personalOrganizationId'
    | 'personalModelGateway'
    | 'personalModelGateways'
    | 'personalModelGatewayEnforcementUnavailable'
  > | null,
  localGateway?: PersonalModelGatewayProjection | null,
  deviceOptOuts?: ModelGatewayDeviceOptOuts,
): ModelGatewayIndex {
  const byOrganization = new Map<string, OrganizationModelGateway>();
  for (const setting of account?.enforcedSettings ?? []) {
    const organizationId = normalizeUuid(setting.organizationId);
    if (!organizationId) continue;
    const policies = setting.policies.filter(
      (policy) => policy.kind === 'model-gateway',
    );
    const gateway = policies[0];
    const previous = byOrganization.get(organizationId);
    const gatewayKind = gateway ? gateway.gatewayKind : previous?.gatewayKind;
    const seen = new Set<string>();
    const gateways = policies.length
      ? policies
          .filter((policy) => {
            if (policy.gatewayId === undefined) return policy === gateway;
            if (seen.has(policy.gatewayId)) return false;
            seen.add(policy.gatewayId);
            return true;
          })
          .map(gatewayRoute)
      : (previous?.gateways ?? []);
    byOrganization.set(organizationId, {
      organizationName: gateway?.displayName ?? setting.organizationName,
      displayName: gateway?.displayName,
      baseUrl: gateway?.baseUrl ?? previous?.baseUrl ?? '',
      ...(gatewayKind ? { gatewayKind } : {}),
      enforced: gateway?.enforced ?? previous?.enforced ?? false,
      promptCachePassthrough:
        gateway?.promptCachePassthrough ??
        previous?.promptCachePassthrough ??
        true,
      models: gateway?.models ?? previous?.models ?? [],
      unavailable:
        setting.modelGatewayEnforcementUnavailable === true ||
        previous?.unavailable === true,
      gateways,
    });
  }
  const personal = effectivePersonalModelGateway(
    account,
    localGateway,
    deviceOptOuts,
  );
  const personalOrganizationId = personal.personalOrganizationId;
  const personalGateway = personal.personalModelGateway;
  if (
    personalGateway &&
    personalOrganizationId &&
    personalGateway.organizationId === personalOrganizationId
  ) {
    byOrganization.set(personalOrganizationId, {
      organizationName:
        personalGateway.displayName ?? gatewayHostname(personalGateway.baseUrl),
      displayName: personalGateway.displayName,
      baseUrl: personalGateway.baseUrl,
      ...(personalGateway.gatewayKind
        ? { gatewayKind: personalGateway.gatewayKind }
        : {}),
      models: personalGateway.models,
      enforced: personalGateway.enforced,
      promptCachePassthrough: personalGateway.promptCachePassthrough,
      unavailable: account?.personalModelGatewayEnforcementUnavailable === true,
      gateways: personalGatewayRoutes(account, personalGateway),
    });
  }
  return {
    accountId: account?.account?.id,
    personalOrganizationId,
    personalUnavailable:
      account?.personalModelGatewayEnforcementUnavailable === true,
    byOrganization,
    accountUnavailable: account?.modelGatewayEnforcementUnavailable === true,
  };
}

function personalGatewayRoutes(
  account: Pick<CanopyCloudAccountPublicState, 'personalModelGateways'> | null,
  personalGateway: PersonalModelGatewayProjection,
): readonly OwnerModelGatewayRoute[] {
  const listed = account?.personalModelGateways ?? [];
  const first = listed[0];
  if (
    first === undefined ||
    first.gatewayId === undefined ||
    first.gatewayId !== personalGateway.gatewayId ||
    listed.some(
      (route) =>
        normalizeUuid(route.organizationId) !==
        normalizeUuid(personalGateway.organizationId),
    )
  )
    return [gatewayRoute(personalGateway)];
  return listed.map(gatewayRoute);
}

export function gatewayRequirementForOwner(
  index: ModelGatewayIndex,
  owner?: WorkOwner,
): ModelGatewayRequirement {
  if (owner?.kind === 'personal') {
    if (index.personalUnavailable)
      return { kind: 'blocked', reason: 'organization-unavailable' };
    const gateway = index.personalOrganizationId
      ? index.byOrganization.get(index.personalOrganizationId)
      : undefined;
    return gateway?.enforced && index.personalOrganizationId
      ? { kind: 'enforced', organizationIds: [index.personalOrganizationId] }
      : UNRESTRICTED;
  }
  if (index.accountUnavailable) {
    return { kind: 'blocked', reason: 'account-unavailable' };
  }
  if (owner?.kind === 'organization') {
    const organizationId = normalizeUuid(owner.organizationId);
    const gateway = organizationId
      ? index.byOrganization.get(organizationId)
      : undefined;
    if (gateway?.unavailable) {
      return { kind: 'blocked', reason: 'organization-unavailable' };
    }
    return gateway?.enforced && organizationId
      ? { kind: 'enforced', organizationIds: [organizationId] }
      : UNRESTRICTED;
  }
  let unavailable = false;
  const enforcingOrganizationIds: string[] = [];
  index.byOrganization.forEach((gateway, organizationId) => {
    if (organizationId === index.personalOrganizationId) return;
    if (gateway.unavailable) unavailable = true;
    if (gateway.enforced) enforcingOrganizationIds.push(organizationId);
  });
  if (unavailable) {
    return { kind: 'blocked', reason: 'organization-unavailable' };
  }
  return enforcingOrganizationIds.length > 0
    ? { kind: 'enforced', organizationIds: enforcingOrganizationIds }
    : UNRESTRICTED;
}

export function isOrgGatewayRouteUsableByOwner(
  modelId: string | undefined,
  owner?: WorkOwner,
  personalOrganizationId?: string,
): boolean {
  const routeOrganizationId = normalizeUuid(
    resolveOrgGatewayOrganizationId(modelId),
  );
  if (!routeOrganizationId) return true;
  if (!owner) return true;
  return owner.kind === 'personal'
    ? normalizeUuid(personalOrganizationId) === routeOrganizationId
    : normalizeUuid(owner.organizationId) === routeOrganizationId;
}

export function isModelExcludedByGatewayRequirement(
  modelId: string | undefined,
  requirement: ModelGatewayRequirement,
  owner?: WorkOwner,
  personalOrganizationId?: string,
): boolean {
  if (!modelId || requirement.kind === 'blocked') return !!modelId;
  if (!isOrgGatewayRouteUsableByOwner(modelId, owner, personalOrganizationId))
    return true;
  if (requirement.kind === 'unrestricted') return false;
  const routeOrganizationId = normalizeUuid(
    resolveOrgGatewayOrganizationId(modelId),
  );
  return (
    routeOrganizationId === null ||
    !requirement.organizationIds.includes(routeOrganizationId)
  );
}

export function listPersonalGatewayDefaultModels(
  index: ModelGatewayIndex,
  catalogModels: readonly string[],
): readonly string[] {
  const organizationId = index.personalOrganizationId;
  if (!organizationId || index.personalUnavailable) return [];
  const gateway = index.byOrganization.get(organizationId);
  if (!gateway || gateway.unavailable || gateway.enforced) return [];
  const routable = listOrgGatewayModelsForOrganization(
    catalogModels,
    organizationId,
  );
  const ordered: string[] = [];
  for (const route of gateway.gateways) {
    for (const saved of orderGatewayModelsForDefault(
      route.baseUrl,
      route.gatewayKind,
      route.models,
    )) {
      const model = routable.find(
        (candidate) =>
          parseOrgGatewayModelId(candidate)?.modelId === saved.id &&
          !ordered.includes(candidate),
      );
      if (model) ordered.push(model);
    }
  }
  return ordered;
}

export function listOrgGatewayModelsForOrganization(
  models: readonly string[],
  organizationId: string,
): readonly string[] {
  const normalizedOrganizationId = normalizeUuid(organizationId);
  if (!normalizedOrganizationId) return [];
  return models.filter(
    (model) =>
      normalizeUuid(resolveOrgGatewayOrganizationId(model)) ===
      normalizedOrganizationId,
  );
}

function modelTierKey(model: string): string | undefined {
  const key = modelIdentityKey(model, { stripVariant: true });
  return key?.replace(/[-.]?\d+(?:\.\d+)*/g, '');
}

export function pickPersonalGatewayHelperModel(
  model: string,
  gatewayModels: readonly string[],
): string | undefined {
  const harness = helperHarness(model);
  const onHarness = gatewayModels.filter((candidate) => {
    const candidateHarness = helperHarness(candidate);
    return harness === 'claude' || harness === 'codex'
      ? candidateHarness === harness
      : candidateHarness === 'claude' || candidateHarness === 'codex';
  });
  const candidates =
    onHarness.length === 0 && (harness === 'claude' || harness === 'codex')
      ? gatewayModels.filter((candidate) =>
          getChatHarnessOptions(candidate).includes(harness),
        )
      : onHarness;
  if (candidates.length === 0) return undefined;
  if (candidates.includes(model)) return model;
  const same = findEquivalentModel(
    model,
    candidates.map((id) => ({ id })),
  )?.id;
  if (same) return same;
  const tier = modelTierKey(model);
  const sameTier = tier
    ? candidates
        .filter((candidate) => modelTierKey(candidate) === tier)
        .sort((left, right) =>
          right.localeCompare(left, undefined, { numeric: true }),
        )
    : [];
  return sameTier[0] ?? candidates[0];
}

function helperHarness(model: string): string | undefined {
  return (
    getExecutionHarnessForModel(model) ??
    resolveGatewayModelEntry(model)?.recommendedHarness
  );
}
