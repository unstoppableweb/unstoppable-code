import { isUuid } from '@/lib/uuid';
import type { Prisma } from '../../../generated/client';

export async function moveLedgerScopesToMergedAccount(
  tx: Prisma.TransactionClient,
  guestUserId: number,
  realUserId: number,
): Promise<void> {
  await tx.ledgerScope.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });
  await tx.ledgerMergedAccount.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });
  const guest = await tx.user.findUniqueOrThrow({
    where: { id: guestUserId },
    select: { externalId: true },
  });
  await tx.ledgerMergedAccount.create({
    data: { externalId: guest.externalId, userId: realUserId },
  });
}

export async function ownsLedgerAccount(
  tx: Prisma.TransactionClient,
  user: { readonly id: number; readonly externalId: string },
  accountId: string,
): Promise<boolean> {
  if (accountId === user.externalId) return true;
  if (!isUuid(accountId)) return false;
  const merged = await tx.ledgerMergedAccount.findUnique({
    where: { externalId: accountId },
    select: { userId: true },
  });
  return merged?.userId === user.id;
}
