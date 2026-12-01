/** Ownership and time predicates shared by viewer evidence and admin participation. */
export function recentDataSharingWindow(now: Date) {
  return { gte: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000), lte: now };
}
export function organizationDataSharingOwner(organizationId: number) {
  return {
    OR: [
      {
        ownerType: 'ORGANIZATION' as const,
        ownerOrganizationId: organizationId,
      },
      { ownerType: 'TEAM' as const, ownerOrganizationTeam: { organizationId } },
    ],
  };
}
export const PRESENT_TRANSCRIPT_BODY = {
  OR: [{ encryptedBody: { not: null } }, { bodyArchiveKey: { not: null } }],
};
