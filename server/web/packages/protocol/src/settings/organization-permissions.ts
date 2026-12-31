import type { OrganizationRole } from './organization';
import type { OrganizationSettingsSubtab } from './routes';

export class TeamServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'TeamServiceError';
  }
}

export function roleRank(role: OrganizationRole): number {
  switch (role) {
    case 'OWNER':
      return 3;
    case 'ADMIN':
      return 2;
    case 'MEMBER':
      return 1;
  }
}

export function canEditOrg(role: OrganizationRole): boolean {
  return roleRank(role) >= roleRank('ADMIN');
}

export function canManageSubTeams(role: OrganizationRole): boolean {
  return roleRank(role) >= roleRank('ADMIN');
}

export function canManageProjects(role: OrganizationRole): boolean {
  return roleRank(role) >= roleRank('ADMIN');
}

export function canViewOrgTranscripts(role: OrganizationRole): boolean {
  return role === 'OWNER';
}

export function canManageMembers(role: OrganizationRole): boolean {
  return roleRank(role) >= roleRank('ADMIN');
}

export function canViewUsageStats(
  viewerRole: OrganizationRole,
  minRole: OrganizationRole,
): boolean {
  return roleRank(viewerRole) >= roleRank(minRole);
}

export function canEditUsageStatsConfig(role: OrganizationRole): boolean {
  return canEditOrg(role);
}

export function canEditOrgEnforcedSettings(role: OrganizationRole): boolean {
  return canEditOrg(role);
}

export function canEditMemorySettings(role: OrganizationRole): boolean {
  return canEditOrg(role);
}

export function canAssignRole(
  actorRole: OrganizationRole,
  currentRole: OrganizationRole,
  newRole: OrganizationRole,
): boolean {
  return (
    actorRole === 'OWNER' ||
    (actorRole === 'ADMIN' && currentRole !== 'OWNER' && newRole !== 'OWNER')
  );
}

export function canRemoveMember(
  actorRole: OrganizationRole,
  targetRole: OrganizationRole,
): boolean {
  return (
    canManageMembers(actorRole) && roleRank(actorRole) > roleRank(targetRole)
  );
}

export function assertNotLastOwner(params: {
  targetIsOwner: boolean;
  ownerCount: number;
}): void {
  if (params.targetIsOwner && params.ownerCount <= 1) {
    throw new TeamServiceError(
      409,
      'An organization must always have at least one owner',
    );
  }
}

export interface OrganizationSettingsSubtabAccess {
  readonly aiGatewayEnabled?: boolean;
  readonly viewerRole: OrganizationRole;
  readonly lapsed: boolean;
  readonly billingEnabled: boolean;
  readonly canViewUsageStats: boolean;
  readonly externalAgentsPolicy: boolean;
  readonly personal: boolean;
}

export function visibleOrganizationSettingsSubtabs(
  access: OrganizationSettingsSubtabAccess,
): OrganizationSettingsSubtab[] {
  if (access.personal)
    return canAccessAiGatewaySettings(access) ? ['ai-gateway'] : [];
  const canEdit = canEditOrg(access.viewerRole);
  const healthy = !access.lapsed;
  const visible: OrganizationSettingsSubtab[] = [];
  if (canEdit) visible.push('general');
  if (
    (healthy && canEditOrgEnforcedSettings(access.viewerRole)) ||
    access.externalAgentsPolicy
  )
    visible.push('policies');
  visible.push('project-defaults');
  if (canEdit) visible.push('integrations');
  if (
    (healthy && canEditUsageStatsConfig(access.viewerRole)) ||
    access.canViewUsageStats
  )
    visible.push('usage');
  if (healthy && canAccessAiGatewaySettings(access)) visible.push('ai-gateway');
  if (access.billingEnabled && canEdit) visible.push('billing');
  return visible;
}

export function canAccessAiGatewaySettings(
  access: Pick<
    OrganizationSettingsSubtabAccess,
    'aiGatewayEnabled' | 'viewerRole'
  >,
): boolean {
  return access.aiGatewayEnabled === true && canEditOrg(access.viewerRole);
}
