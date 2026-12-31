import { canViewOrgTranscripts } from '@canopy/protocol/settings/organization-permissions';
import { isOrganizationTranscriptBrowserEnabled } from '@/lib/feature-flags/organization-transcripts';
import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';

export interface OrgTranscriptAccess {
  userId: number;
  orgId: number;
  orgExternalId: string;
  orgName: string;
}

export async function authorizeOrgTranscriptAccess(
  userId: number,
  orgExternalId: string,
): Promise<OrgTranscriptAccess> {
  const membership = await requireMembership(userId, orgExternalId);
  assertNotPersonalOrganization(membership);
  if (
    !(await isOrganizationTranscriptBrowserEnabled(membership.orgExternalId))
  ) {
    throw new TeamServiceError(404, 'Organization not found');
  }
  if (!canViewOrgTranscripts(membership.role)) {
    throw new TeamServiceError(403, 'Only owners can view transcripts');
  }
  return {
    userId,
    orgId: membership.orgId,
    orgExternalId: membership.orgExternalId,
    orgName: membership.orgName,
  };
}

export async function tryAuthorizeOrgTranscriptAccess(
  userId: number,
  orgExternalId: string,
): Promise<OrgTranscriptAccess | null> {
  try {
    return await authorizeOrgTranscriptAccess(userId, orgExternalId);
  } catch (error) {
    if (error instanceof TeamServiceError) return null;
    throw error;
  }
}
