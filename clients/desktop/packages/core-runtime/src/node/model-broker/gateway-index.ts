import type {
  CanopyAccountResponse,
  CanopyOrgEnforcedSettings,
  ModelGatewayEnforcedPolicy,
  ModelGatewayModel,
} from '@canopy/protocol/canopy-server';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';
import { gatewayHostname } from '@canopy/protocol/model-gateway/discovery';
import {
  orgGatewayModelId,
  type OwnerGatewayNames,
} from '@canopy/protocol/model-gateway/owner-model';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import type { CloudAccountRecord } from '../cloud-account/record';
import {
  accountUsesDeviceModelGateway,
  modelGatewayOwnerFields,
  type ModelGatewayOwnerFields,
} from '../vault/model-gateway-document';

export interface DaemonModelGatewayRoute {
  readonly gatewayId?: string;
  readonly displayName?: string;
  readonly baseUrl: string;
  readonly gatewayKind?: AiGatewayKind;
  readonly models: readonly ModelGatewayModel[];
}

export interface DaemonOrganizationModelGateway {
  readonly organizationName: string;
  readonly displayName?: string;
  readonly baseUrl: string;
  readonly gatewayKind?: AiGatewayKind;
  readonly enforced: boolean;
  readonly promptCachePassthrough: boolean;
  readonly models: readonly ModelGatewayModel[];
  readonly unavailable: boolean;
  readonly gateways: readonly DaemonModelGatewayRoute[];
}

export interface DaemonModelGatewayIndex {
  readonly byOrganization: ReadonlyMap<string, DaemonOrganizationModelGateway>;
  readonly accountUnavailable: boolean;
  readonly accountId?: string;
  readonly personalOrganizationId?: string;
  readonly personalUnavailable?: boolean;
}

export type DaemonModelGatewayRequirement =
  | { readonly kind: 'unrestricted' }
  | { readonly kind: 'enforced'; readonly organizationIds: readonly string[] }
  | {
      readonly kind: 'blocked';
      readonly reason: 'account-unavailable' | 'organization-unavailable';
    };

export type DaemonPersonalModelGateway = NonNullable<
  CanopyAccountResponse['personalModelGateway']
>;

export type DaemonModelGatewayAccount = Pick<
  ModelGatewayOwnerFields,
  | 'accountId'
  | 'enforcedSettings'
  | 'personalOrganizationId'
  | 'personalModelGateway'
  | 'personalModelGateways'
  | 'personalModelGatewayEnforcementUnavailable'
> & { readonly modelGatewayEnforcementUnavailable: boolean };

export function daemonModelGatewayAccount(
  record: CloudAccountRecord,
): DaemonModelGatewayAccount {
  const owner = modelGatewayOwnerFields(record);
  const personalUnavailable =
    owner.personalModelGatewayEnforcementUnavailable === true ||
    record.entry.personalModelGatewayEnforcementUnavailable === true;
  return {
    ...owner,
    ...(personalUnavailable
      ? { personalModelGatewayEnforcementUnavailable: true }
      : {}),
    modelGatewayEnforcementUnavailable:
      record.modelGatewayEnforcementUnavailable,
  };
}

export type DaemonModelGatewayDeviceOptOuts = ReadonlySet<string>;

export function daemonLocalModelGatewayProjection(
  config: PersonalAiGatewayConfig | null | undefined,
  gatewayKind?: AiGatewayKind | null,
): DaemonPersonalModelGateway | null {
  if (!config?.enabled || !config.baseUrl) return null;
  const organizationId = normalizeUuid(config.organizationId);
  if (organizationId === null) return null;
  const projection: DaemonPersonalModelGateway = {
    kind: 'model-gateway',
    organizationId,
    baseUrl: config.baseUrl,
    models: config.models,
    enforced: config.onlyThisGateway,
    promptCachePassthrough: config.promptCachePassthrough,
  };
  if (gatewayKind) projection.gatewayKind = gatewayKind;
  if (config.displayName) projection.displayName = config.displayName;
  return projection;
}

