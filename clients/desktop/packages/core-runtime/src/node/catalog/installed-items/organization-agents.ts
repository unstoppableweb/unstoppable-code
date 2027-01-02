import type {
  CatalogConnectorScope,
  OrganizationReceipts,
} from '@canopy/protocol/canopy-core';

interface Snapshot {
  readonly items: readonly {
    readonly status: string;
    readonly agentRef?:
      | { readonly agentId: string; readonly createdByOrganization: boolean }
      | undefined;
  }[];
}

export function organizationCreatedAgentIds(
  snapshots: Iterable<Snapshot>,
): Set<string> {
  const ids = new Set<string>();
  for (const snapshot of snapshots)
    for (const item of snapshot.items)
      if (item.status === 'installed' && item.agentRef?.createdByOrganization)
        ids.add(item.agentRef.agentId);
  return ids;
}

export function heldAgentIds(snapshots: Iterable<Snapshot>): Set<string> {
  const ids = new Set<string>();
  for (const snapshot of snapshots)
    for (const item of snapshot.items)
      if (item.status === 'installed' && item.agentRef)
        ids.add(item.agentRef.agentId);
  return ids;
}

export async function organizationAllowsAgent(
  agentId: string,
  options: {
    readonly receipts: () => Promise<OrganizationReceipts>;
    readonly scope: () => Promise<CatalogConnectorScope>;
    readonly accountId: () => Promise<string | null>;
  },
): Promise<boolean> {
  const { snapshots, pendingAgentRemovals = [] } = await options.receipts();
  if (
    !pendingAgentRemovals.includes(agentId) &&
    !organizationCreatedAgentIds(snapshots).has(agentId)
  )
    return true;
  const scope = await options.scope();
  if (scope.kind === 'personal' || !scope.organizationId) return false;
  const { organizationId } = scope;
  const projectId = scope.kind === 'org-project' ? scope.orgProjectId : null;
  const accountId = await options.accountId();
  return heldAgentIds(
    snapshots.filter(
      (row) =>
        row.accountId === accountId &&
        row.scope.organizationId === organizationId &&
        row.scope.projectId === projectId,
    ),
  ).has(agentId);
}
