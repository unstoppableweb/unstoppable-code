import type { Prisma } from '../../../generated/client';
import {
  isSharedArtifactManager,
  loadSharedArtifactViewer,
} from '@/lib/shared-resources/shared-artifact-auth';

/**
 * Shared artifact grant cleanup on departure (CAN-8016) and demotion
 * (CAN-8220). Creator rights are computed from live membership on every call
 * and `republish` rechecks the granter, so these hooks only stop `get` from
 * listing dead grants. Each writes grant rows only and takes no owner or
 * artifact lock, so it cannot invert the service's lock order. The artifacts
 * stay with the team or organization.
 */

type Tx = Pick<Prisma.TransactionClient, 'sharedArtifactRepublishGrant'>;

/** The artifact columns the manager rule reads. */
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

/** A member removed from, or leaving, an organization: revoke their grants on artifacts it governs. */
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

/**
 * A member's organization role changed, such as an Owner or Admin demoted to
 * Member (CAN-8220): revoke their grants on artifacts the organization
 * governs that they can no longer edit, read after the role change in the
 * same transaction. Grants on artifacts they created and still reach stay,
 * as do grants nobody's role change touched.
 */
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

/**
 * Accounts disabled outside a membership change (an abuse action): revoke
 * every grant they made. Restoring an account does not restore its grants.
 */
export async function revokeSharedArtifactGrantsOnAccountDeactivation(
  tx: Tx,
  userIds: readonly number[],
): Promise<number> {
  return revokeEveryActiveGrantBy(tx, userIds);
}

/**
 * Accounts re-enabled after an abuse disable (CAN-8014): revoke every grant
 * they still hold. The disable revoked every grant its snapshot saw, and an
 * inactive account creates none, so a grant still active here is one a
 * write committed after the disable took its snapshot, while the disable
 * waited for that write's share lock on the account. That is exactly the
 * disabled window. A `createdAt` bound can't find it: the grant's time is
 * stamped by the write, and the disable's own audit row is stamped after
 * the lock wait, later than the grant it missed.
 */
export async function revokeSharedArtifactGrantsOnAccountReactivation(
  tx: Tx,
  userIds: readonly number[],
): Promise<number> {
  return revokeEveryActiveGrantBy(tx, userIds);
}

/**
 * A team's membership was replaced: revoke grants on artifacts the team owns
 * whose granter is not in the new member set and is not an Owner/Admin of
 * the organization (who still manages them). One UPDATE, so it also clears
 * any grant a previous change left behind.
 */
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
