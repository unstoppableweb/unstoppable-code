import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import { LIVE_SHARE_CONTAINER_TYPES } from './container-types';

const log = loggerFor('live-share/organization');

/**
 * "Allow sharing outside the organization" turned off (CAN-10118, D21):
 * removes every pending invite on the organization's live shares and every
 * grant held by someone who isn't a member. Each removed grant is revoked on
 * the relay by the grant delete trigger. Runs in the settings transaction.
 */
export async function revokeOutsideLiveShares(
  organizationId: number,
  db: Pick<
    Prisma.TransactionClient,
    | 'sharedContainer'
    | 'sharedContainerGrant'
    | 'sharedContainerPendingInvite'
    | 'organizationUser'
  >,
): Promise<{ grants: number; invites: number }> {
  const containers = await db.sharedContainer.findMany({
    where: {
      organizationId,
      containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] },
    },
    select: { id: true },
  });
  const containerIds = containers.map(({ id }) => id);
  if (containerIds.length === 0) return { grants: 0, invites: 0 };
  const members = await db.organizationUser.findMany({
    where: { organizationId },
    select: { userId: true },
  });
  const grants = await db.sharedContainerGrant.deleteMany({
    where: {
      containerId: { in: containerIds },
      recipientUserId: { notIn: members.map(({ userId }) => userId) },
    },
  });
  const invites = await db.sharedContainerPendingInvite.deleteMany({
    where: { containerId: { in: containerIds } },
  });
  return { grants: grants.count, invites: invites.count };
}

/**
 * The sweep after the settings save commits: catches an add or claim that
 * committed while the save ran. It rereads the setting under the same lock
 * adds and claims take on the organization row, so a setting turned back on
 * meanwhile revokes nothing. It never throws: the save already committed,
 * and mints and lists recheck the setting anyway.
 */
export async function sweepOutsideLiveShares(
  organizationId: number,
): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM organizations WHERE id = ${organizationId} FOR SHARE`;
      const config = await tx.organizationConfig.findUnique({
        where: { organizationId },
        select: { allowExternalLiveSharing: true },
      });
      // No config row means the defaults, and the default is on (D21).
      if (config?.allowExternalLiveSharing !== false) return;
      await revokeOutsideLiveShares(organizationId, tx);
    });
  } catch (error) {
    log.warn('Live share outside-sharing sweep failed', {
      organizationId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}
