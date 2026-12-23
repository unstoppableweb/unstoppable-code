import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import { gatewayHostname } from '@canopy/protocol/model-gateway/discovery';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { ModelGatewayModel } from '@canopy/protocol/canopy-server';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import {
  AI_GATEWAY_MODELS,
  getExecutionHarnessForModel,
  type CanopyCloudAccountPublicState,
  type ChatModel,
} from '@canopy/desktop-shared/types';
import {
  accountUsesDeviceModelGateway,
  findOwnerGateway,
  gatewayRequirementForOwner,
  isModelExcludedByGatewayRequirement,
  isOrgGatewayRouteUsableByOwner,
  listOrgGatewayModelsForOrganization,
  localModelGatewayProjection,
  resolveModelGatewayIndex,
  soleEnforcingOrganizationId,
  type PersonalModelGatewayProjection,
  type OrganizationModelGateway,
  type OwnerModelGatewayRoute,
  type ModelGatewayDeviceOptOuts,
  type ModelGatewayIndex,
  type ModelGatewayRequirement,
} from '@canopy/desktop-shared/lib/org-model-gateway';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import { resolveOrgGatewayOrganizationId } from '@canopy/execution-engine/lib/gateway-model-availability';
import { getObservabilityService } from '../observability';
import {
  readCanopyCloudAccountWithStatus,
  toPublicCanopyCloudAccountState,
} from './canopy-cloud-account-store';
import { updateOrgGatewayModelCatalog } from './model-config';
import { hasUsableModelGatewayCredential } from './model-gateway-credential-store';
import { getModelGatewayMarkerFilePath } from './paths';
import { writeFileAtomically } from './atomic-file';
import { persistedMarkerMatches } from './persisted-marker';
import { shouldRecordUnknownEnforcementOwner } from '../agents/work-owner';
import { modelGatewayAccountFields } from '@canopy/desktop-shared/lib/org-enforced-parsing';
import { readLocalModelGatewaySnapshot } from './local-model-gateway-store';
import { MODEL_GATEWAY_OWNED_CUSTODY } from './model-gateway-owned-custody';
import {
  hasUsableModelGatewayCredentialInCustody,
  readModelGatewayDeviceSnapshot,
} from '../canopy-runtime/model-gateway-custody-callers';
import { readModelGatewayDeviceOptOutsForRouting } from './model-gateway-device-use';
import { setModelGatewayEgressOrigins } from '../local-only/gateway-egress-origin';

interface ModelGatewayMarkerFile {
  version: 1;
  personalOrganizationId?: string;
  personalGatewayEnforced?: boolean;
  personalModelGateway?: CanopyCloudAccountPublicState['personalModelGateway'];
  orgEnforced: boolean;
  governedOrganizationIds?: string[];
  ungovernedOrganizationIds?: string[];
}

export type ModelGatewayAccountUpdate =
  | {
      changed: false;
      changedOrganizationIds: readonly string[];
      catalogChanged?: boolean;
    }
  | {
      changed: true;
      catalogChanged?: boolean;
      changedOrganizationIds: readonly string[] | 'all';
      personalOrganizationIds?: readonly string[];
    };

let currentIndex: ModelGatewayIndex = resolveModelGatewayIndex(null);

/** Log a device gateway read failure once until a read succeeds again. */
let localProjectionFailureLogged = false;

export type LocalModelGatewayProjectionRead =
  | { ok: true; projection: PersonalModelGatewayProjection | null }
  | { ok: false };

/**
 * The device gateway's routable projection, or `ok: false` when the device
 * store can't be read. Policy callers keep the last known only-mode on
 * failure instead of reading it as no device gateway.
 */
export async function readLocalModelGatewayProjectionStatus(): Promise<LocalModelGatewayProjectionRead> {
  try {
    const { gateway, gatewayKind } = MODEL_GATEWAY_OWNED_CUSTODY
      ? await readModelGatewayDeviceSnapshot()
      : await readLocalModelGatewaySnapshot();
    const projection = localModelGatewayProjection(gateway, gatewayKind);
    localProjectionFailureLogged = false;
    return { ok: true, projection };
  } catch (error) {
    if (!localProjectionFailureLogged) {
      localProjectionFailureLogged = true;
      // eslint-disable-next-line no-console
      console.warn('[model-gateway] device AI gateway read failed:', error);
    }
    return { ok: false };
  }
}

