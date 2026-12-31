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

export interface OrgModelGateway {
  organizationId: string;
  organizationName: string;
  baseUrl: string;
  enforced: boolean;
  modelIds: string[];
  gatewayId?: string;
  isDefault?: boolean;
}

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
    organizationName: policy.displayName || org.organizationName,
    baseUrl: policy.baseUrl,
    enforced: policy.enforced === true,
    modelIds: policy.models.map((model) => model.id),
  };
}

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

export function useOrgModelGateways(): OrgModelGateway[] | undefined {
  const { account } = useCanopyCloudAccountState();
  return account
    ? resolveOrgModelGateways(account.enforcedSettings)
    : undefined;
}

export function useRoutedPersonalModelGateway(): OrgModelGateway | null {
  const personal = usePersonalModelGateway();
  const optOuts = useModelGatewayDeviceOptOuts();
  if (!personal || personal.enforced) return personal;
  const id = normalizeUuid(personal.organizationId);
  return id !== null && optOuts?.has(id) ? null : personal;
}

export function useOrgModelGatewayList(): OrgModelGateway[] | undefined {
  const { account } = useCanopyCloudAccountState();
  const enforcedSettings = account?.enforcedSettings;
  const signedIn = account !== null && account !== undefined;
  return useMemo(
    () => (signedIn ? resolveOrgModelGatewayList(enforcedSettings) : undefined),
    [signedIn, enforcedSettings],
  );
}

export function usePersonalModelGatewayList(): OrgModelGateway[] {
  const { account } = useCanopyCloudAccountState();
  const device = useLocalModelGateway();
  const routed = effectivePersonalModelGateway(
    account ?? null,
    localModelGatewayProjection(device?.gateway, device?.gatewayKind),
  ).personalModelGateway;
  const list =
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
