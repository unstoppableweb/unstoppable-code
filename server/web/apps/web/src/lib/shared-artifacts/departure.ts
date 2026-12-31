import type { Prisma } from '../../../generated/client';
import {
  isSharedArtifactManager,
  loadSharedArtifactViewer,
} from '@/lib/shared-resources/shared-artifact-auth';

type Tx = Pick<Prisma.TransactionClient, 'sharedArtifactRepublishGrant'>;

const AUTH_ROW_SELECT = {
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
  governingOrganizationId: true,
  createdByUserId: true,
  isPublic: true,
  takenDownAt: true,
  takedownAuthority: true,
  governingOrganization: {
    select: {
      deletedAt: true,
      config: { select: { allowPublicArtifactSharing: true } },
    },
  },
} satisfies Prisma.SharedArtifactSelect;

export async function revokeSharedArtifactGrantsOnOrganizationDeparture(
  tx: Tx,
  input: { readonly organizationId: number; readonly userId: number },
): Promise<number> {
  const result = await tx.sharedArtifactRepublishGrant.updateMany({
    where: {
      grantedByUserId: input.userId,
      revokedAt: null,
      artifact: { governingOrganizationId: input.organizationId },
    },
    data: { revokedAt: new Date() },
  });
  return result.count;
}

export async function revokeSharedArtifactGrantsOnOrganizationRoleChange(
  tx: Pick<Prisma.TransactionClient, 'sharedArtifactRepublishGrant' | 'user'>,
  input: { readonly organizationId: number; readonly userId: number },
): Promise<number> {
  const grants = await tx.sharedArtifactRepublishGrant.findMany({
    where: {
      grantedByUserId: input.userId,
      revokedAt: null,
      artifact: { governingOrganizationId: input.organizationId },
    },
    select: { id: true, artifact: { select: AUTH_ROW_SELECT } },
  });
  if (grants.length === 0) return 0;
  const granter = await loadSharedArtifactViewer(input.userId, tx);
  const losing = grants
    .filter(
      (grant) =>
        granter === null || !isSharedArtifactManager(granter, grant.artifact),
    )
    .map((grant) => grant.id);
  if (losing.length === 0) return 0;
  const result = await tx.sharedArtifactRepublishGrant.updateMany({
    where: { id: { in: losing }, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return result.count;
}

async function revokeEveryActiveGrantBy(
  tx: Tx,
  userIds: readonly number[],
): Promise<number> {
  if (userIds.length === 0) return 0;
  const result = await tx.sharedArtifactRepublishGrant.updateMany({
    where: { grantedByUserId: { in: [...userIds] }, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return result.count;
}

export async function revokeSharedArtifactGrantsOnAccountDeactivation(
  tx: Tx,
  userIds: readonly number[],
): Promise<number> {
  return revokeEveryActiveGrantBy(tx, userIds);
}

export async function revokeSharedArtifactGrantsOnAccountReactivation(
  tx: Tx,
  userIds: readonly number[],
): Promise<number> {
  return revokeEveryActiveGrantBy(tx, userIds);
}

export async function revokeSharedArtifactGrantsOnTeamDeparture(
  tx: Tx,
  input: {
    readonly organizationId: number;
    readonly organizationTeamId: number;
    readonly memberUserIds: readonly number[];
  },
): Promise<number> {
  const result = await tx.sharedArtifactRepublishGrant.updateMany({
    where: {
      revokedAt: null,
      grantedByUserId: { notIn: [...input.memberUserIds] },
      grantedByUser: {
        organizationUsers: {
          none: {
            organizationId: input.organizationId,
            role: { in: ['OWNER', 'ADMIN'] },
          },
        },
      },
      artifact: {
        ownerType: 'TEAM',
        ownerOrganizationTeamId: input.organizationTeamId,
      },
    },
    data: { revokedAt: new Date() },
  });
  return result.count;
}