/**
 * The device gateway's routable projection, or null. For routing only: a
 * read failure is no device gateway, so it never grants a route.
 */
export async function readLocalModelGatewayProjection(): Promise<PersonalModelGatewayProjection | null> {
  const read = await readLocalModelGatewayProjectionStatus();
  return read.ok ? read.projection : null;
}
let markerCache: ModelGatewayMarkerFile | null = null;
/**
 * The Personal gateways this computer holds a key for, each as
 * `organizationId`, gateway and URL, when that key was saved for the
 * gateway's current URL.
 */
let personalKeyEndpoints: ReadonlySet<string> = new Set();
/** Latest key refresh; an older one that finishes later is dropped. */
let personalKeyRefresh = 0;
let markerWriteQueue: Promise<void> = Promise.resolve();
const UNKNOWN_OWNER_DIAGNOSTIC_INTERVAL_MS = 5 * 60 * 1000;
const unknownOwnerDiagnostics = new Map<string, number>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry) => {
    const normalized = normalizeUuid(entry);
    return normalized ? [normalized] : [];
  });
}

function normalizeMarker(value: unknown): ModelGatewayMarkerFile {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.orgEnforced !== 'boolean'
  ) {
    return { version: 1, orgEnforced: false };
  }
  const governedOrganizationIds = normalizeIds(value.governedOrganizationIds);
  const ungovernedOrganizationIds = normalizeIds(
    value.ungovernedOrganizationIds,
  );
  return {
    version: 1,
    orgEnforced: value.orgEnforced,
    personalOrganizationId:
      normalizeUuid(value.personalOrganizationId) ?? undefined,
    personalGatewayEnforced: value.personalGatewayEnforced === true,
    ...modelGatewayAccountFields(value),
    ...(governedOrganizationIds === undefined
      ? {}
      : { governedOrganizationIds }),
    ...(ungovernedOrganizationIds === undefined
      ? {}
      : { ungovernedOrganizationIds }),
  };
}

async function readMarker(): Promise<ModelGatewayMarkerFile> {
  if (markerCache) return markerCache;
  try {
    markerCache = normalizeMarker(
      JSON.parse(
        await readFile(getModelGatewayMarkerFilePath(), 'utf8'),
      ) as unknown,
    );
  } catch {
    markerCache = { version: 1, orgEnforced: false };
  }
  return markerCache;
}

function markerForAccount(
  account: Pick<
    CanopyCloudAccountPublicState,
    'organizations' | 'personalModelGateway'
  > | null,
  index: ModelGatewayIndex,
): ModelGatewayMarkerFile {
  const governanceByOrganization = new Map<string, boolean>();
  for (const organization of account?.organizations ?? []) {
    const organizationId = normalizeUuid(organization.id);
    if (organizationId) {
      governanceByOrganization.set(organizationId, index.accountUnavailable);
    }
  }
  index.byOrganization.forEach((gateway, organizationId) => {
    if (organizationId === index.personalOrganizationId) return;
    governanceByOrganization.set(
      organizationId,
      index.accountUnavailable || gateway.enforced || gateway.unavailable,
    );
  });
  const governedOrganizationIds: string[] = [];
  const ungovernedOrganizationIds: string[] = [];
  governanceByOrganization.forEach((governed, organizationId) =>
    (governed ? governedOrganizationIds : ungovernedOrganizationIds).push(
      organizationId,
    ),
  );
  return {
    version: 1,
    personalOrganizationId: index.personalOrganizationId,
    personalGatewayEnforced:
      index.personalUnavailable ||
      (index.personalOrganizationId
        ? index.byOrganization.get(index.personalOrganizationId)?.enforced
        : false),
    // Only while it routes here: this computer may opt out of it (CAN-7657).
    personalModelGateway:
      index.personalOrganizationId !== undefined &&
      index.byOrganization.has(index.personalOrganizationId)
        ? account?.personalModelGateway
        : undefined,
    orgEnforced: index.accountUnavailable || governedOrganizationIds.length > 0,
    governedOrganizationIds,
    ungovernedOrganizationIds,
  };
}

/** Admission observes the persisted projection after its effective route read. */
export function settleModelGatewayMarkerWrites(): Promise<void> {
  return markerWriteQueue;
}

