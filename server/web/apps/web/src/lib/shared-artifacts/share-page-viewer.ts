import 'server-only';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { safeErrorMeta } from '@canopy/backend-logging';
import { buildApiUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { variation } from '@/lib/feature-flags/server';
import { isSharedArtifactsEnabledForAnonymousVisitor } from '@/lib/feature-flags/shared-artifacts';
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
  /** `canopySharedArtifacts` for this visitor; false when it can't be evaluated. */
  readonly enabled: boolean;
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
 * Evaluates the rollout flag for this visitor (an anonymous context when
 * signed out or a guest, as the operations route does) and reads the viewer
 * facts. Auth or flag failures answer disabled, never another visitor's
 * verdict, and are logged.
 */
export async function readSharedArtifactPageAccess(
  requestHeaders: Headers,
): Promise<SharedArtifactPageAccess> {
  const key = CLIENT_FEATURE_FLAGS.canopySharedArtifacts.key;
  try {
    const user = await getCanopyApiUserForWebSession(requestHeaders);
    // Guests resolve to null here, so they read as signed out.
    if (user === null) {
      return {
        enabled: await isSharedArtifactsEnabledForAnonymousVisitor(),
        viewer: SIGNED_OUT,
      };
    }
    const [enabled, memberships] = await Promise.all([
      variation(key, buildApiUserFeatureFlagContext(user)),
      prisma.organizationUser.findMany({
        where: visibleMembershipWhere(user.id),
        select: { organization: { select: { externalId: true } } },
      }),
    ]);
    return {
      enabled: enabled === true,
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
    return { enabled: false, viewer: SIGNED_OUT };
  }
}