export function effectiveDaemonPersonalModelGateway(
  account: DaemonModelGatewayAccount | null,
  localGateway?: DaemonPersonalModelGateway | null,
  deviceOptOuts?: DaemonModelGatewayDeviceOptOuts,
): {
  readonly personalOrganizationId?: string;
  readonly personalModelGateway?: DaemonPersonalModelGateway;
} {
  if (accountUsesDeviceModelGateway(account)) {
    if (!localGateway) return {};
    return {
      personalOrganizationId: localGateway.organizationId,
      personalModelGateway: localGateway,
    };
  }
  const personalOrganizationId =
    normalizeUuid(account?.personalOrganizationId) ?? undefined;
  const own = account?.personalModelGateway;
  const kept =
    own === undefined ||
    own.enforced ||
    deviceOptOuts?.has(normalizeUuid(own.organizationId) ?? '') !== true;
  return own !== undefined && kept
    ? { personalOrganizationId, personalModelGateway: own }
    : { personalOrganizationId };
}

function routeOf(
  policy: Pick<
    DaemonModelGatewayRoute,
    'gatewayId' | 'displayName' | 'baseUrl' | 'gatewayKind' | 'models'
  >,
): DaemonModelGatewayRoute {
  const route: {
    -readonly [
      Key in keyof DaemonModelGatewayRoute
    ]: DaemonModelGatewayRoute[Key];
  } = { baseUrl: policy.baseUrl, models: policy.models };
  if (policy.gatewayId) route.gatewayId = policy.gatewayId;
  if (policy.displayName) route.displayName = policy.displayName;
  if (policy.gatewayKind) route.gatewayKind = policy.gatewayKind;
  return route;
}

function organizationRoutes(
  policies: readonly ModelGatewayEnforcedPolicy[],
): DaemonModelGatewayRoute[] {
  const named = new Set<string>();
  const routes: DaemonModelGatewayRoute[] = [];
  policies.forEach((policy, position) => {
    if (policy.gatewayId === undefined) {
      if (position === 0) routes.push(routeOf(policy));
      return;
    }
    if (named.has(policy.gatewayId)) return;
    named.add(policy.gatewayId);
    routes.push(routeOf(policy));
  });
  return routes;
}

function organizationEntry(
  setting: CanopyOrgEnforcedSettings,
  earlier: DaemonOrganizationModelGateway | undefined,
): DaemonOrganizationModelGateway {
  const policies = setting.policies.filter(
    (policy): policy is ModelGatewayEnforcedPolicy =>
      policy.kind === 'model-gateway',
  );
  const lead = policies[0];
  const unavailable =
    setting.modelGatewayEnforcementUnavailable === true ||
    earlier?.unavailable === true;
  if (lead === undefined) {
    return {
      organizationName: setting.organizationName,
      baseUrl: earlier?.baseUrl ?? '',
      ...(earlier?.gatewayKind ? { gatewayKind: earlier.gatewayKind } : {}),
      enforced: earlier?.enforced ?? false,
      promptCachePassthrough: earlier?.promptCachePassthrough ?? true,
      models: earlier?.models ?? [],
      unavailable,
      gateways: earlier?.gateways ?? [],
    };
  }
  return {
    organizationName: lead.displayName ?? setting.organizationName,
    ...(lead.displayName === undefined
      ? {}
      : { displayName: lead.displayName }),
    baseUrl: lead.baseUrl,
    ...(lead.gatewayKind ? { gatewayKind: lead.gatewayKind } : {}),
    enforced: lead.enforced,
    promptCachePassthrough: lead.promptCachePassthrough,
    models: lead.models,
    unavailable,
    gateways: organizationRoutes(policies),
  };
}

function personalRoutes(
  account: DaemonModelGatewayAccount | null,
  routed: DaemonPersonalModelGateway,
): DaemonModelGatewayRoute[] {
  const listed = account?.personalModelGateways ?? [];
  const head = listed[0];
  const owner = normalizeUuid(routed.organizationId);
  const agrees =
    head?.gatewayId !== undefined &&
    head.gatewayId === routed.gatewayId &&
    listed.every((route) => normalizeUuid(route.organizationId) === owner);
  return agrees ? listed.map(routeOf) : [routeOf(routed)];
}

