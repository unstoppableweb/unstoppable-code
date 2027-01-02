import { AGENT_ROUTE_SEPARATOR, parseAgentRouteModelId } from '../agents';
import type { WorkOwner } from '../llm-gateway';
import { normalizeUuid } from '../workspace-owner';

export const ORG_GATEWAY_MODEL_ID_PATTERN =
  /^(.+)@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function orgGatewayModelId(
  modelId: string,
  organizationId: string,
): string {
  return `${modelId}@${organizationId}`;
}

export function parseOrgGatewayModelId(
  modelId: string | undefined,
): { modelId: string; organizationId: string } | undefined {
  const match = modelId ? ORG_GATEWAY_MODEL_ID_PATTERN.exec(modelId) : null;
  return match?.[1] && match[2]
    ? { modelId: match[1], organizationId: match[2] }
    : undefined;
}

export interface OwnerGatewayNames {
  readonly known: (modelId: string) => string | undefined;
  readonly listed: (
    modelId: string,
    organizationId: string,
  ) => string | undefined;
  readonly personalOrganizationId: string | null;
}

export function ownerGatewayModelId(
  modelId: string,
  owner: WorkOwner | undefined,
  names: OwnerGatewayNames,
): string {
  const route = parseAgentRouteModelId(modelId);
  if (route) {
    const baseModel = ownerGatewayModelId(route.baseModel, owner, names);
    return baseModel === route.baseModel
      ? modelId
      : `${route.agentId}${AGENT_ROUTE_SEPARATOR}${baseModel}`;
  }
  const known = names.known(modelId);
  if (known !== undefined && parseOrgGatewayModelId(known) === undefined)
    return modelId;
  const organizationId = !owner
    ? null
    : owner.kind === 'personal'
      ? names.personalOrganizationId
      : normalizeUuid(owner.organizationId);
  return (
    (organizationId === null
      ? undefined
      : names.listed(modelId, organizationId)) ??
    known ??
    modelId
  );
}
