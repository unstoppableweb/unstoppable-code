import type { OrgProjectDetail } from '@canopy/protocol/org-projects';
import { prisma } from '@/lib/prisma';
import { resolveTrackedWorkspaceAccess } from './tracked-workspace-authorizer';
import { loadOrgProjectDetail } from './tracked-workspace-service';

export class AuthorizedOrgProjectDetailLoadError extends Error {
  constructor(readonly originalError: unknown) {
    super('The authorized organization project detail could not be loaded.');
    this.name = 'AuthorizedOrgProjectDetailLoadError';
  }
}

export async function loadAuthorizedOrgProjectDetail(
  actor: { id: number },
  organizationExternalId: string,
  projectExternalId: string,
): Promise<OrgProjectDetail | null> {
  const access = await resolveTrackedWorkspaceAccess(
    actor,
    projectExternalId,
    'ADMINISTER',
  );
  if (
    !access.ok ||
    access.membership?.organizationExternalId !== organizationExternalId
  ) {
    return null;
  }

  try {
    return await loadOrgProjectDetail(
      prisma,
      access.workspace.id,
      actor.id,
      true,
      access.capabilities.manageCloud,
    );
  } catch (error) {
    throw new AuthorizedOrgProjectDetailLoadError(error);
  }
}
