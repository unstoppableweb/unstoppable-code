export type ConnectorScope =
  | {
      readonly kind: 'org-project';
      readonly organizationId: string;
      readonly orgProjectId: string;
    }
  | {
      readonly kind: 'org-workspace';
      readonly organizationId?: string;
    }
  | { readonly kind: 'personal' };

export type ConnectorScopeOwnership =
  | {
      readonly authority: 'ok';
      readonly owner?: {
        readonly type: 'organization';
        readonly organizationId: string;
        readonly projectId?: string;
      };
    }
  | { readonly authority: 'absent' | 'unreadable' };

export const PERSONAL_CONNECTOR_SCOPE: ConnectorScope = { kind: 'personal' };

export function connectorScopeForOwnership(
  read: ConnectorScopeOwnership,
): ConnectorScope {
  if (read.authority !== 'ok')
    return read.authority === 'absent'
      ? PERSONAL_CONNECTOR_SCOPE
      : { kind: 'org-workspace' };
  const owner = read.owner;
  if (owner?.type !== 'organization') return PERSONAL_CONNECTOR_SCOPE;
  return owner.projectId
    ? {
        kind: 'org-project',
        organizationId: owner.organizationId,
        orgProjectId: owner.projectId,
      }
    : { kind: 'org-workspace', organizationId: owner.organizationId };
}
