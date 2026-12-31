import { assertNotPersonalOrganization } from './personal-organization';
import { prisma } from '@/lib/prisma';
import { canManageMembers } from './team-permissions';
import {
  requireMembership,
  resolveOrgMember,
  TeamServiceError,
} from './team-service';

export interface MemberProfileOverride {
  name: string;
  image: string | null;
}

interface OverrideTarget {
  orgInternalId: number;
  targetUserId: number;
}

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

async function persistOverride(
  target: OverrideTarget,
  data: { nameOverride?: string | null; imageOverride?: string | null },
): Promise<MemberProfileOverride> {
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

export async function setMemberAvatarOverride(input: {
  viewer: { id: number };
  orgId: string;
  userId: string;
  imageUrl: string;
}): Promise<MemberProfileOverride> {
  const target = await authorizeOverride(input);
  return persistOverride(target, { imageOverride: input.imageUrl });
}