export function resolveDaemonModelGatewayIndex(
  account: DaemonModelGatewayAccount | null,
  localGateway?: DaemonPersonalModelGateway | null,
  deviceOptOuts?: DaemonModelGatewayDeviceOptOuts,
): DaemonModelGatewayIndex {
  const byOrganization = new Map<string, DaemonOrganizationModelGateway>();
  for (const setting of account?.enforcedSettings ?? []) {
    const organizationId = normalizeUuid(setting.organizationId);
    if (organizationId === null) continue;
    byOrganization.set(
      organizationId,
      organizationEntry(setting, byOrganization.get(organizationId)),
    );
  }
  const { personalOrganizationId, personalModelGateway: personal } =
    effectiveDaemonPersonalModelGateway(account, localGateway, deviceOptOuts);
  const personalUnavailable =
    account?.personalModelGatewayEnforcementUnavailable === true;
  if (
    personal !== undefined &&
    personalOrganizationId !== undefined &&
    personal.organizationId === personalOrganizationId
  ) {
    byOrganization.set(personalOrganizationId, {
      organizationName:
        personal.displayName ?? gatewayHostname(personal.baseUrl),
      ...(personal.displayName === undefined
        ? {}
        : { displayName: personal.displayName }),
      baseUrl: personal.baseUrl,
      ...(personal.gatewayKind ? { gatewayKind: personal.gatewayKind } : {}),
      models: personal.models,
      enforced: personal.enforced,
      promptCachePassthrough: personal.promptCachePassthrough,
      unavailable: personalUnavailable,
      gateways: personalRoutes(account, personal),
    });
  }
  return {
    byOrganization,
    accountUnavailable: account?.modelGatewayEnforcementUnavailable === true,
    ...(account?.accountId ? { accountId: account.accountId } : {}),
    ...(personalOrganizationId === undefined ? {} : { personalOrganizationId }),
    personalUnavailable,
  };
}

const UNRESTRICTED: DaemonModelGatewayRequirement = { kind: 'unrestricted' };

const enforcedBy = (
  organizationIds: readonly string[],
): DaemonModelGatewayRequirement =>
  organizationIds.length > 0
    ? { kind: 'enforced', organizationIds }
    : UNRESTRICTED;

export function daemonGatewayRequirementForOwner(
  index: DaemonModelGatewayIndex,
  owner?: WorkOwner,
): DaemonModelGatewayRequirement {
  if (owner?.kind === 'personal') {
    if (index.personalUnavailable)
      return { kind: 'blocked', reason: 'organization-unavailable' };
    const personal = index.personalOrganizationId;
    return enforcedBy(
      personal !== undefined && index.byOrganization.get(personal)?.enforced
        ? [personal]
        : [],
    );
  }
  if (index.accountUnavailable)
    return { kind: 'blocked', reason: 'account-unavailable' };
  if (owner?.kind === 'organization') {
    const organizationId = normalizeUuid(owner.organizationId);
    const gateway =
      organizationId === null
        ? undefined
        : index.byOrganization.get(organizationId);
    if (gateway?.unavailable)
      return { kind: 'blocked', reason: 'organization-unavailable' };
    return enforcedBy(
      organizationId !== null && gateway?.enforced ? [organizationId] : [],
    );
  }
  const others = [...index.byOrganization].filter(
    ([organizationId]) => organizationId !== index.personalOrganizationId,
  );
  if (others.some(([, gateway]) => gateway.unavailable))
    return { kind: 'blocked', reason: 'organization-unavailable' };
  return enforcedBy(
    others
      .filter(([, gateway]) => gateway.enforced)
      .map(([organizationId]) => organizationId),
  );
}

export function findDaemonOwnerGateway(
  gateway: DaemonOrganizationModelGateway | undefined,
  gatewayId: string | undefined,
): DaemonModelGatewayRoute | undefined {
  if (gatewayId === undefined) return gateway?.gateways[0];
  return gateway?.gateways.find((route) => route.gatewayId === gatewayId);
}

