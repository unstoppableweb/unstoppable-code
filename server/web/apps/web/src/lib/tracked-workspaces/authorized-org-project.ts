import type { OrgProjectDetail } from '@canopy/protocol/org-projects';
import { prisma } from '@/lib/prisma';
import { resolveTrackedWorkspaceAccess } from './tracked-workspace-authorizer';
import { loadOrgProjectDetail } from './tracked-workspace-service';

/** Distinguishes detail-load failures from authorization failures for routes. */
export class AuthorizedOrgProjectDetailLoadError extends Error {
  constructor(readonly originalError: unknown) {
    super('The authorized organization project detail could not be loaded.');
    this.name = 'AuthorizedOrgProjectDetailLoadError';
  }
}

/**
 * Loads one project detail only after the caller has ADMINISTER access to that
 * exact organization-owned project. Creator administration remains valid for
 * a private member project; this wrapper intentionally does not impose an
 * OWNER/ADMIN role floor.
 */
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