function writeMarker(marker: ModelGatewayMarkerFile): void {
  if (JSON.stringify(markerCache) === JSON.stringify(marker)) return;
  markerCache = marker;
  const path = getModelGatewayMarkerFilePath();
  const contents = `${JSON.stringify(
    { ...marker, updatedAt: new Date().toISOString() },
    null,
    2,
  )}\n`;
  markerWriteQueue = markerWriteQueue
    .then(async () => {
      // A fresh start's cache is empty; don't restamp an unchanged file.
      if (await persistedMarkerMatches(path, marker)) return;
      await mkdir(dirname(path), { recursive: true });
      await writeFileAtomically(path, contents, {
        encoding: 'utf8',
        mode: 0o600,
      });
    })
    .catch(() => {
      if (markerCache === marker) markerCache = null;
    });
}

function recordDiagnostic(
  kind: 'model_gateway_read_failed' | 'model_enforcement_owner_unknown',
  reason: string,
  error?: unknown,
): void {
  const errorMessage =
    error instanceof Error
      ? error.message
      : error === undefined
        ? undefined
        : (JSON.stringify(error) ?? 'Unknown error');
  try {
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind,
      reason,
      ...(errorMessage === undefined ? {} : { error: errorMessage }),
    });
  } catch {
    // Diagnostics are best effort and may never weaken the boundary.
  }
}

function recordUnknownOwner(
  owner: WorkOwner | undefined,
  callSite: string,
): void {
  if (!shouldRecordUnknownEnforcementOwner(owner)) return;
  const now = Date.now();
  const lastRecordedAt = unknownOwnerDiagnostics.get(callSite);
  if (
    lastRecordedAt !== undefined &&
    now >= lastRecordedAt &&
    now - lastRecordedAt < UNKNOWN_OWNER_DIAGNOSTIC_INTERVAL_MS
  )
    return;
  unknownOwnerDiagnostics.set(callSite, now);
  recordDiagnostic('model_enforcement_owner_unknown', callSite);
}

function requirementFromMarker(
  marker: ModelGatewayMarkerFile,
  owner: WorkOwner | undefined,
): ModelGatewayRequirement {
  if (owner?.kind === 'personal')
    return marker.personalGatewayEnforced
      ? { kind: 'blocked', reason: 'account-unavailable' }
      : { kind: 'unrestricted' };
  const hasLists =
    marker.governedOrganizationIds !== undefined ||
    marker.ungovernedOrganizationIds !== undefined;
  if (!hasLists) {
    return marker.orgEnforced
      ? { kind: 'blocked', reason: 'account-unavailable' }
      : { kind: 'unrestricted' };
  }
  if (owner?.kind !== 'organization') {
    return { kind: 'blocked', reason: 'account-unavailable' };
  }
  const organizationId = normalizeUuid(owner.organizationId);
  return organizationId &&
    marker.ungovernedOrganizationIds?.includes(organizationId)
    ? { kind: 'unrestricted' }
    : { kind: 'blocked', reason: 'organization-unavailable' };
}

function endpointKey(
  organizationId: string,
  gatewayId: string | undefined,
  baseUrl: string,
): string {
  return JSON.stringify([
    organizationId,
    gatewayId ?? null,
    normalizeModelGatewayBaseUrl(baseUrl) ?? baseUrl,
  ]);
}

/**
 * The label a gateway's models show under: the default keeps the owner's
 * (its name, else the organization's or its host); another gateway uses its
 * own unique name, else its host.
 */
function gatewayLabel(
  gateway: OrganizationModelGateway,
  route: OwnerModelGatewayRoute,
  isDefault: boolean,
): string {
  if (isDefault) return gateway.organizationName;
  return route.displayName ?? gatewayHostname(route.baseUrl);
}

function catalogGateways(
  index: ModelGatewayIndex,
): Parameters<typeof updateOrgGatewayModelCatalog>[0] {
  const gateways: Array<{
    organizationId: string;
    organizationName: string;
    gatewayId?: string;
    isDefault?: boolean;
    baseUrl: string;
    gatewayKind?: AiGatewayKind;
    models: readonly ModelGatewayModel[];
    promptCachePassthrough: boolean;
    personal?: boolean;
  }> = [];
  index.byOrganization.forEach((gateway, organizationId) => {
    if (gateway.unavailable || !gateway.baseUrl) return;
    const personal = organizationId === index.personalOrganizationId;
    gateway.gateways.forEach((route, position) => {
      if (!route.baseUrl) return;
      // Without a key for its current URL, a personal gateway can't send
      // from this computer. "Use only my AI gateways" still blocks other
      // models through the requirement; the picker offers adding the key.
      if (
        personal &&
        !personalKeyEndpoints.has(
          endpointKey(organizationId, route.gatewayId, route.baseUrl),
        )
      )
        return;
      gateways.push({
        organizationId,
        personal,
        organizationName: gatewayLabel(gateway, route, position === 0),
        ...(route.gatewayId ? { gatewayId: route.gatewayId } : {}),
        isDefault: position === 0,
        baseUrl: route.baseUrl,
        ...(route.gatewayKind ? { gatewayKind: route.gatewayKind } : {}),
        models: route.models,
        promptCachePassthrough: gateway.promptCachePassthrough,
      });
    });
  });
  return gateways;
}

