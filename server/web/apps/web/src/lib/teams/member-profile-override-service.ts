import { assertNotPersonalOrganization } from './personal-organization';
import { prisma } from '@/lib/prisma';
import { canManageMembers } from './team-permissions';
import {
  requireMembership,
  resolveOrgMember,
  TeamServiceError,
} from './team-service';

/**
 * Org-scoped member profile-override service.
 *
 * An org OWNER/ADMIN uses these writes to clean up how a member appears *within
 * this org only* — never their global identity or their appearance in other
 * orgs. The override lives on the `OrganizationUser` join row
 * (`nameOverride` / `imageOverride`); `null` means "fall back to the member's
 * real global `User` value".
 *
 * These writes are strictly separate from the self-edit path
 * (`updateUserProfile`): they only ever touch `OrganizationUser`, never the
 * target's global `User` record.
 */

/** Effective (override-applied) member identity returned after a write. */
export interface MemberProfileOverride {
  name: string;
  image: string | null;
}

interface OverrideTarget {
  /** Internal org id resolved from the org external id. */
  orgInternalId: number;
  /** Internal user id of the target member. */
  targetUserId: number;
}

/**
 * Authorize an org OWNER/ADMIN acting on a member of the same org. Resolves the
 * viewer's membership (404 for non-members / unknown orgs), enforces
 * `canManageMembers` (403 for MEMBERs), and verifies the target is a member of
 * the org (404 otherwise). No rank restriction: admins may edit owners.
 *
 * Self-targeting is rejected (400): an admin editing *their own* profile goes
 * through the account-settings self path (which updates their global identity),
 * never the org-member override path. Blocking it here keeps an admin from
 * quietly writing an org-scoped override onto their own membership row.
 *
 * The single chokepoint for both override writes.
 */
async function authorizeOverride(input: {
  viewer: { id: number };
  orgId: string;
  userId: string;
}): Promise<OverrideTarget> {
  const membership = await requireMembership(input.viewer.id, input.orgId);
  assertNotPersonalOrganization(membership);
  if (!canManageMembers(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to edit this member',
    );
  }
  const target = await resolveOrgMember(membership.orgId, input.userId);
  if (target.userId === input.viewer.id) {
    throw new TeamServiceError(
      400,
      'Use your account settings to edit your own profile',
    );
  }
  return { orgInternalId: membership.orgId, targetUserId: target.userId };
}

/**
 * Persist the override columns for the `(org, user)` membership row and return
 * the effective (override-applied) identity, mirroring the self-edit
 * `UpdateProfileResponse` shape.
 */
async function persistOverride(
  target: OverrideTarget,
  data: { nameOverride?: string | null; imageOverride?: string | null },
): Promise<MemberProfileOverride> {
  // Organization first, like every membership writer: the membership trigger
  // takes it anyway, but only after locking this row.
  const updated = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${target.orgInternalId} FOR UPDATE`;
    return tx.organizationUser.update({
      where: {
        organizationId_userId: {
          organizationId: target.orgInternalId,
          userId: target.targetUserId,
        },
      },
      data,
      select: {
        nameOverride: true,
        imageOverride: true,
        user: { select: { name: true, image: true } },
      },
    });
  });

  return {
    name: updated.nameOverride ?? updated.user.name,
    image: updated.imageOverride ?? updated.user.image ?? null,
  };
}

/**
 * Set (or clear) a member's org-scoped name/avatar override. A `name` string
 * sets `nameOverride`; `name: null` clears it so the member reverts to their
 * real global name. `image: null` clears `imageOverride` so the member reverts
 * to their real global avatar. Setting a new avatar goes through
 * {@link setMemberAvatarOverride} (moderated upload/commit), never a raw URL.
 */
export async function setMemberProfileOverride(input: {
  viewer: { id: number };
  orgId: string;
  userId: string;
  data: { name?: string | null; image?: null };
}): Promise<MemberProfileOverride> {
  const target = await authorizeOverride(input);

  const data: { nameOverride?: string | null; imageOverride?: string | null } =
    {};
  if (input.data.name !== undefined) {
    data.nameOverride = input.data.name;
  }
  if (input.data.image !== undefined) {
    data.imageOverride = input.data.image;
  }

  return persistOverride(target, data);
}

/**
 * Set a member's org-scoped avatar override to an already-moderated, published
 * image URL. The commit route moderates the uploaded bytes first and passes the
 * public URL here.
 */
export async function setMemberAvatarOverride(input: {
  viewer: { id: number };
  orgId: string;
  userId: string;
  imageUrl: string;
}): Promise<MemberProfileOverride> {
  const target = await authorizeOverride(input);
  return persistOverride(target, { imageOverride: input.imageUrl });
}
