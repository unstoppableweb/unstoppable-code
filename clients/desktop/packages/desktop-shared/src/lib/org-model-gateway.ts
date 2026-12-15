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

/**
 * One switched-on gateway of an owner (CAN-10012). `gatewayId` is absent
 * from older servers and for the device gateway; such an owner has only its
 * default.
 */
export interface OwnerModelGatewayRoute {
  gatewayId?: string;
  displayName?: string;
  baseUrl: string;
  /** The preset a custom URL belongs to, which picks discovery and adapter. */
  gatewayKind?: AiGatewayKind;
  models: readonly ModelGatewayModel[];
}

/**
 * An owner's AI gateways. The flat fields describe the default gateway, as
 * the account's single-gateway fields do; `gateways` lists every switched-on
 * gateway, the default first. Only-mode and prompt cache passthrough are
 * owner-level and apply to all of them.
 */
export interface OrganizationModelGateway {
  organizationName: string;
  displayName?: string;
  baseUrl: string;
  /** The preset a custom URL belongs to, which picks discovery and adapter. */
  gatewayKind?: AiGatewayKind;
  enforced: boolean;
  promptCachePassthrough: boolean;
  models: readonly ModelGatewayModel[];
  unavailable: boolean;
  gateways: readonly OwnerModelGatewayRoute[];
}

/** One gateway as a route, from the policy that carries it. */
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

/**
 * The owner's gateway that serves `modelGatewayId` (a saved model's `id`,
 * unique across the owner's gateways). Undefined when no switched-on gateway
 * lists it.
 */
export function findOwnerGatewayForModel(
  gateway: OrganizationModelGateway | undefined,
  modelGatewayId: string,
): OwnerModelGatewayRoute | undefined {
  return gateway?.gateways.find((route) =>
    route.models.some((model) => model.id === modelGatewayId),
  );
}

/** The owner's gateway with this id; absent `gatewayId` names the default. */
export function findOwnerGateway(
  gateway: OrganizationModelGateway | undefined,
  gatewayId: string | undefined,
): OwnerModelGatewayRoute | undefined {
  if (!gateway) return undefined;
  if (gatewayId === undefined) return gateway.gateways[0];
  return gateway.gateways.find((route) => route.gatewayId === gatewayId);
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

/** The routable Personal gateway shape, shared by the account and the device. */
export type PersonalModelGatewayProjection = NonNullable<
  CanopyCloudAccountPublicState['personalModelGateway']
>;

/**
 * The device AI gateway applies while the account names no Personal
 * organization: signed out, a guest, or before the Personal id arrives.
 */
export function accountUsesDeviceModelGateway(
  account: { personalOrganizationId?: string | null } | null | undefined,
): boolean {
  return normalizeUuid(account?.personalOrganizationId) === null;
}

/** Project a device gateway config like the hosted account response does. */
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

/**
 * Personal organizations whose account gateway this computer doesn't use
 * (CAN-7657), saved on each desktop. "Use only my AI gateway" applies
 * everywhere, so an enforced gateway ignores it.
 */
export type ModelGatewayDeviceOptOuts = ReadonlySet<string>;

/**
 * The Personal gateway that routes for this account: the account's own, or
 * the device gateway while the account names no Personal organization. The
 * account's own is left out while this computer opts out of it.
 */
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
    // One policy per offered and switched-on gateway, the default first
    // (CAN-10011); an older server sends only the default.
    const policies = setting.policies.filter(
      (policy) => policy.kind === 'model-gateway',
    );
    const gateway = policies[0];
    const previous = byOrganization.get(organizationId);
    const gatewayKind = gateway ? gateway.gatewayKind : previous?.gatewayKind;
    const seen = new Set<string>();
    const gateways = policies.length
      ? policies
          // A repeated gateway id is the same gateway; the first wins.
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

/**
 * Every switched-on Personal gateway, the default first. Only the account's
 * own list counts, and only while it starts with the routed default: the
 * device gateway, an older server or a list that disagrees keeps one route.
 */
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

/**
 * The Personal gateway's models a new chat may default to, in default order
 * (CAN-6444). Empty unless the Personal gateway is saved, readable, and not
 * enforced (an enforced one already reaches the resolver as `orgGateway`).
 *
 * `catalogModels` is the credits-lane registry. Main adds a Personal model to
 * it only when this computer holds the gateway key, so filtering through it is
 * what limits this to models this device can actually run. Order comes from the
 * saved gateway config via `orderGatewayModelsForDefault`, matched on gateway
 * id because a registry id can carry an `@<organization>` suffix.
 *
 * The renderer seed and the main dispatch resolver both call this, so they
 * hand the shared resolver the same candidates.
 */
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
  // The default gateway first, then the others in list order (CAN-10010
  // decision 9). Within a gateway, its own default order. Model ids are
  // unique across the owner, so each saved model names one registry row.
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

/**
 * A model's tier without its version: `anthropic/claude-haiku-4.5` and
 * `anthropic/claude-haiku-5.5` share `anthropic/claude-haiku`, and
 * `openai/gpt-6.1-sol` becomes `openai/gpt-sol`. Every numeric segment goes,
 * so ids that differ only by a number share a tier (`o1` and `o3`). That is
 * fine for a helper's fallback pick, which only wants a model of similar
 * size, and is never used to match a chat's model.
 */
function modelTierKey(model: string): string | undefined {
  const key = modelIdentityKey(model, { stripVariant: true });
  return key?.replace(/[-.]?\d+(?:\.\d+)*/g, '');
}

/**
 * The Personal gateway model a background helper runs on when its configured
 * model has no way to pay (signed out, no AI Credits). `candidates` are the
 * gateway's models in default order (see `listPersonalGatewayDefaultModels`).
 *
 * Unlike a chat default this picks a different model when it must: a helper's
 * job matters more than its exact model. Models on the requested model's
 * harness qualify first; a gateway with none there (IBM Bob lists only
 * Codex-harness aliases) offers the models that can run on that harness
 * instead. Among those, closest first: the same model under the gateway's
 * id, then the same tier at another version (a Haiku title model stays a
 * Haiku), then the first in default order.
 */
export function pickPersonalGatewayHelperModel(
  model: string,
  gatewayModels: readonly string[],
): string | undefined {
  // Callers choose the Claude or Codex generator from the requested model, so
  // the pick must run on that harness: `resolveHelperInvocation` keeps it
  // there. With nothing that can, the helper is refused (and its pre-check
  // skips it) rather than handed to the wrong generator.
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
  // The newest version of the tier, as the Claude side models choose it.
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

/** The registry's harness, else the gateway route's own. */
function helperHarness(model: string): string | undefined {
  return (
    getExecutionHarnessForModel(model) ??
    resolveGatewayModelEntry(model)?.recommendedHarness
  );
}