type ModelGatewayAccountInput = Pick<
  CanopyCloudAccountPublicState,
  | 'account'
  | 'enforcedSettings'
  | 'modelGatewayEnforcementUnavailable'
  | 'organizations'
  | 'personalOrganizationId'
  | 'personalModelGateway'
  | 'personalModelGateways'
  | 'personalModelGatewayEnforcementUnavailable'
>;

/**
 * The gateway base URLs the account record itself names: every organization
 * `model-gateway` policy across all memberships, and the Personal gateway
 * while it is on. Reads the account argument only, never the resolved index,
 * so the device gateway and `localGateway` are excluded. A policy the parser
 * marked unavailable carries no policy entry and contributes nothing.
 */
function accountModelGatewayBaseUrls(
  account: ModelGatewayAccountInput | null,
): string[] {
  if (account === null) return [];
  const baseUrls: string[] = [];
  for (const settings of account.enforcedSettings ?? []) {
    for (const policy of settings.policies) {
      if (policy.kind === 'model-gateway') baseUrls.push(policy.baseUrl);
    }
  }
  const personal = account.personalModelGateway?.baseUrl;
  if (personal !== undefined) baseUrls.push(personal);
  for (const gateway of account.personalModelGateways ?? [])
    baseUrls.push(gateway.baseUrl);
  return baseUrls;
}

export function setCurrentModelGatewayAccount(
  account: ModelGatewayAccountInput | null,
  localGateway: PersonalModelGatewayProjection | null = null,
  deviceOptOuts?: ModelGatewayDeviceOptOuts,
): ModelGatewayAccountUpdate {
  const next = resolveModelGatewayIndex(account, localGateway, deviceOptOuts);
  const allOrganizationIds = new Set<string>();
  currentIndex.byOrganization.forEach((_gateway, organizationId) =>
    allOrganizationIds.add(organizationId),
  );
  next.byOrganization.forEach((_gateway, organizationId) =>
    allOrganizationIds.add(organizationId),
  );
  const catalogChanged = Array.from(allOrganizationIds).some(
    (id) =>
      JSON.stringify(currentIndex.byOrganization.get(id)) !==
      JSON.stringify(next.byOrganization.get(id)),
  );
  const personalOrganizationIds = [
    currentIndex.personalOrganizationId,
    next.personalOrganizationId,
  ].filter((id): id is string => id !== undefined);
  const executionPolicy = (
    gateway: OrganizationModelGateway | undefined,
  ): Record<string, unknown> | undefined =>
    gateway
      ? {
          baseUrl: gateway.baseUrl,
          // A new kind changes the adapter the route needs.
          gatewayKind: gateway.gatewayKind,
          enforced: gateway.enforced,
          promptCachePassthrough: gateway.promptCachePassthrough,
          models: gateway.models,
          unavailable: gateway.unavailable,
          // Every gateway's URL, kind and models route sessions too.
          gateways: gateway.gateways.map((route) => ({
            gatewayId: route.gatewayId,
            baseUrl: route.baseUrl,
            gatewayKind: route.gatewayKind,
            models: route.models,
          })),
        }
      : undefined;
  const changedOrganizationIds = Array.from(allOrganizationIds).filter(
    (organizationId) =>
      JSON.stringify(
        executionPolicy(currentIndex.byOrganization.get(organizationId)),
      ) !==
      JSON.stringify(executionPolicy(next.byOrganization.get(organizationId))),
  );
  const accountChanged =
    currentIndex.accountId !== next.accountId ||
    currentIndex.accountUnavailable !== next.accountUnavailable ||
    currentIndex.personalUnavailable !== next.personalUnavailable;
  currentIndex = next;
  // Self-host egress: the origins this account record names (a no-op in
  // other builds). Replaces the list, so a signed-out or null account clears.
  setModelGatewayEgressOrigins(accountModelGatewayBaseUrls(account));
  writeMarker(markerForAccount(account, next));
  if (accountChanged || catalogChanged) {
    updateOrgGatewayModelCatalog(catalogGateways(next));
  }
  return accountChanged
    ? { changed: true, changedOrganizationIds: 'all', personalOrganizationIds }
    : changedOrganizationIds.length > 0
      ? { changed: true, changedOrganizationIds, personalOrganizationIds }
      : { changed: false, changedOrganizationIds: [], catalogChanged };
}

