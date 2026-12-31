import {
  TOOL_ACCESS,
  type ConnectionPolicy,
  type HostedMcpServer,
  type PolicyCatalogEntry,
  type PolicyToolCatalog,
  type ToolAccess,
  type ToolGroup,
} from './contract';
import { expandPolicyTools } from './connection-policy';
import type { OrganizationExternalAgentAccess } from '../../../generated/client';

const ORGANIZATION_LANE_TOOLS: ReadonlySet<string> = new Set([
  'digests_list',
  'digests_get',
  'digests_settings_get',
  'digests_settings_update',
  'digests_request',
  'digests_sharing_set',
  'usage_get',
  'usage_credits_get',
  'usage_credits_ledger_list',
  'billing_get',
  'billing_invoices_list',
]);

const ORGANIZATION_GROUPS: ReadonlySet<ToolGroup> = new Set([
  'org',
  'library',
  'work',
  'memory',
  'tasks',
]);
const ACCOUNT_SCOPED_TOOLS: ReadonlySet<string> = new Set([
  'org_list',
  'library_catalog_search',
  'repository_list',
  'host_list',
  'host_get',
]);

export function isOrganizationAddressableTool(
  entry: Pick<PolicyCatalogEntry, 'name' | 'group'>,
): boolean {
  if (ACCOUNT_SCOPED_TOOLS.has(entry.name)) return false;
  return (
    ORGANIZATION_LANE_TOOLS.has(entry.name) ||
    ORGANIZATION_GROUPS.has(entry.group)
  );
}

export type OrganizationExternalAgentAccessWire =
  | 'allowed'
  | 'read_only'
  | 'not_allowed';

export const EXTERNAL_AGENT_ACCESS_TO_WIRE = {
  ALLOWED: 'allowed',
  READ_ONLY: 'read_only',
  NOT_ALLOWED: 'not_allowed',
} as const satisfies Record<
  OrganizationExternalAgentAccess,
  OrganizationExternalAgentAccessWire
>;

const EXTERNAL_AGENT_ACCESS_FROM_WIRE = {
  allowed: 'ALLOWED',
  read_only: 'READ_ONLY',
  not_allowed: 'NOT_ALLOWED',
} as const satisfies Record<
  OrganizationExternalAgentAccessWire,
  OrganizationExternalAgentAccess
>;

export function isOrganizationExternalAgentAccessWire(
  value: unknown,
): value is OrganizationExternalAgentAccessWire {
  return (
    value === 'allowed' || value === 'read_only' || value === 'not_allowed'
  );
}

export function externalAgentAccessFromWire(
  value: OrganizationExternalAgentAccessWire,
): OrganizationExternalAgentAccess {
  return EXTERNAL_AGENT_ACCESS_FROM_WIRE[value];
}

export function policyCoversOrganization(
  policy: ConnectionPolicy,
  organizationExternalId: string,
): 'all' | 'selected' | null {
  if (policy.organizations.mode === 'all') return 'all';
  return policy.organizations.organizationIds.includes(organizationExternalId)
    ? 'selected'
    : null;
}

export function organizationToolAccess(
  policy: ConnectionPolicy,
  server: HostedMcpServer,
  catalog: PolicyToolCatalog,
  organizationExternalId: string,
): Array<{ name: string; access: ToolAccess }> {
  if (policyCoversOrganization(policy, organizationExternalId) === null) {
    return [];
  }
  const override = policy.organizations.overrides.find(
    (entry) => entry.organizationId === organizationExternalId,
  );
  const ceiling =
    override === undefined
      ? TOOL_ACCESS.length - 1
      : TOOL_ACCESS.indexOf(override.access);
  const enabled = new Set(expandPolicyTools(policy, server, catalog));
  return catalog
    .filter(
      (entry) =>
        enabled.has(entry.name) &&
        entry.servers.includes(server) &&
        isOrganizationAddressableTool(entry) &&
        TOOL_ACCESS.indexOf(entry.access) <= ceiling,
    )
    .map((entry) => ({ name: entry.name, access: entry.access }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function policyReachesOrganizations(
  policy: ConnectionPolicy,
  server: HostedMcpServer,
  catalog: PolicyToolCatalog,
): boolean {
  const byName = new Map(catalog.map((entry) => [entry.name, entry] as const));
  return expandPolicyTools(policy, server, catalog).some((name) => {
    const entry = byName.get(name);
    return entry !== undefined && isOrganizationAddressableTool(entry);
  });
}