export function isSameDaemonGatewayRoute(
  left: DaemonModelGatewayRoute,
  right: DaemonModelGatewayRoute,
): boolean {
  return left.gatewayId === right.gatewayId && left.baseUrl === right.baseUrl;
}

export interface DaemonGatewayModel {
  readonly modelId: string;
  readonly organizationId: string;
  readonly route: DaemonModelGatewayRoute;
  readonly model: ModelGatewayModel;
  readonly promptCachePassthrough: boolean;
}

const isGatewayCatalogModel = (model: ModelGatewayModel): boolean =>
  !model.id.startsWith('ollama-');

function catalogRoutes(index: DaemonModelGatewayIndex): Array<{
  readonly organizationId: string;
  readonly gateway: DaemonOrganizationModelGateway;
  readonly route: DaemonModelGatewayRoute;
}> {
  return [...index.byOrganization]
    .filter(([, gateway]) => !gateway.unavailable && gateway.baseUrl !== '')
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([organizationId, gateway]) =>
      gateway.gateways
        .filter((route) => route.baseUrl !== '')
        .map((route) => ({ organizationId, gateway, route })),
    );
}

export function listDaemonGatewayModels(
  index: DaemonModelGatewayIndex,
): DaemonGatewayModel[] {
  const listed = new Map<string, DaemonGatewayModel>();
  for (const { organizationId, gateway, route } of catalogRoutes(index))
    for (const model of route.models.filter(isGatewayCatalogModel)) {
      const modelId = orgGatewayModelId(model.id, organizationId);
      if (listed.has(modelId)) continue;
      listed.set(modelId, {
        modelId,
        organizationId,
        route,
        model,
        promptCachePassthrough: gateway.promptCachePassthrough,
      });
    }
  return [...listed.values()];
}

export function resolveDaemonGatewayModel(
  index: DaemonModelGatewayIndex,
  modelId: string,
  isReserved: (bareId: string) => boolean = () => false,
): DaemonGatewayModel | undefined {
  const models = listDaemonGatewayModels(index);
  const exact = models.find((candidate) => candidate.modelId === modelId);
  if (exact !== undefined || isReserved(modelId)) return exact;
  const listing = catalogRoutes(index).flatMap(({ organizationId, route }) =>
    route.models
      .filter((model) => isGatewayCatalogModel(model) && model.id === modelId)
      .map(() => organizationId),
  );
  const [organizationId] = listing;
  if (listing.length !== 1 || organizationId === undefined) return undefined;
  return models.find(
    (candidate) =>
      candidate.modelId === orgGatewayModelId(modelId, organizationId),
  );
}

export function daemonOwnerGatewayNames(
  index: DaemonModelGatewayIndex,
  reserved: (modelId: string) => string | undefined,
): OwnerGatewayNames {
  const listed = new Set(
    listDaemonGatewayModels(index).map(({ modelId }) => modelId),
  );
  return {
    known: (modelId) =>
      reserved(modelId) ?? resolveDaemonGatewayModel(index, modelId)?.modelId,
    listed: (modelId, organizationId) => {
      const scoped = orgGatewayModelId(modelId, organizationId);
      return listed.has(scoped) ? scoped : undefined;
    },
    personalOrganizationId: normalizeUuid(index.personalOrganizationId),
  };
}

export function isDaemonGatewayModelUsableByOwner(
  index: DaemonModelGatewayIndex,
  modelId: string | undefined,
  owner?: WorkOwner,
  isReserved?: (bareId: string) => boolean,
): boolean {
  const routed =
    modelId === undefined
      ? undefined
      : resolveDaemonGatewayModel(index, modelId, isReserved);
  if (routed === undefined || owner === undefined) return true;
  const ownerOrganizationId =
    owner.kind === 'personal'
      ? normalizeUuid(index.personalOrganizationId)
      : normalizeUuid(owner.organizationId);
  return ownerOrganizationId === routed.organizationId;
}