/**
 * Re-reads whether this computer has a key for the personal gateway's current
 * URL. Returns true when that changed, so the caller can republish the model
 * registry.
 */
export async function refreshPersonalGatewayKey(): Promise<boolean> {
  const refresh = ++personalKeyRefresh;
  const organizationId = currentIndex.personalOrganizationId;
  const routes = organizationId
    ? (currentIndex.byOrganization.get(organizationId)?.gateways ?? [])
    : [];
  const next = new Set<string>();
  for (const route of routes) {
    if (!organizationId || !route.baseUrl) continue;
    try {
      if (
        await (
          MODEL_GATEWAY_OWNED_CUSTODY
            ? hasUsableModelGatewayCredentialInCustody
            : hasUsableModelGatewayCredential
        )(organizationId, route.baseUrl, route.gatewayId)
      )
        next.add(endpointKey(organizationId, route.gatewayId, route.baseUrl));
    } catch {
      // Unreadable secure storage holds no usable key.
    }
  }
  if (
    refresh !== personalKeyRefresh ||
    (next.size === personalKeyEndpoints.size &&
      Array.from(next).every((key) => personalKeyEndpoints.has(key)))
  )
    return false;
  personalKeyEndpoints = next;
  updateOrgGatewayModelCatalog(catalogGateways(currentIndex));
  return true;
}

export async function getModelGatewayRequirementForOwner(
  owner: WorkOwner | undefined,
  callSite = 'unknown',
): Promise<ModelGatewayRequirement> {
  recordUnknownOwner(owner, callSite);
  const enforcementOwner = owner;
  const result = await readCanopyCloudAccountWithStatus();
  if (result.status === 'ok') {
    const account = toPublicCanopyCloudAccountState(result.entry);
    const local = await readLocalModelGatewayProjectionStatus();
    // An unreadable device gateway matters only while it routes Personal
    // work; then the marker's only-mode decides, and is not rewritten.
    if (local.ok || !accountUsesDeviceModelGateway(account)) {
      // An unknown "Use on this computer" choice counts the optional hosted
      // Personal gateway as off; every other policy is the current account's.
      const index = resolveModelGatewayIndex(
        account,
        local.ok ? local.projection : null,
        await readModelGatewayDeviceOptOutsForRouting(account),
      );
      // Only the account applier advances the shared index: an admission read
      // must not consume the diff before session invalidation processes it.
      writeMarker(markerForAccount(account, index));
      return gatewayRequirementForOwner(index, enforcementOwner);
    }
    recordDiagnostic('model_gateway_read_failed', 'device-gateway-read-error');
  } else {
    recordDiagnostic(
      'model_gateway_read_failed',
      result.status === 'unavailable'
        ? 'safe-storage-unavailable'
        : 'account-read-error',
      result.status === 'error' ? result.error : undefined,
    );
  }
  const marker = await readMarker();
  return requirementFromMarker(marker, enforcementOwner);
}

/**
 * The gateway index the account applier last advanced. The default-model
 * resolver reads the Personal gateway's saved model order from it (CAN-6444).
 */
export function getCurrentModelGatewayIndex(): ModelGatewayIndex {
  return currentIndex;
}

/**
 * The kind of the gateway this account routes for an organization at this
 * URL, for a key check. `gatewayId` names the gateway, since two can share a
 * URL; omitted means the default. Undefined when the gateway isn't routed
 * here or now sits at another URL.
 */
