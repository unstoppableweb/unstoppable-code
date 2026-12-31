import 'server-only';
import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { prisma } from '@/lib/prisma';
import { visibleMembershipWhere } from '@/lib/teams/personal-organization';

export interface SharedArtifactPageViewer {
  readonly signedIn: boolean;
  readonly userId?: string;
  readonly organizationIds: readonly string[];
  readonly name?: string;
  readonly image?: string | null;
}

export interface SharedArtifactPageAccess {
  readonly viewer: SharedArtifactPageViewer;
  readonly accountUserId?: number;
}

const SIGNED_OUT: SharedArtifactPageViewer = {
  signedIn: false,
  organizationIds: [],
};

export async function readSharedArtifactPageAccess(
  requestHeaders: Headers,
): Promise<SharedArtifactPageAccess | null> {
  try {
    const user = await getCanopyApiUserForWebSession(requestHeaders);
    if (user === null) return { viewer: SIGNED_OUT };
    const memberships = await prisma.organizationUser.findMany({
      where: visibleMembershipWhere(user.id),
      select: { organization: { select: { externalId: true } } },
    });
    return {
      viewer: {
        signedIn: true,
        userId: user.externalId,
        name: user.name,
        image: user.image,
        organizationIds: memberships.map(
          (membership) => membership.organization.externalId,
        ),
      },
      accountUserId: user.id,
    };
  } catch (error) {
    loggerFor('shared-artifact-page').warn(
      'Shared artifact page access could not be evaluated',
      safeErrorMeta(error),
    );
    return null;
  }
}
