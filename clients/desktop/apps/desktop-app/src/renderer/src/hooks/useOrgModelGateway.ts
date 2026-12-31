import { useMemo } from 'react';
import { useCanopyCloudAccountState } from './useCanopyCloudAccountState';
import { useLocalModelGateway } from './useLocalModelGateway';
import { useModelGatewayDeviceOptOuts } from './useModelGatewayDeviceOptOuts';
import {
  effectivePersonalModelGateway,
  localModelGatewayProjection,
} from '@canopy/desktop-shared/lib/org-model-gateway';
import type {
  CanopyAccountResponse,
  CanopyOrgEnforcedSettings,
  ModelGatewayEnforcedPolicy,
} from '@canopy/protocol/canopy-server';
import { gatewayHostname } from '@canopy/protocol/model-gateway/discovery';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';

/**
 * One organization's model gateway, flattened for renderer surfaces (the
 * credential blocks in Settings, the picker's own section, the composer
 * banner).
 */
export interface OrgModelGateway {
  organizationId: string;
  organizationName: string;
  baseUrl: string;
  /** True when this gateway is the ONLY route for that org's work. */
  enforced: boolean;
  /** Selection ids of the models this org declared. */
  modelIds: string[];
  /**
   * The gateway in the owner's list (CAN-10012), when the account names it.
   * Absent for a single gateway from an older server or this device's.
   */
  gatewayId?: string;
  /** False for an owner's gateway other than its default. */
  isDefault?: boolean;
}

/**
 * Every organization gateway, one entry per gateway (CAN-10012): each
 * organization's in its own order, the default first. A gateway other than
 * the default goes by its own name, else its host.
 */
export function resolveOrgModelGatewayList(
  enforcedSettings: CanopyOrgEnforcedSettings[] | null | undefined,
): OrgModelGateway[] {
  const gateways: OrgModelGateway[] = [];
  const seenOrganizations = new Set<string>();
  for (const org of enforcedSettings ?? []) {
    const key = normalizeUuid(org.organizationId) ?? org.organizationId;
    if (seenOrganizations.has(key)) continue;
    const policies = org.policies.filter(
      (candidate): candidate is ModelGatewayEnforcedPolicy =>
        candidate.kind === 'model-gateway',
    );
    if (policies.length === 0) continue;
    seenOrganizations.add(key);
    const seenGateways = new Set<string>();
    policies.forEach((policy, position) => {
      if (policy.gatewayId !== undefined) {
        if (seenGateways.has(policy.gatewayId)) return;
        seenGateways.add(policy.gatewayId);
      } else if (position > 0) return;
      const entry = flatten(org, policy);
      gateways.push({
        ...entry,
        ...(position === 0
          ? {}
          : {
              organizationName:
                policy.displayName || gatewayHostname(policy.baseUrl),
            }),
        ...(policy.gatewayId ? { gatewayId: policy.gatewayId } : {}),
        isDefault: position === 0,
      });
    });
  }
  return gateways;
}

/**
 * Every switched-on Personal gateway, the default first (CAN-10012). The
 * account's list counts only while it starts with the routed default; the
 * device gateway and an older server give the one.
 */
export function resolvePersonalModelGatewayList(
  personal: CanopyAccountResponse['personalModelGateway'] | null | undefined,
  list: CanopyAccountResponse['personalModelGateways'] | null | undefined,
): OrgModelGateway[] {
  const single = resolvePersonalModelGateway(personal);
  if (!single || !personal) return [];
  const first = list?.[0];
  if (
    !list ||
    first?.gatewayId === undefined ||
    first.gatewayId !== personal.gatewayId
  )
    return [{ ...single, isDefault: true }];
  return list.map((gateway, position) => ({
    organizationId: gateway.organizationId,
    organizationName: gateway.displayName || gatewayHostname(gateway.baseUrl),
    baseUrl: gateway.baseUrl,
    enforced: gateway.enforced === true,
    modelIds: gateway.models.map((model) => model.id),
    ...(gateway.gatewayId ? { gatewayId: gateway.gatewayId } : {}),
    isDefault: position === 0,
  }));
}

/**
 * Every organization's gateway in an account's enforced settings, one per org
 * (its first declaration), in account order.
 *
 * Each gateway applies only to its own organization's work, so there is no
 * account-wide pick: callers choose by owner with {@link selectGatewayForOwner}.
 *
 * Exported for testing and for callers that already hold an account.
 */
export function resolveOrgModelGateways(
  enforcedSettings: CanopyOrgEnforcedSettings[] | null | undefined,
): OrgModelGateway[] {
  const gateways: OrgModelGateway[] = [];
  const seen = new Set<string>();
  for (const org of enforcedSettings ?? []) {
    const key = normalizeUuid(org.organizationId) ?? org.organizationId;
    if (seen.has(key)) continue;
    const policy = org.policies.find(
      (candidate): candidate is ModelGatewayEnforcedPolicy =>
        candidate.kind === 'model-gateway',
    );
    if (!policy) continue;
    seen.add(key);
    gateways.push(flatten(org, policy));
  }
  return gateways;
}

function flatten(
  org: CanopyOrgEnforcedSettings,
  policy: ModelGatewayEnforcedPolicy,
): OrgModelGateway {
  return {
    organizationId: org.organizationId,
    // A gateway's own name wins over its organization's.
    organizationName: policy.displayName || org.organizationName,
    baseUrl: policy.baseUrl,
    enforced: policy.enforced === true,
    modelIds: policy.models.map((model) => model.id),
  };
}