export function currentModelGatewayKind(
  organizationId: string,
  baseUrl: string,
  gatewayId?: string,
): AiGatewayKind | undefined {
  const id = normalizeUuid(organizationId);
  const route = findOwnerGateway(
    id ? currentIndex.byOrganization.get(id) : undefined,
    gatewayId,
  );
  if (!route?.baseUrl) return undefined;
  return normalizeModelGatewayBaseUrl(route.baseUrl) ===
    normalizeModelGatewayBaseUrl(baseUrl)
    ? route.gatewayKind
    : undefined;
}

export function getCurrentModelGatewayRequirementForOwner(
  owner: WorkOwner | undefined,
): ModelGatewayRequirement {
  return gatewayRequirementForOwner(currentIndex, owner);
}

export function isModelExcludedByCurrentGatewayRequirement(
  modelId: string | undefined,
  owner: WorkOwner | undefined,
): boolean {
  const enforcementOwner = owner;
  return isModelExcludedByGatewayRequirement(
    modelId,
    gatewayRequirementForOwner(currentIndex, enforcementOwner),
    enforcementOwner,
    currentIndex.personalOrganizationId,
  );
}

function organizationName(organizationId: string | undefined): string {
  return (
    (organizationId
      ? currentIndex.byOrganization.get(organizationId)?.organizationName
      : undefined) ?? 'Your organization'
  );
}

export async function checkModelGatewayRoute(
  modelId: string | undefined,
  owner: WorkOwner | undefined,
): Promise<{ ok: true; orgRoute: boolean } | { ok: false; message: string }> {
  const enforcementOwner = owner;
  const requirement = await getModelGatewayRequirementForOwner(
    owner,
    'checkModelGatewayRoute',
  );
  const routeOrganizationId = normalizeUuid(
    resolveOrgGatewayOrganizationId(modelId),
  );
  if (
    !isOrgGatewayRouteUsableByOwner(
      modelId,
      enforcementOwner,
      currentIndex.personalOrganizationId,
    )
  ) {
    return {
      ok: false,
      message:
        'This model belongs to another AI gateway. Choose another model.',
    };
  }
  if (requirement.kind === 'blocked') {
    return {
      ok: false,
      message:
        enforcementOwner?.kind === 'personal'
          ? "Couldn't load your AI gateway settings."
          : `Couldn't load ${organizationName(
              enforcementOwner?.kind === 'organization'
                ? enforcementOwner.organizationId
                : undefined,
            ).replace(/^Your /, 'your ')}'s AI gateway settings.`,
    };
  }
  if (
    isModelExcludedByGatewayRequirement(
      modelId,
      requirement,
      enforcementOwner,
      currentIndex.personalOrganizationId,
    )
  ) {
    const requiredOrganizationId = soleEnforcingOrganizationId(requirement);
    return {
      ok: false,
      message:
        enforcementOwner?.kind === 'personal'
          ? 'Use a model from your AI gateway to send this.'
          : `${organizationName(
              requiredOrganizationId,
            )} allows only models from its AI gateway. Choose one to send this.`,
    };
  }
  return { ok: true, orgRoute: routeOrganizationId !== null };
}

export async function resolveHelperModelForEnforcedGateway(
  model: ChatModel | undefined,
  owner: WorkOwner | undefined,
): Promise<ChatModel | undefined> {
  const enforcementOwner = owner;
  const requirement = await getModelGatewayRequirementForOwner(
    owner,
    'resolveHelperModelForEnforcedGateway',
  );
  if (requirement.kind !== 'enforced') return model;
  if (
    model &&
    !isOrgGatewayRouteUsableByOwner(
      model,
      enforcementOwner,
      currentIndex.personalOrganizationId,
    )
  ) {
    return undefined;
  }
  if (
    model &&
    !isModelExcludedByGatewayRequirement(
      model,
      requirement,
      enforcementOwner,
      currentIndex.personalOrganizationId,
    )
  ) {
    return model;
  }
  if (!enforcementOwner && requirement.organizationIds.length > 1) {
    recordUnknownOwner(
      undefined,
      'resolveHelperModelForEnforcedGateway:multiple',
    );
    return model;
  }
  const organizationId = soleEnforcingOrganizationId(requirement);
  if (!organizationId) return model;
  const orgModels = listOrgGatewayModelsForOrganization(
    AI_GATEWAY_MODELS,
    organizationId,
  );
  if (orgModels.length === 0) return model;
  const harness = model ? getExecutionHarnessForModel(model) : undefined;
  return (
    orgModels.find(
      (candidate) => getExecutionHarnessForModel(candidate) === harness,
    ) ?? orgModels[0]
  );
}
