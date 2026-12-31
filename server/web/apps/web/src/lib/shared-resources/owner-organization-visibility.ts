export const LIVE_OWNER_ORGANIZATION_FILTER = {
  OR: [
    { ownerOrganizationId: null, ownerOrganizationTeamId: null },
    { ownerOrganization: { deletedAt: null } },
    { ownerOrganizationTeam: { organization: { deletedAt: null } } },
  ],
};
