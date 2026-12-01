import { isUuid } from '@/lib/uuid';
import type { Prisma } from '../../../generated/client';

/*
 * Which account a mirrored scope belongs to (LD02). A scope binds to the
 * account signed in when it is first used, names that account in its first
 * event, and only ever syncs to it. The one account change is a confirmed
 * guest merge: the guest's scopes move to the account it merged into, and the
 * mirror keeps the merge, so a first event that names the guest is still taken
 * from that account and from no one else.
 */

/** Moves a merged guest's scopes to the real account, and records the merge. */
export async function moveLedgerScopesToMergedAccount(
  tx: Prisma.TransactionClient,
  guestUserId: number,
  realUserId: number,
): Promise<void> {
  // A scope is keyed by its ledger ID, which no other account can hold, so
  // re-owning never collides, and its actors, entries and events stay with it.
  await tx.ledgerScope.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });
  // Nothing merges into a guest today; were that to change, the merges it
  // holds would follow it rather than go with its deleted shell.
  await tx.ledgerMergedAccount.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });
  const guest = await tx.user.findUniqueOrThrow({
    where: { id: guestUserId },
    select: { externalId: true },
  });
  // Kept whether or not the guest registered a scope: one it used and never
  // registered names the guest too, and is registered by the merged account.
  await tx.ledgerMergedAccount.create({
    data: { externalId: guest.externalId, userId: realUserId },
  });
}

/**
 * Whether a scope first used under `accountId` belongs to this account: the
 * account itself, or a guest account merged into it.
 */
export async function ownsLedgerAccount(
  tx: Prisma.TransactionClient,
  user: { readonly id: number; readonly externalId: string },
  accountId: string,
): Promise<boolean> {
  if (accountId === user.externalId) return true;
  // Only an account ID can name a merged guest.
  if (!isUuid(accountId)) return false;
  const merged = await tx.ledgerMergedAccount.findUnique({
    where: { externalId: accountId },
    select: { userId: true },
  });
  return merged?.userId === user.id;
}
