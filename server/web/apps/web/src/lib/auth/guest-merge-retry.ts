import { prisma } from '@/lib/prisma';
import { mergeGuestIntoUser } from '@/lib/guest-merge-service';
import { loggerFor } from '@/lib/logger';
import { safeErrorMeta } from '@canopy/backend-logging';

const log = loggerFor('credential-guest-merge');

/** Only a matching successful 2FA completion can authorize a pending record. */
export async function retryCredentialGuestMerges(): Promise<void> {
  const rows = await prisma.credentialGuestMerge.findMany({
    where: {
      authorizedAt: { not: null },
      completedAt: null,
      expiresAt: { gt: new Date() },
    },
    take: 20,
  });
  for (const row of rows) {
    try {
      await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`credential-merge:${row.id}`}, 0))`;
          const current = await tx.credentialGuestMerge.findFirst({
            where: {
              id: row.id,
              completedAt: null,
              authorizedAt: { not: null },
              expiresAt: { gt: new Date() },
            },
          });
          if (!current) return;
          await mergeGuestIntoUser(current.guestId, current.userId, tx);
          await tx.credentialGuestMerge.update({
            where: { id: row.id },
            data: { completedAt: new Date() },
          });
        },
        { timeout: 15_000 },
      );
    } catch (error) {
      log.warn('credential_guest_merge_retry_required', {
        mergeId: row.id,
        ...safeErrorMeta(error),
      });
    }
  }
  await prisma.credentialGuestMerge.deleteMany({
    where: { expiresAt: { lte: new Date() } },
  });
}
