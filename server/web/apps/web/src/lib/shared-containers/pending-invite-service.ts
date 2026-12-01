import { normalizeEmailAddress } from '@/lib/email-validation';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { findActiveUserByVerifiedEmail } from '@/lib/verified-email-user';
import {
  Prisma,
  type SharedContainerCapability,
} from '../../../generated/client';

const log = loggerFor('shared-containers/pending-invites');

async function verifiedEmailsForUser(userId: number): Promise<string[]> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      emailVerified: true,
      status: true,
      isAnonymous: true,
      verifiedEmails: { select: { email: true } },
    },
  });
  if (!user || user.status !== 'ACTIVE' || user.isAnonymous) return [];
  return [
    ...(user.emailVerified ? [user.email] : []),
    ...user.verifiedEmails.map(({ email }) => email),
  ]
    .map(normalizeEmailAddress)
    .filter((email): email is string => email !== null);
}

/** Claim every pending invite whose address this active user has verified. */
export async function claimPendingSharedContainerInvites(
  userId: number,
): Promise<number> {
  const emails = [...new Set(await verifiedEmailsForUser(userId))];
  if (emails.length === 0) return 0;

  return prisma.$transaction(async (tx) => {
    const invites = await tx.$queryRaw<
      Array<{
        id: number;
        externalId: string;
        containerId: number;
        normalizedEmail: string;
        capabilities: SharedContainerCapability[];
        createdAt: Date;
        lastNotifiedAt: Date | null;
      }>
    >(Prisma.sql`
      SELECT
        id,
        external_id AS "externalId",
        container_id AS "containerId",
        normalized_email AS "normalizedEmail",
        capabilities::text[] AS capabilities,
        created_at AS "createdAt",
        last_notified_at AS "lastNotifiedAt"
      FROM shared_container_pending_invites
      WHERE normalized_email IN (${Prisma.join(emails)})
      ORDER BY id ASC
      FOR UPDATE
    `);
    // A share this user removed stays removed: the invite row is left
    // untouched, and it is claimed only after an explicit restore or a new
    // grant to this account has cleared the tombstone.
    const dismissedContainerIds = new Set(
      invites.length === 0
        ? []
        : (
            await tx.sharedContainerDismissal.findMany({
              where: {
                recipientUserId: userId,
                containerId: {
                  in: invites.map(({ containerId }) => containerId),
                },
              },
              select: { containerId: true },
            })
          ).map(({ containerId }) => containerId),
    );
    const claimedInviteIds: number[] = [];
    for (const invite of invites) {
      if (dismissedContainerIds.has(invite.containerId)) continue;
      const emailOwner = await findActiveUserByVerifiedEmail(
        invite.normalizedEmail,
        tx,
      );
      if (emailOwner?.id !== userId) continue;
      const created = await tx.sharedContainerGrant.createMany({
        data: {
          externalId: invite.externalId,
          containerId: invite.containerId,
          organizationId: null,
          audience: 'DIRECT',
          recipientUserId: userId,
          recipientEmail: invite.normalizedEmail,
          capabilities: invite.capabilities,
          createdAt: invite.createdAt,
          lastNotifiedAt: invite.lastNotifiedAt,
        },
        skipDuplicates: true,
      });
      // A container has one authorization grant per user. If another grant is
      // already present, keep this opaque email row so the owner cannot infer
      // that the address belongs to the existing recipient.
      if (created.count === 1) claimedInviteIds.push(invite.id);
    }
    if (claimedInviteIds.length > 0) {
      await tx.sharedContainerPendingInvite.deleteMany({
        where: { id: { in: claimedInviteIds } },
      });
    }
    return claimedInviteIds.length;
  });
}

/** Sign-in hook wrapper: lazy listing remains the recovery path on failure. */
export async function claimPendingSharedContainerInvitesBestEffort(
  userId: string | number,
): Promise<void> {
  const id = Number(userId);
  if (!Number.isInteger(id)) return;
  try {
    await claimPendingSharedContainerInvites(id);
  } catch (error) {
    log.warn('Pending shared-container invite claim failed', {
      error,
      userId: id,
    });
  }
}
