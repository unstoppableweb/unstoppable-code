import { canViewOrgTranscripts } from '@canopy/protocol/settings/organization-permissions';
import { isOrganizationTranscriptBrowserEnabled } from '@/lib/feature-flags/organization-transcripts';
import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';

/** The organization an owner may read transcripts in, after every check. */
export interface OrgTranscriptAccess {
  userId: number;
  orgId: number;
  orgExternalId: string;
  orgName: string;
}

/**
 * The one choke point for reading organization transcripts. Checks, in order:
 * membership (404, also for an unknown or soft-deleted org), not Personal
 * (404), the release flag (404, so a disabled feature isn't revealed), and the
 * owner role (403). Every entry point calls it on every request.
 */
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

/** Like `authorizeOrgTranscriptAccess`, but answers null instead of throwing. */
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