/**
 * The account's enabled Personal gateway, named by its display name or
 * hostname. Kept apart from the organization gateways: Personal only mode
 * applies to Personal work and never joins another organization's policy.
 */
export function resolvePersonalModelGateway(
  personal: CanopyAccountResponse['personalModelGateway'] | null | undefined,
): OrgModelGateway | null {
  if (!personal) return null;
  return {
    organizationId: personal.organizationId,
    organizationName: personal.displayName || gatewayHostname(personal.baseUrl),
    baseUrl: personal.baseUrl,
    enforced: personal.enforced === true,
    modelIds: personal.models.map((model) => model.id),
  };
}

function sameOrganization(left: string, right: string): boolean {
  return (
    (normalizeUuid(left) ?? left.toLowerCase()) ===
    (normalizeUuid(right) ?? right.toLowerCase())
  );
}

/** The gateway of `organizationId`, or `null` when that org declares none. */
export function findGatewayForOrganization(
  gateways: readonly OrgModelGateway[],
  organizationId: string,
): OrgModelGateway | null {
  return (
    gateways.find((gateway) =>
      sameOrganization(gateway.organizationId, organizationId),
    ) ?? null
  );
}

/**
 * The gateway that governs `owner`'s work.
 *
 * - Personal work: none. No org gateway applies to it.
 * - Organization work: that org's gateway, never another org's.
 * - Unknown owner (org projects off, context not hydrated): the first
 *   ENFORCING gateway, because under the legacy union every enforcing org
 *   applies. An additive gateway is not a requirement, so it is not picked.
 */
export function selectGatewayForOwner(
  gateways: readonly OrgModelGateway[],
  owner: WorkOwner | undefined,
): OrgModelGateway | null {
  if (owner?.kind === 'personal') return null;
  if (owner?.kind === 'organization') {
    return findGatewayForOrganization(gateways, owner.organizationId);
  }
  return gateways.find((gateway) => gateway.enforced) ?? null;
}

/**
 * Settings order: the selected context's organization first, then the rest
 * by name, so the gateway the member is working under is the one on top.
 */
export function orderGatewaysForContext(
  gateways: readonly OrgModelGateway[],
  selectedOrganizationId: string | undefined,
): OrgModelGateway[] {
  const isSelected = (gateway: OrgModelGateway): boolean =>
    selectedOrganizationId !== undefined &&
    sameOrganization(gateway.organizationId, selectedOrganizationId);
  return [...gateways].sort((left, right) => {
    const selectedDelta = Number(isSelected(right)) - Number(isSelected(left));
    if (selectedDelta !== 0) return selectedDelta;
    return left.organizationName.localeCompare(right.organizationName);
  });
}

/**
 * Read every org gateway the member has, re-reading whenever preferences
 * change — the same signal the model catalog store uses to notice a new
 * account snapshot.
 *
 * Returns `undefined` while the first read is in flight so callers can tell
 * "not loaded yet" from "no gateway", and `[]` once we know there is none. A
 * failed read is reported as `[]`: this hook drives affordances, never
 * enforcement, which lives in the main-process session guard.
 */
export function useOrgModelGateways(): OrgModelGateway[] | undefined {
  const { account } = useCanopyCloudAccountState();
  return account
    ? resolveOrgModelGateways(account.enforcedSettings)
    : undefined;
}

/**
 * {@link resolvePersonalModelGateway} for the current account, kept current:
 * the account's own, or the device AI gateway while the account names no
 * Personal organization (signed out or a guest).
 */
/**
 * {@link usePersonalModelGateway}, without a gateway this computer opts out
 * of (CAN-7644). "Use only my AI gateway" keeps it. For surfaces about
 * sending here, such as the key banner; settings still show the gateway.
 */
export function useRoutedPersonalModelGateway(): OrgModelGateway | null {
  const personal = usePersonalModelGateway();
  const optOuts = useModelGatewayDeviceOptOuts();
  if (!personal || personal.enforced) return personal;
  const id = normalizeUuid(personal.organizationId);
  return id !== null && optOuts?.has(id) ? null : personal;
}

/** Every organization gateway for the current account, one per gateway. */
export function useOrgModelGatewayList(): OrgModelGateway[] | undefined {
  const { account } = useCanopyCloudAccountState();
  const enforcedSettings = account?.enforcedSettings;
  const signedIn = account !== null && account !== undefined;
  // Stable across renders, so composer memos keyed on it hold.
  return useMemo(
    () => (signedIn ? resolveOrgModelGatewayList(enforcedSettings) : undefined),
    [signedIn, enforcedSettings],
  );
}

/** Every switched-on Personal gateway for the current account. */
export function usePersonalModelGatewayList(): OrgModelGateway[] {
  const { account } = useCanopyCloudAccountState();
  const device = useLocalModelGateway();
  const routed = effectivePersonalModelGateway(
    account ?? null,
    localModelGatewayProjection(device?.gateway, device?.gatewayKind),
  ).personalModelGateway;
  const list =
    // Only the account's own list: the device gateway is single.
    routed && account?.personalModelGateway === routed
      ? account.personalModelGateways
      : undefined;
  return useMemo(
    () => resolvePersonalModelGatewayList(routed, list),
    [routed, list],
  );
}

export function usePersonalModelGateway(): OrgModelGateway | null {
  const { account } = useCanopyCloudAccountState();
  const device = useLocalModelGateway();
  return resolvePersonalModelGateway(
    effectivePersonalModelGateway(
      account ?? null,
      localModelGatewayProjection(device?.gateway, device?.gatewayKind),
    ).personalModelGateway,
  );
}
