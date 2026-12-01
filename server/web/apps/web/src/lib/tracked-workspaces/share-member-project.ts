import {
  ShareMemberProjectRequestSchema,
  type ShareMemberProjectRequest,
  type ShareMemberProjectResult,
} from '@canopy/protocol/organizations';
import { prisma } from '@/lib/prisma';
import { resolveTrackedWorkspaceAccess } from './tracked-workspace-authorizer';
import { loadOrgProjectDetail } from './tracked-workspace-service';
import { replaceGrants } from './tracked-workspace-mutations';
import {
  trackedWorkspaceNotFound,
  TrackedWorkspaceServiceError,
} from './errors';
const invalid = (message: string) =>
  new TrackedWorkspaceServiceError(400, message, 'invalid_request');
const conflict = (message: string) =>
  new TrackedWorkspaceServiceError(409, message, 'conflict');

/** Preserve the current grants; a concurrent edit is a conflict, never overwritten. */
export async function shareMemberProjectWithOrganization(
  actor: { id: number },
  request: ShareMemberProjectRequest,
): Promise<ShareMemberProjectResult> {
  if (!ShareMemberProjectRequestSchema.safeParse(request).success)
    throw invalid('Invalid sharing request');
  const access = await resolveTrackedWorkspaceAccess(
    actor,
    request.projectId,
    'ADMINISTER',
  );
  if (!access.ok || !access.membership || access.workspace.source !== 'MEMBER')
    throw trackedWorkspaceNotFound();
  const current = await loadOrgProjectDetail(
    prisma,
    access.workspace.id,
    actor.id,
    true,
    access.capabilities.manageCloud,
  );
  if (
    current.visibility === 'organization' &&
    current.grants.some((grant) => grant.principal.type === 'organization')
  ) {
    return {
      projectId: request.projectId,
      visibility: 'organization',
      authorizationVersion: current.authorizationVersion,
    };
  }
  if (current.authorizationVersion !== request.authorizationVersion)
    throw conflict('The project access changed since you last loaded it');
  const updated = await replaceGrants(
    actor,
    request.projectId,
    {
      authorizationVersion: request.authorizationVersion,
      confirmShare: true,
      grants: [
        ...current.grants.filter(
          (grant) => grant.principal.type !== 'organization',
        ),
        { principal: { type: 'organization' }, defaultListed: false },
      ],
    },
    access.membership.organizationExternalId,
  );
  return {
    projectId: request.projectId,
    visibility: 'organization',
    authorizationVersion: updated.authorizationVersion,
  };
}
