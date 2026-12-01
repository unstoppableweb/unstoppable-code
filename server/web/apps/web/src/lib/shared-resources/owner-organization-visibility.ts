// ---------------------------------------------------------------------------
// CAN-2220: public (unauthenticated) surfaces must go dark when the owning org
// is tombstoned.
//
// Authenticated surfaces are already covered — deleting an org purges
// `organization_users`, and every authenticated read resolves membership — but
// public share pages have no viewer to check membership for. They gate on the
// owning org instead. Rows stay intact; they just become unreachable.
// ---------------------------------------------------------------------------

/**
 * Predicate over the owner columns every shareable resource carries
 * (`ownerOrganizationId` / `ownerOrganizationTeamId`): true for user-owned rows
 * and for org/team-owned rows whose org is still live.
 *
 * Structurally assignable to `CustomSkillWhereInput`, `SharedRunWhereInput`,
 * `SharedPlanWhereInput` and `PipelineWhereInput` — they share these columns.
 */
export const LIVE_OWNER_ORGANIZATION_FILTER = {
  OR: [
    // User-owned: no org to be tombstoned.
    { ownerOrganizationId: null, ownerOrganizationTeamId: null },
    { ownerOrganization: { deletedAt: null } },
    { ownerOrganizationTeam: { organization: { deletedAt: null } } },
  ],
};
