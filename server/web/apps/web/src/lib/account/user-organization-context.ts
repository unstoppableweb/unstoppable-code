interface OrganizationMembershipRow {
  organizationId: number;
  role?: 'OWNER' | 'ADMIN' | 'MEMBER';
  organization: { externalId: string; personalOwnerUserId?: number | null };
}

interface OrganizationTeamMembershipRow {
  organizationTeamId: number;
  organizationTeam: {
    organizationId: number;
    externalId: string;
  };
}

export interface UserOrganizationContextSource {
  id?: number;
  organizationUsers?: readonly OrganizationMembershipRow[];
  organizationTeamUsers?: readonly OrganizationTeamMembershipRow[];
}

export interface UserOrganizationContext {
  personalOrganizationId: number | null;
  personalOrganizationExternalId: string | null;
  organizationIds: number[];
  organizationManagementIds: number[];
  organizationExternalIds: string[];
  organizationTeamIds: number[];
  organizationTeamExternalIds: string[];
}

export function projectUserOrganizationContext(
  user: UserOrganizationContextSource,
): UserOrganizationContext {
  const organizationMemberships = [...(user.organizationUsers ?? [])].sort(
    (left, right) => left.organizationId - right.organizationId,
  );
  const organizationIds = organizationMemberships.map(
    (membership) => membership.organizationId,
  );
  const organizationExternalIds = organizationMemberships.map(
    (membership) => membership.organization.externalId,
  );
  const organizationIdSet = new Set(organizationIds);
  const liveTeamMemberships = [...(user.organizationTeamUsers ?? [])]
    .filter((membership) =>
      organizationIdSet.has(membership.organizationTeam.organizationId),
    )
    .sort((left, right) => left.organizationTeamId - right.organizationTeamId);

  const personal = organizationMemberships.find(
    (m) =>
      user.id !== undefined && m.organization.personalOwnerUserId === user.id,
  );
  return {
    personalOrganizationId: personal?.organizationId ?? null,
    personalOrganizationExternalId: personal?.organization.externalId ?? null,
    organizationIds,
    organizationManagementIds: organizationMemberships
      .filter(({ role }) => role === 'OWNER' || role === 'ADMIN')
      .map(({ organizationId }) => organizationId),
    organizationExternalIds,
    organizationTeamIds: liveTeamMemberships.map(
      (membership) => membership.organizationTeamId,
    ),
    organizationTeamExternalIds: liveTeamMemberships.map(
      (membership) => membership.organizationTeam.externalId,
    ),
  };
}
