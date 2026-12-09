import 'server-only';
import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { prisma } from '@/lib/prisma';
import { visibleMembershipWhere } from '@/lib/teams/personal-organization';

/**
 * The viewer facts the shared artifact page hands its client (CAN-8017),
 * from the optional session. They decide display only (the user-generated
 * caption, the byline and the viewer's avatar), never access: the server
 * answers every read by its own policy.
 */
export interface SharedArtifactPageViewer {
  readonly signedIn: boolean;
  readonly userId?: string;
  readonly organizationIds: readonly string[];
  /** The signed-in person's own name and photo, for the header's avatar. */
  readonly name?: string;
  readonly image?: string | null;
}

export interface SharedArtifactPageAccess {
  readonly viewer: SharedArtifactPageViewer;
  /**
   * The signed-in visitor's internal user id, for the page's server read
   * (CAN-8018). Server-only: never handed to the client.
   */
  readonly accountUserId?: number;
}

const SIGNED_OUT: SharedArtifactPageViewer = {
  signedIn: false,
  organizationIds: [],
};

/**
 * Reads the viewer facts for this visitor; a signed-out visitor or a guest
 * reads as signed out. `null` when they cannot be read: the page answers
 * 404 then, never another visitor's verdict, and the failure is logged.
 */
export async function readSharedArtifactPageAccess(
  requestHeaders: Headers,
): Promise<SharedArtifactPageAccess | null> {
  try {
    const user = await getCanopyApiUserForWebSession(requestHeaders);
    // Guests resolve to null here, so they read as signed out.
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
